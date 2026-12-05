// Reconciliation never infers billing from HTTP status, missing usage, or a missing ledger row.
import { isDeepStrictEqual } from 'node:util';
import { reconsiderationGateway } from '../providers/reconsideration.ts';
import { jsonMaxAttempts, prepareGatewayRequest } from '../providers/gateway.ts';
import { logicalKeyFor, MAX_RECOVERY_SENDS } from '../providers/receipts.ts';
import { z } from "zod";
import { sql, type Db } from "../db.ts";
import { queueProcessing } from "../jobs/content.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { receiptOutcome } from "../providers/receipt-review.ts";
import { Conflict } from "./sources.ts";
import type { ReconsiderationRef } from "../providers/reconsideration.ts";

export const GatewayEvidenceSchema = z.object({
  receiptId: z.number().int().positive(),
  requestId: z.string().uuid(),
  requests: z.array(z.object({
    project: z.string(), model: z.string(), outcome: z.string(), rejectReason: z.string().nullable(),
    activeAttemptId: z.string().nullable(),
    attempts: z.array(z.object({ id: z.string(), outcome: z.string(), dispatchBoundary: z.string() })),
  })),
});
export type GatewayEvidence = z.infer<typeof GatewayEvidenceSchema>;

export interface Receipt {
  id: number; service: string; model: string | null; purpose: string; subject: string | null;
  logical_key: string; status: string; attempts: number; request_id: string | null;
  request: { gateway?: { logicalRequestId?: string; project?: string; model?: string } };
}

const ANALYSIS = new Set(["analyze_article", "prefilter_article", "structure_article", "score_article", "understand_article", "summarize_article"]);

/** Keep the same run tag, including score's two independent votes. */
export function analysisTag(r: Receipt): { attemptTag?: string } | null {
  const prefix = `${r.service}:${r.purpose}:${r.model ?? "-"}:`;
  if (!r.logical_key.startsWith(prefix)) return null;
  const [hash, ...parts] = r.logical_key.slice(prefix.length).split(":");
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return null;
  const tag = parts.join(":");
  if (r.purpose === "prefilter_article" || r.purpose === "analyze_article") return tag === "0" ? {} : tag ? { attemptTag: tag } : null;
  const suffix = r.purpose === "score_article" ? /(?:^|:)(score-[12])$/ : new RegExp(`(?:^|:)(${r.purpose.replace("_article", "")})$`);
  const match = suffix.exec(tag);
  if (!match) return null;
  const root = tag.slice(0, match.index);
  return root ? { attemptTag: root } : {};
}

export function reportReceiptTarget(r: Pick<Receipt, 'purpose' | 'subject'>): { kind: 'daily' | 'weekly' | 'monthly'; key: string } | null {
  const m = /^report:(daily|weekly|monthly):([0-9W-]+)$/.exec(r.subject ?? '');
  if (!m || !(r.purpose === 'report_lead' || r.purpose === `report_${m[1]}`)) return null;
  return { kind: m[1] as 'daily' | 'weekly' | 'monthly', key: m[2]! };
}

