import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import { receiptOutcome } from "./receipt-review.ts";

export interface ReconsiderationRef { receiptId: number; attempt: number }
export const reconsiderationContext = new AsyncLocalStorage<ReconsiderationRef>();
export function withReconsideration<T>(ref: ReconsiderationRef | undefined, run: () => Promise<T>): Promise<T> {
  return ref ? reconsiderationContext.run(ref, run) : run();
}

interface GenerationIdentity { receiptId: number; attempt: number; requestId: string | null; logicalKey: string }
export interface ReconsiderationGrant {
  batch: string; requestId: string; logicalKey: string;
  gateway: Record<string, unknown>;
  consumed?: GenerationIdentity;
  ordinaryScoreVote?: GenerationIdentity;
}

export function reconsiderationGateway(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Recovery Gateway identity is missing');
  const { logicalRequestId: _requestId, ...identity } = value as Record<string, unknown>;
  if (!identity.baseUrl || !identity.project || !identity.model || !identity.mode) throw new Error('Recovery Gateway identity is incomplete');
  return identity;
}

export class ScoreRecoveryConflict extends Error {}

interface ScoreReceipt { service: string; model: string | null; logical_key: string; subject: string | null }
function scoreTag(row: ScoreReceipt) {
  const prefix = `${row.service}:score_article:${row.model ?? '-'}:`;
  return row.logical_key.startsWith(prefix)
    ? /^[a-f0-9]{64}:((?:.+:)?score-[12])$/.exec(row.logical_key.slice(prefix.length))?.[1] : undefined;
}

/** A missing second vote may use its ordinary budget. Every existing peer must be reusable. */
export async function scoreRecoveryPeer(db: Db, original: ScoreReceipt) {
  const tag = scoreTag(original);
  if (!tag) throw new ScoreRecoveryConflict('原评分回执缺少有效票号或输入身份');
  const other = tag.endsWith('score-1') ? '2' : '1';
  const key = original.logical_key.slice(0,-1) + other;
  const peerTag = tag.slice(0,-1) + other;
  const rows = await db`SELECT r.service,r.model,r.logical_key,r.subject,r.status,
      a.id AS attempt_id,a.output_validation_error,v.disposition,
      (r.response IS NOT NULL OR a.response IS NOT NULL) AS has_response
    FROM receipts r LEFT JOIN receipt_attempts a ON a.receipt_id=r.id AND a.attempt=r.attempts
    LEFT JOIN receipt_reviews v ON v.receipt_id=r.id AND v.attempt=r.attempts
    WHERE r.purpose='score_article' AND (r.subject=${original.subject} OR r.logical_key=${key})`;
  const peer = rows.find(r => r.logical_key === key);
  if (peer) {
    if (peer.subject !== original.subject || !['received','completed'].includes(peer.status) || !peer.attempt_id
      || !peer.has_response || peer.output_validation_error || ['stopped','superseded'].includes(peer.disposition)) {
      throw new ScoreRecoveryConflict('另一张评分票已有回执且无法复用');
    }
  } else if (other === '1' || rows.some(r => scoreTag(r as ScoreReceipt) === peerTag)) {
    throw new ScoreRecoveryConflict('无法确认同组另一张评分票可复用或尚未发送');
  }
  return { key, exists: !!peer };
}