export async function recoverTask(db: Db, r: Receipt, reconsideration?: ReconsiderationRef): Promise<{ requeued: boolean; recovery: string; jobId?: string }> {
  const skip = (recovery: string) => ({ requeued: false, recovery });
  if (r.service === "backfill") return skip("managed_backfill_runner");
  if (ANALYSIS.has(r.purpose)) {
    const match = /^article:([^@]+)@(\d+)$/.exec(r.subject ?? "");
    const tag = analysisTag(r);
    if (!match || !tag) return skip("unsupported_analysis_identity");
    const [a] = await db`UPDATE articles SET processing_state = 'new', processing_attempts = 0,
      processing_retry_at = NULL, processing_error = NULL
      WHERE id = ${match[1]!} AND revision = ${Number(match[2])} AND processing_state = 'failed' AND managed_backfill_id IS NULL RETURNING id`;
    if (!a) return skip("article_not_failed_or_revision_changed_or_managed");
    const job = await queueProcessing(match[1]!, { step: "analyze", ...tag, db, reconsideration });
    if (reconsideration && !job) throw new Error('Recovery analysis queue is busy; authorization was not admitted');
    return { requeued: !!job, recovery: job ? "analysis_queued" : "analysis_queue_already_present", ...(job ? { jobId: job } : {}) };
  }
  if (["group_article", "group_review", "group_signal"].includes(r.purpose)) {
    const match = /^article:([^:@]+)(?::fact:\d+)?$/.exec(r.subject ?? "");
    if (!match) return skip("unsupported_group_identity");
    // groupArticle also stamps grouped_at on failure so the article can publish
    // standalone. Its own membership/manual guards make a normal retry safe.
    const [a] = await db`SELECT id FROM articles WHERE id = ${match[1]!} AND managed_backfill_id IS NULL FOR UPDATE`;
    if (!a) return skip("article_managed_or_missing");
    const job = await enqueue(QUEUES.group, { articleId: match[1], ...(r.purpose === "group_signal" ? { signalOnly: true } : {}), ...(reconsideration ? { reconsideration } : {}) }, { singletonKey: match[1] }, db);
    if (reconsideration && !job) throw new Error('Recovery group queue is busy; authorization was not admitted');
    const [existing] = job ? [] : await db`SELECT id FROM pgboss.job WHERE name=${QUEUES.group} AND singleton_key=${match[1]!}
      AND state IN ('created','retry','active') ORDER BY created_on DESC LIMIT 1`;
    return { requeued: !!job, recovery: job ? "group_queued" : "group_queue_already_present", jobId: job ?? existing?.id };
  }
  if (r.purpose === "story_digest") {
    const match = /^story:(\d+)@\d+$/.exec(r.subject ?? "");
    if (!match) return skip("unsupported_story_identity");
    const id = Number(match[1]);
    const [story] = await db`SELECT id FROM stories WHERE id = ${id} AND merged_into IS NULL FOR UPDATE`;
    if (!story) return skip("story_merged_or_missing");
    const job = await enqueue(QUEUES.digest, { storyId: id, ...(reconsideration ? { reconsideration } : {}) }, { singletonKey: `story:${id}` }, db);
    if (reconsideration && !job) throw new Error('Recovery digest queue is busy; authorization was not admitted');
    const [existing] = job ? [] : await db`SELECT id FROM pgboss.job WHERE name=${QUEUES.digest} AND singleton_key=${`story:${id}`}
      AND state IN ('created','retry','active') ORDER BY created_on DESC LIMIT 1`;
    return { requeued: !!job, recovery: job ? "digest_queued" : "digest_queue_already_present", jobId: job ?? existing?.id };
  }
  if (r.purpose === "monitor.recognize" && !reconsideration) return skip("monitor_next_tick");
  const report = reportReceiptTarget(r);
  if (reconsideration && (report || r.purpose === 'monitor.recognize')) {
    const queue = report ? `cron.reports.${report.kind}` : 'cron.monitor.tick';
    const job = await enqueue(queue, { reconsideration, ...(report ? { report } : { monitorPost: r.subject?.slice(2) }) }, { singletonKey: `reconsider:${r.id}:${r.attempts}` }, db);
    if (!job) return skip('reconsideration_queue_busy');
    return { requeued: true, recovery: 'reconsideration_queued', jobId: job };
  }
  return skip("unsupported_purpose");
}

/** Only AIHOT-generated UUIDs, never manually redispatched at Gateway, are eligible. */
async function evidenceProblem(db: Db, r: Receipt, e: GatewayEvidence): Promise<string | null> {
  const gateway = r.request?.gateway;
  if (e.receiptId !== r.id || r.request_id !== e.requestId || gateway?.logicalRequestId !== e.requestId) return "receipt_identity_changed";
  if (e.requests.length !== 1) return "gateway_request_missing_or_ambiguous";
  const request = e.requests[0]!;
  if (!gateway?.project || request.project !== gateway.project || request.model !== gateway.model) return "gateway_project_or_model_mismatch";
  if (request.outcome !== "local_rejected" || request.activeAttemptId !== null || request.attempts.length !== 0) return "gateway_dispatch_not_excluded";
  const [last] = await db`SELECT request_id, status FROM receipt_attempts WHERE receipt_id = ${r.id} AND attempt = ${r.attempts} FOR UPDATE`;
  if (!last || last.request_id !== e.requestId || last.status !== "unknown") return "application_attempt_mismatch";
  return null;
}

export async function releaseUnknownReceipt(id: number, input: {
  error: string; actor: string; note: string; billed: boolean | null; evidence?: GatewayEvidence; dryRun?: boolean; expectedAttempt?: number;
}) {
  return sql.begin(async (tx) => {
    const [r] = await tx<Receipt[]>`SELECT * FROM receipts WHERE id = ${id} FOR UPDATE`;
    if (!r || r.status !== "unknown") return null;
    if (input.expectedAttempt !== undefined && r.attempts !== input.expectedAttempt) throw new Conflict("回执已产生新 attempt，请刷新后核对");
    const [current] = await tx`SELECT a.error_details,a.error,a.response,v.disposition FROM receipt_attempts a
      LEFT JOIN receipt_reviews v ON v.receipt_id=a.receipt_id AND v.attempt=a.attempt
      WHERE a.receipt_id=${id} AND a.attempt=${r.attempts}`;
    const [previousRecovery] = await tx`SELECT 1 FROM receipt_recoveries WHERE receipt_id=${id} AND original_attempt=${r.attempts} AND state='recovered'`;
    if (previousRecovery || current?.disposition === 'stopped' || current?.disposition === 'superseded'
      || receiptOutcome(current?.error_details,current?.error ?? null,current?.response) !== 'unknown') {
      throw new Conflict("已停止、已结案或明确拒绝的请求不能原样重放；请先修正业务输入");
    }
    if (input.evidence) {
      const problem = await evidenceProblem(tx, r, input.evidence);
      if (problem) return { id, status: "unknown", requeued: false, recovery: problem };
    }
    if (input.dryRun) return { id, status: "unknown", requeued: false, recovery: "eligible_not_dispatched" };
    await tx`UPDATE receipts SET status = 'failed', error = ${input.error}, updated_at = now() WHERE id = ${id}`;
    // Authorization changes the parent's dispatch state, never the original attempt facts.
    const recovered = await recoverTask(tx, r);
    if (input.expectedAttempt !== undefined || input.evidence) await tx`INSERT INTO receipt_reviews (receipt_id,attempt,billed,note,actor)
      VALUES (${id},${r.attempts},${input.billed},${input.note},${input.actor})
      ON CONFLICT (receipt_id,attempt) DO UPDATE SET billed=excluded.billed,note=excluded.note,actor=excluded.actor,updated_at=now()`;
    await tx`INSERT INTO audit_log (actor, action, subject, reason, before, after)
      VALUES (${input.actor}, ${input.evidence ? "receipt.reconcile" : "receipt.release"}, ${`receipt:${id}`}, ${input.note},
        ${tx.json({ status: "unknown", requestId: r.request_id })},
        ${tx.json({ status: "failed", billed: input.billed, ...recovered, ...(input.evidence ? { evidence: input.evidence } : {}) } as never)})`;
    return { id, status: "failed", subject: r.subject, purpose: r.purpose, ...recovered };
  });
}

export const PrefilterReplaySnapshot = z.object({
  id: z.number().int().positive().safe(), attempt: z.number().int().positive().safe(),
  requestId: z.string().uuid(), logicalKey: z.string().min(1), articleId: z.string().min(1), revision: z.number().int().positive().safe(),
});
export type PrefilterReplaySnapshot = z.infer<typeof PrefilterReplaySnapshot>;