/** The service budget lock serializes this claim with normal paid requests. */
export async function loadReconsideration(db: Db, req: { service: string; model?: string | null; purpose: string; subject?: string | null; requestSummary?: Record<string, unknown> }, logicalKey: string) {
  const ref = reconsiderationContext.getStore();
  if (!ref) return null;
  const [row] = await db`SELECT r.*,v.disposition,v.evidence FROM receipts r
    JOIN receipt_reviews v ON v.receipt_id=r.id AND v.attempt=${ref.attempt}
    WHERE r.id=${ref.receiptId} FOR UPDATE OF v`;
  const grant = row?.evidence?.reconsideration as ReconsiderationGrant | undefined;
  if (!row || !grant) throw new Error("Recovery authorization is missing");
  if (req.purpose !== row.purpose) return null; // later business stages retain their ordinary budgets
  if (!isDeepStrictEqual(grant.gateway, reconsiderationGateway(req.requestSummary?.gateway))) throw new Error('Recovery Gateway route or configuration changed');
  const [recovery] = await db`SELECT state FROM receipt_recoveries WHERE receipt_id=${ref.receiptId} AND original_attempt=${ref.attempt} AND batch=${grant.batch}`;
  if (req.service !== row.service || (req.model ?? null) !== row.model || req.subject !== row.subject
    || recovery?.state !== 'queued' || (!grant.consumed && row.status !== 'failed')
    || ['stopped','superseded'].includes(row.disposition)
    || (row.attempts !== ref.attempt && !(grant.consumed?.receiptId === row.id && grant.consumed?.attempt === row.attempts))) {
    throw new Error("Recovery identity or disposition changed");
  }
  const article = /^article:([^:@]+)(?:@(\d+)|:fact:\d+)?$/.exec(row.subject ?? '');
  if (article) {
    const [current] = await db`SELECT revision FROM articles WHERE id=${article[1]!}`;
    if (!current || (article[2] && current.revision !== Number(article[2]))) throw new Error('Recovery article revision changed');
    const related = await db`SELECT a.error_details,a.error,a.response,v.disposition FROM receipts r
      JOIN receipt_attempts a ON a.receipt_id=r.id AND a.attempt=r.attempts
      LEFT JOIN receipt_reviews v ON v.receipt_id=r.id AND v.attempt=r.attempts
      WHERE r.subject=${`article:${article[1]}`} OR r.subject LIKE ${`article:${article[1]}@%`} OR r.subject LIKE ${`article:${article[1]}:fact:%`}`;
    if (related.some(a => receiptOutcome(a.error_details,a.error,a.response)==='content_policy_rejected' || a.disposition==='stopped')) throw new Error('Recovery article has a stopped or policy-rejected dependency');
  }
  if (row.purpose === 'score_article') {
    if (row.logical_key !== grant.logicalKey) throw new Error('原评分回执身份已变化');
    const peer = await scoreRecoveryPeer(db, row as ScoreReceipt);
    if (logicalKey === peer.key) {
      if (!peer.exists && (!grant.consumed || !['received','completed'].includes(row.status)
        || await reconsiderationBatchStopped(db,grant.batch))) throw new Error('原评分票尚未成功或恢复批次已停止');
      return { ref, grant, evidence: row.evidence, ordinaryScoreVote: true, reuseOnly: peer.exists };
    }
    if (logicalKey !== grant.logicalKey) throw new Error('当前评分票与授权的输入、轮次或票号不符');
  }
  return { ref, grant, evidence: row.evidence, ordinaryScoreVote: false, reuseOnly: false };
}

export async function reconsiderationBatchStopped(db: Db, batch: string): Promise<boolean> {
  const rows = await db`SELECT a.error_details,a.error,a.response FROM receipt_reviews v
    CROSS JOIN LATERAL (VALUES (v.evidence->'reconsideration'->'consumed'),
      (v.evidence->'reconsideration'->'ordinaryScoreVote')) AS sent(identity)
    JOIN receipt_attempts a ON a.receipt_id=(sent.identity->>'receiptId')::bigint AND a.attempt=(sent.identity->>'attempt')::int
    WHERE v.evidence->'reconsideration'->>'batch'=${batch}`;
  return rows.some(r => receiptOutcome(r.error_details,r.error,r.response) !== 'unknown');
}

export async function recordReconsiderationSend(db: Db, authorization: NonNullable<Awaited<ReturnType<typeof loadReconsideration>>>, actual: GenerationIdentity) {
  const { ref, grant, evidence, ordinaryScoreVote } = authorization;
  const slot = ordinaryScoreVote ? 'ordinaryScoreVote' : 'consumed';
  if (grant[slot]) throw new Error("The authorized generation has already been consumed");
  if (!actual.requestId || actual.requestId === grant.requestId || actual.requestId === grant.consumed?.requestId) throw new Error('A new generation requires a fresh Gateway request UUID');
  if (await reconsiderationBatchStopped(db,grant.batch)) throw new Error('Recovery batch stopped after a new rejection');
  await db`UPDATE receipt_reviews SET evidence=${db.json({ ...evidence, reconsideration: { ...grant, [slot]: actual } })},updated_at=now()
    WHERE receipt_id=${ref.receiptId} AND attempt=${ref.attempt}`;
}