/** Operator-authorized new generation after the old UUID's transport recovery has stopped. */
export async function replayExhaustedPrefilter(snapshot: PrefilterReplaySnapshot, authorization?: { note: string; acceptDuplicateCharge: boolean }) {
  const f = PrefilterReplaySnapshot.parse(snapshot);
  if (authorization && (!authorization.acceptDuplicateCharge || !authorization.note.trim() || authorization.note.length > 2000)) {
    throw new Conflict('执行须说明原因并明确接受本次可能重复计费');
  }
  const batch = `prefilter-transport-${f.id}-${f.attempt}`;
  const target = { kind: 'article', id: f.articleId, revision: f.revision };
  // Read the normal input outside the transaction so a one-connection pool can make progress.
  // The locked article below and the worker at dispatch both recheck the frozen identity.
  const { loadAnalyzeInput, prefilterRequest } = await import('../editorial/analyze.ts');
  const { describeChatRequest } = await import('../providers/llm.ts');
  const { modelFor } = await import('../editorial/models.ts');
  const articleInput = await loadAnalyzeInput(f.articleId);
  const model = await modelFor('prefilter');
  return sql.begin(async tx => {
    const [r] = await tx`SELECT * FROM receipts WHERE id=${f.id} ${authorization ? tx`FOR UPDATE` : tx``}`;
    if (!r || r.purpose !== 'prefilter_article' || r.service === 'backfill' || r.subject !== `article:${f.articleId}@${f.revision}`) throw new Conflict('预筛业务目标与冻结清单不符');

    const [a] = await tx`SELECT a.*,v.disposition,v.evidence,v.billed FROM receipt_attempts a
      LEFT JOIN receipt_reviews v ON v.receipt_id=a.receipt_id AND v.attempt=a.attempt
      WHERE a.receipt_id=${f.id} AND a.attempt=${f.attempt}`;
    if (!a || a.request_id !== f.requestId || r.logical_key !== f.logicalKey) throw new Conflict('原 attempt、UUID 或 logical key 与冻结清单不符');
    const [existing] = await tx`SELECT state,batch FROM receipt_recoveries WHERE receipt_id=${f.id} AND original_attempt=${f.attempt}`;
    if (existing) {
      const grant = a.evidence?.reconsideration;
      if (existing.batch !== batch || !a.evidence?.prefilterTransport || grant?.requestId !== f.requestId || grant.logicalKey !== f.logicalKey) throw new Conflict('该 attempt 已由其他恢复批次接管');
      return { id:f.id, attempt:f.attempt, batch, state:existing.state, result:'already_authorized' };
    }
    if (r.status !== 'unknown' || r.attempts !== f.attempt || r.request_id !== f.requestId || a.status !== 'unknown'
      || !r.recovery_exhausted || a.recovery_action !== 'retry_same_request' || a.recovery_sends !== MAX_RECOVERY_SENDS
      || a.error_details?.category !== 'transport_error' || receiptOutcome(a.error_details,a.error,a.response) !== 'unknown'
      || ['stopped','superseded'].includes(a.disposition)) throw new Conflict('当前 attempt 并非已耗尽同 UUID 恢复次数的未知传输结果');
    const [prior] = await tx`SELECT 1 FROM receipt_reviews WHERE evidence->'reconsideration'->'consumed'->>'receiptId'=${String(f.id)} LIMIT 1`;
    if (prior) throw new Conflict('该回执已使用过一次新生成授权');
    const [article] = await tx`SELECT ar.revision,ar.processing_state,ar.managed_backfill_id,ar.content_discarded_at,ar.body_status,
        s.kind,s.config->>'provider' AS provider,s.participation_mode
      FROM articles ar JOIN sources s ON s.id=ar.source_id WHERE ar.id=${f.articleId}
      ${authorization ? tx`FOR UPDATE OF ar FOR SHARE OF s` : tx``}`;
    if (!article || article.revision !== f.revision || article.processing_state !== 'failed' || article.managed_backfill_id) throw new Conflict('文章版本、失败状态或回填归属已改变');
    if (article.participation_mode !== 'editorial' || article.content_discarded_at
      || (article.kind === 'mp_account' && article.provider === 'wechat2rss' && article.body_status !== 'ok')) throw new Conflict('文章当前不进入编辑预筛队列');
    const tag = analysisTag(r as unknown as Receipt);
    if (!articleInput || articleInput.revision !== f.revision || !tag
      || logicalKeyFor(describeChatRequest({ ...prefilterRequest(articleInput), model, ...tag })) !== f.logicalKey) throw new Conflict('当前预筛输入或模型已改变');
    const siblings = await tx`SELECT a.error_details,a.error,a.response,v.disposition FROM receipts r
      JOIN receipt_attempts a ON a.receipt_id=r.id AND a.attempt=r.attempts
      LEFT JOIN receipt_reviews v ON v.receipt_id=r.id AND v.attempt=r.attempts
      WHERE r.subject=${`article:${f.articleId}`} OR r.subject LIKE ${`article:${f.articleId}@%`} OR r.subject LIKE ${`article:${f.articleId}:fact:%`}`;
    if (siblings.some(s=>s.disposition==='stopped' || receiptOutcome(s.error_details,s.error,s.response)==='content_policy_rejected')) throw new Conflict('同篇存在已停止或审核拒绝的回执');
    const current = prepareGatewayRequest(r.model,120_000);
    if (!current?.recoveryEnabled || r.request?.gateway?.logicalRequestId !== f.requestId
      || !isDeepStrictEqual(reconsiderationGateway(r.request.gateway),reconsiderationGateway(current.summary))
      || f.attempt >= jsonMaxAttempts()) throw new Conflict('原 Gateway 身份、路由或剩余生成额度不符');

    if (!authorization) return { id:f.id, attempt:f.attempt, batch, result:'eligible', articleId:f.articleId, revision:f.revision, originalSends:a.recovery_sends, maximumNewGenerations:1, billed:a.billed };
    const note = authorization.note.trim();
    const ref = { receiptId:f.id, attempt:f.attempt };
    const grant = { batch,requestId:f.requestId,logicalKey:f.logicalKey,gateway:reconsiderationGateway(r.request.gateway) };
    await tx`INSERT INTO receipt_reviews(receipt_id,attempt,note,actor,evidence)
      VALUES(${f.id},${f.attempt},${note},'receipt-prefilter-replay',${tx.json({ prefilterTransport:true,reconsideration:grant } as never)})
      ON CONFLICT(receipt_id,attempt) DO UPDATE SET note=excluded.note,actor=excluded.actor,
        evidence=coalesce(receipt_reviews.evidence,'{}'::jsonb) || excluded.evidence,updated_at=now()`;
    await tx`UPDATE receipts SET status='failed',error='Operator authorized one prefilter generation; original billing remains unknown',updated_at=now() WHERE id=${f.id}`;
    const recovery = await recoverTask(tx,r as unknown as Receipt,ref);
    const [job] = recovery.jobId ? await tx`SELECT 1 FROM pgboss.job WHERE id=${recovery.jobId} AND name=${QUEUES.analyze}
      AND data->>'articleId'=${f.articleId} AND data->'reconsideration'=${tx.json(ref)}::jsonb` : [];
    if (!job) throw new Conflict('预筛恢复任务未进入指定文章的分析队列，授权事务已撤销');
    await tx`INSERT INTO receipt_recoveries(receipt_id,original_attempt,batch,target_key,target,note,original_status,state,started_at,evidence)
      VALUES(${f.id},${f.attempt},${batch},${JSON.stringify(target)},${tx.json(target)},${note},'unknown','queued',now(),${tx.json({route:recovery.recovery,jobId:recovery.jobId!})})`;
    await tx`INSERT INTO audit_log(actor,action,subject,reason,after) VALUES('receipt-prefilter-replay','receipt.authorize_replay',${`receipt:${f.id}`},${note},
      ${tx.json({batch,attempt:f.attempt,acceptDuplicateCharge:true,originalStatus:'unknown',target})})`;
    return { id:f.id,attempt:f.attempt,batch,state:'queued',result:'authorized',jobId:recovery.jobId };
  });
}
