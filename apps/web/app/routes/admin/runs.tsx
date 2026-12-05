import { SITE } from "@aihot/industry/site";
import { useCallback, useState } from "react";
import { Link, useFetcher, useLocation } from "react-router";
import { useEffect } from "react";
import type { Route } from "./+types/runs";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { ago, bj, duration, num } from "../../features/admin/format";
import { AdminPage, Badge, Button, Card, DataTable, Dot, Empty, Field, Json, ReasonDialog, Select, Stat, Time } from "../../features/admin/ui";

import { ReceiptRecovery, type RecoveryBatches, type RecoveryDetail } from '../../features/admin/receipt-recovery';

type Row = Record<string, any>;
interface Runs {
  checkedAt: string;
  processes: Array<{ role: string; pid: number; host: string; release: string; startedAt: string; at: string; alive: boolean }>;
  jobs: Row[];
  timeline: Row[];
  queues: Array<{ name: string; state: string; n: number; oldest: string }>;
  failedJobs: Row[];
  lagging: Row[];
  receipts: { counts: Record<string, number>; issues: Row[]; issueTotal: number; unknownTotal: number; billingUnknownTotal: number; openTotal: number; page: number; pageSize: number; view: string };
  deliveries: Row[];
  errors: Row[];
  retrying: { count: number; next: string | null };
  ingest: Row[];
  leaderboard: { at: string; sources: Array<{ key: string; ok: boolean; at: string; lastOkAt: string | null; changed?: boolean; rows?: number; error?: string }> } | null;
}


export async function loader({ request }: Route.LoaderArgs) {
  const query = new URL(request.url).searchParams;
  const [runs, recoveryBatches, recoveryDetail] = await Promise.all([
    adminGet<Runs>(request, `/api/admin/runs?page=${encodeURIComponent(query.get('page') ?? '1')}&view=${encodeURIComponent(query.get('view') ?? 'open')}`),
    adminGet<RecoveryBatches>(request, `/api/admin/receipt-recovery?page=${encodeURIComponent(query.get('recoveryPage') ?? '1')}`),
    query.get('batch') ? adminGet<RecoveryDetail>(request, `/api/admin/receipt-recovery/${encodeURIComponent(query.get('batch')!)}`) : null,
  ]);
  return { ...runs, recoveryBatches, recoveryDetail };
}

export const meta: Route.MetaFunction = () => [{ title: `运行 · ${SITE.name} 后台` }];

const STATE_LABEL: Record<string, string> = { created: "排队", retry: "等待重试", active: "执行中" };
const RECEIPT_LABEL: Record<string, string> = { recovered: "业务已恢复", superseded: "后续业务已恢复", stopped: "已停止", unknown: "结果未知", failed: "失败", received: "已收到", completed: "已完成", pending: "处理中" };
const RECOVERY_LABEL: Record<string, string> = { content_policy_rejected: "内容审核拒绝 · 不重放", invalid_request: "请求被拒绝 · 可预检旧回执续跑", retryable: "暂时失败 · 核对后可重放", needs_review: "需要核对" };

const STAGE_LABEL: Record<string, string> = { prefilter_article: '预筛', structure_article: '结构化', score_article: '评分', understand_article: '理解', summarize_article: '摘要', analyze_article: '旧版分析' };

function ReceiptStages({ receipt }: { receipt: Row }) {
  if (!/^article:[^@]+@\d+$/.test(receipt.subject ?? '')) return null;
  const stages: Row[] = receipt.related_stages ?? [];
  return <details className="mt-2"><summary>同版本文章的阶段回执</summary>
    <p className="my-2">{receipt.subject}。已收到不保证通过校验或与当前模型、提示词及输入配置兼容；评分仍需两票。</p>
    {['prefilter_article', 'structure_article', 'score_article:1', 'score_article:2', 'understand_article', 'summarize_article'].map(key => {
      const [purpose, vote] = key.split(':');
      const rows = stages.filter(s => s.purpose === purpose && (!vote || s.score_vote === vote));
      return <div key={key} className="mb-1"><strong>{STAGE_LABEL[purpose!]}{vote ? `第${vote}票` : ''}：</strong>{rows.length ? rows.map(s => <div key={`${s.receipt_id}:${s.attempt}`}>
        #{s.receipt_id} · 第{s.attempt}次 · {s.model ?? '模型未记录'} · {s.validation_failed ? '已收到，校验失败' : s.status === 'received' ? '已收到' : s.recovered ? '业务已恢复，原结果保留' : s.is_current && ['unknown', 'failed'].includes(s.status) && !['stopped','superseded'].includes(s.disposition) ? '阻断回执，需核对' : RECEIPT_LABEL[s.status] ?? s.status}
        {s.disposition && s.disposition !== 'open' ? ` · ${RECEIPT_LABEL[s.disposition]}` : ''}
      </div>) : '未见回执'}</div>;
    })}
    {stages.some(s => s.purpose === 'score_article' && !s.score_vote) && <p>另有无法识别票次的评分回执，不能据此认定两票齐全。</p>}
  </details>;
}

export default function RunsAdmin({ loaderData }: Route.ComponentProps) {
  const refresh = useFetcher<typeof loader>();
  const location = useLocation();
  const r = refresh.data?.receipts.page === loaderData.receipts.page && refresh.data?.receipts.view === loaderData.receipts.view && refresh.data?.recoveryDetail?.batch === loaderData.recoveryDetail?.batch && refresh.data?.recoveryBatches.page === loaderData.recoveryBatches.page ? refresh.data : loaderData;
  const { run, pending } = useAdminAction();
  const [selected, setSelected] = useState<number[]>([]);
  const clearSelection = useCallback(() => setSelected([]), []);
  const [receipt, setReceipt] = useState<Row | null>(null);
  const closeReceipt = useCallback(() => setReceipt(null), []);
  const [billingOnly, setBillingOnly] = useState(false);
  const [receiptAttempt, setReceiptAttempt] = useState(1);
  const [billed, setBilled] = useState("unknown");
  const [receiptAction, setReceiptAction] = useState("record");
  const [acceptDuplicateCharge, setAcceptDuplicateCharge] = useState(false);
  const [delivery, setDelivery] = useState<Row | null>(null);
  const [outcome, setOutcome] = useState<"sent" | "drop" | "resend">("sent");
  // Failure group to put back into processing ("" = every failure of the last 30 days).
  const [requeue, setRequeue] = useState<string | null>(null);

  // Live view: refresh every 20 s while visible.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && refresh.state === "idle" && refresh.load(`/admin/runs${location.search}`), 20_000);
    return () => clearInterval(t);
  }, [refresh, location.search]);

  const backlog = new Map<string, Record<string, { n: number; oldest: string }>>();
  for (const q of r.queues) backlog.set(q.name, { ...(backlog.get(q.name) ?? {}), [q.state]: { n: q.n, oldest: q.oldest } });
  const queued = r.queues.filter((q) => q.state !== "active").reduce((a, q) => a + q.n, 0);
  const worker = r.processes.find((p) => p.role === "worker");
  const failing = r.jobs.filter((j) => j.status === "failed");

  return (
    <AdminPage title="运行" subtitle={<>任务、队列、信源延迟与需要人工核对的回执和投递。每 20 秒自动刷新 · 最近检查 {bj(r.checkedAt)}</>}>
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat
          label="worker"
          value={<span className="inline-flex items-center gap-2 text-[18px]"><Dot tone={worker?.alive ? "ok" : "bad"} />{worker ? (worker.alive ? "运行中" : "心跳中断") : "无心跳"}</span>}
          hint={worker ? `${worker.host} · 心跳 ${ago(worker.at)}` : "worker 未上报心跳"}
        />
        <Stat label="队列积压" value={num(queued)} tone={queued > 500 ? "warn" : undefined} hint="排队与等待重试" />
        <Stat label="失败的定时任务" value={num(failing.length)} tone={failing.length ? "bad" : "ok"} hint="最近一次运行失败" />
        <Stat label="回执结果未知" value={num(r.receipts.unknownTotal)} tone={r.receipts.unknownTotal ? "bad" : "ok"} hint={`业务待处理 ${num(r.receipts.openTotal)} 条；历史计费待核 ${num(r.receipts.billingUnknownTotal)} 次（仅已处置或恢复记录）`} />
        <Stat label="投递待核实" value={num(r.deliveries.filter((d) => d.status === "unknown").length)} tone={r.deliveries.some((d) => d.status === "unknown") ? "bad" : "ok"} />
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="队列" pad={false}>
          <DataTable
            dense
            rows={[...backlog.entries()]}
            rowKey={([name]) => name}
            empty="队列是空的"
            columns={[
              { key: "n", label: "队列", render: ([name]) => <span className="font-mono text-[12.5px]">{name}</span> },
              ...(["created", "retry", "active"] as const).map((st) => ({
                key: st,
                label: STATE_LABEL[st],
                align: "right" as const,
                render: ([, v]: [string, Record<string, { n: number; oldest: string }>]) => (v[st] ? <span title={`最早 ${bj(v[st]!.oldest, true)}`}>{num(v[st]!.n)}</span> : <span className="text-ink-4">0</span>),
              })),
              { key: "old", label: "最早排队", render: ([, v]) => <Time at={v.created?.oldest ?? v.retry?.oldest ?? null} /> },
            ]}
          />
        </Card>
        <Card title="定时任务" pad={false}>
          <DataTable
            dense
            rows={r.jobs}
            rowKey={(j) => j.job}
            columns={[
              { key: "j", label: "任务", render: (j) => <span className="font-mono text-[12.5px]">{j.job}</span> },
              { key: "s", label: "上次", render: (j) => <Badge tone={j.status === "ok" ? "ok" : j.status === "failed" ? "bad" : "muted"} title={j.error ?? undefined}>{j.status ?? "运行中"}</Badge> },
              { key: "at", label: "时间", render: (j) => <Time at={j.started_at} /> },
              { key: "d", label: "耗时", align: "right", render: (j) => duration(j.started_at, j.finished_at) },
              { key: "f", label: "24h 失败", align: "right", render: (j) => (j.failed_24h ? <span className="text-hot">{j.failed_24h}/{j.runs_24h}</span> : `0/${j.runs_24h}`) },
            ]}
          />
        </Card>
      </div>

      {r.failedJobs.length > 0 && (
        <Card className="mt-5" title="24 小时内失败的队列任务" pad={false}>
          <DataTable
            dense
            rows={r.failedJobs}
            rowKey={(j) => j.name}
            columns={[
              { key: "n", label: "队列", render: (j) => <span className="font-mono text-[12.5px]">{j.name}</span> },
              { key: "c", label: "失败", align: "right", render: (j) => num(j.failed) },
              { key: "l", label: "最近", render: (j) => <Time at={j.last} /> },
              { key: "o", label: "最近错误", render: (j) => <span className="line-clamp-2 font-mono text-[11.5px] text-ink-3">{j.last_output}</span> },
            ]}
          />
        </Card>
      )}

      <ReceiptRecovery selected={selected} clearSelection={clearSelection} batches={r.recoveryBatches} detail={r.recoveryDetail} />

      <div className="mt-5 grid gap-5 xl:grid-cols-2">
        <Card className="xl:col-span-2" title={r.receipts.view === 'billing' ? '历史计费待核' : r.receipts.view === 'history' ? '回执处置历史' : '业务待处理回执'} right={<span className="flex gap-3"><Link to="/admin/runs">业务待处理</Link><Link to="/admin/runs?view=history">处置历史</Link><Link to="/admin/runs?view=billing">历史计费待核</Link><span>共 {num(r.receipts.issueTotal)} 条</span></span>} pad={false}>
          <p className="border-b border-line p-3 text-[13px]">历史计费待核 {num(r.receipts.billingUnknownTotal)} 次，仅含已有处置记录及业务恢复记录中尚未核账的原调用，不代表全部供应商费用。业务恢复或停止不会核销这些费用。</p>
          <DataTable
            dense
            rows={r.receipts.issues}
            rowKey={(x) => x.id}
            empty={r.receipts.view === "billing" ? "已有处置与恢复记录中，没有尚未核账的调用" : r.receipts.view === "history" ? "没有处置记录" : "没有业务待处理的回执"}
            columns={[
              { key: "select", label: <input type="checkbox" aria-label="选择本页回执" checked={!!r.receipts.issues.length && r.receipts.issues.every(x => selected.includes(x.id))} onChange={e => setSelected(e.target.checked ? r.receipts.issues.map(x => x.id) : [])} />, render: x => <input type="checkbox" aria-label={`选择回执 ${x.id}`} checked={selected.includes(x.id)} onChange={e => setSelected(ids => e.target.checked ? [...ids,x.id].slice(0,100) : ids.filter(id => id !== x.id))} /> },
              { key: "id", label: "回执", render: (x) => <span className="num">#{x.id}</span> },
              { key: "s", label: "结果与处置", render: (x) => <><Badge tone={x.review?.disposition === 'stopped' || x.review?.disposition === 'superseded' || x.business_recovery ? 'muted' : 'warn'}>{x.business_recovery ? '业务已恢复' : ['stopped','superseded'].includes(x.review?.disposition) ? RECEIPT_LABEL[x.review.disposition] : ['content_policy_rejected','invalid_request'].includes(x.recovery_status) ? '明确拒绝' : RECEIPT_LABEL[x.status] ?? x.status}</Badge><div className="mt-1 text-[12px]">{x.business_recovery ? "历史业务恢复已结案" : RECOVERY_LABEL[x.recovery_status] ?? "需要核对"}</div><div className="text-[12px]">当前第{x.attempts}次计费：{x.review?.billed === true ? '已计费' : x.review?.billed === false ? '已确认未计费' : '尚未核实'}</div></> },
              { key: "w", label: "服务", render: (x) => <span className="whitespace-nowrap">{x.service}{x.model ? ` · ${x.model}` : ""}</span> },
              { key: "p", label: "用途", render: (x) => (x.subject && /^[\w-]{10,}$/.test(x.subject) && x.purpose.includes("analy") ? <Link className="text-accent" to={`/admin/content/${x.subject}`}>{x.purpose}</Link> : x.purpose) },
              { key: "e", label: "阶段、诊断与历史核账", render: (x) => <div className="max-w-md break-all text-[12px] text-ink-3">
                <span className="line-clamp-2" title={x.error ?? ""}>{x.error}</span>
                {x.error_details && <div>HTTP {x.error_details.httpStatus ?? "未返回"} · 错误码 {x.error_details.providerCode ?? "未返回"}</div>}
                {x.error_details?.parameter && <div>上游指向的参数：{x.error_details.parameter}</div>}
                {x.input_summary && <details><summary>输入规格：正文 {x.input_summary.textChars} 字符，图片 {x.input_summary.imageCount} 张</summary>
                  <div>正文字符数不含图片编码，不是 token 数。</div>
                  {x.input_summary.images.map((image: any, index: number) => <div key={index}>图片 {index + 1}：{image.format ?? "格式未核实"} · {image.bytes ?? "大小未核实"} bytes · {image.width ?? "?"}×{image.height ?? "?"} · {image.frames ?? "?"} 帧</div>)}
                  {x.input_summary.imagesTruncated && <div>仅保留前 16 张图片规格。</div>}
                </details>}
                {x.error_details?.gatewayCode === 'restart_required' && <div>Gateway 配置版本冲突；核对服务已加载版本和完整请求账本后再恢复。</div>}
                {x.recovery_status !== 'content_policy_rejected' && x.error_details?.providerCode === 'InvalidSubscription' && <div>供应商拒绝了当前订阅。请核对这条路线的账号状态及后台调用资格，再按原回执恢复。</div>}
                {x.recovery_status === 'invalid_request' && x.error_details?.providerCode !== 'InvalidSubscription' && <div>{x.error_details?.providerCode ? "请按已记录错误码核查输入和参数。" : "本系统未保留具体原因。"}请按请求标识核查；不要原样重复调用。</div>}
                {x.recovery_status === "content_policy_rejected" && <div>{x.error_details?.contentFilter
                  ? `审核对象：${x.error_details.contentFilter.role === "user" ? "输入" : "输出"} · 等级 ${x.error_details.contentFilter.level}`
                  : "本系统未保留具体审核原因"}</div>}
                {x.request_id && <details><summary>请求标识</summary><span className="break-all">{x.request_id}</span></details>}
                <ReceiptStages receipt={x} />
                {(x.billing_pending ?? []).map((a: Row) => <div key={a.attempt} className="mt-2 border-t border-line pt-2">
                  <div>第{a.attempt}次调用：计费尚未核实{a.attempt !== x.attempts ? '（历史调用）' : ''}</div>
                  {a.request_id && <div className="break-all">请求标识：{a.request_id}</div>}
                  <Button size="sm" onClick={() => { setReceipt(x); setReceiptAttempt(a.attempt); setBillingOnly(true); setBilled('unknown'); setReceiptAction('record'); setAcceptDuplicateCharge(false); }}>记录第{a.attempt}次核账</Button>
                </div>)}
                {x.review_history && <Json value={x.review_history} label="处置记录（原调用与费用保留）" />}
              </div> },
              { key: "a", label: "", render: (x) => <Button size="sm" onClick={() => { setReceipt(x); setReceiptAttempt(x.attempts); setBillingOnly(false); setBilled(x.review?.billed === true ? 'true' : x.review?.billed === false ? 'false' : 'unknown'); setReceiptAction('record'); setAcceptDuplicateCharge(false); }}>核对当前第{x.attempts}次</Button> },
            ]}
          />
          <div className="flex items-center justify-between border-t border-line p-3 text-[13px]">
            <span>第 {r.receipts.page} 页 · 每页 {r.receipts.pageSize} 条；结果、业务恢复与计费分别核对</span>
            <span className="flex gap-4">
              {r.receipts.page > 1 && <Link to={`/admin/runs?view=${r.receipts.view}&page=${r.receipts.page-1}`}>上一页</Link>}
              {r.receipts.page*r.receipts.pageSize < r.receipts.issueTotal && <Link to={`/admin/runs?view=${r.receipts.view}&page=${r.receipts.page+1}`}>下一页</Link>}
            </span>
          </div>
        </Card>
        <Card title="需要核实的投递" pad={false}>
          <DataTable
            dense
            rows={r.deliveries}
            rowKey={(d) => d.id}
            empty="没有待核实的投递"
            columns={[
              { key: "t", label: "目标", render: (d) => d.target_key },
              { key: "s", label: "状态", render: (d) => <Badge tone={d.status === "unknown" ? "bad" : "warn"}>{d.status}</Badge> },
              { key: "sub", label: "内容", render: (d) => (d.subject_kind === "selected" ? <Link className="text-accent" to={`/admin/content/${d.subject_id}`}>{d.subject_id}</Link> : `${d.subject_kind} ${d.subject_id}`) },
              { key: "at", label: "时间", render: (d) => <Time at={d.updated_at} /> },
              { key: "a", label: "", render: (d) => <Button size="sm" onClick={() => setDelivery(d)}>处理</Button> },
            ]}
          />
        </Card>
      </div>

      <div className="mt-5 grid gap-5 xl:grid-cols-2">
        <Card title="延迟或失败的信源" right={<Link className="text-accent" to="/admin/sources?health=failing">全部失败信源</Link>} pad={false}>
          <DataTable
            dense
            rows={r.lagging}
            rowKey={(s) => s.id}
            empty="信源都按时采集"
            columns={[
              { key: "n", label: "信源", render: (s) => <Link className="text-ink hover:text-accent" to={`/admin/sources/${encodeURIComponent(s.id)}`}>{s.name}</Link> },
              { key: "h", label: "健康", render: (s) => <Badge tone={s.health === "failing" ? "bad" : s.health === "degraded" ? "warn" : "muted"}>{s.health}</Badge> },
              { key: "ok", label: "上次成功", render: (s) => <Time at={s.last_ok_at} /> },
              { key: "nx", label: "应抓", render: (s) => <Time at={s.next_fetch_at} /> },
              { key: "e", label: "错误", render: (s) => <span className="line-clamp-1 text-[12px] text-ink-3" title={s.last_error ?? ""}>{s.last_error}</span> },
            ]}
          />
        </Card>
        <Card
          title="处理失败（30 天，按错误归类）"
          right={
            <span className="flex items-center gap-3">
              {r.retrying.count > 0 && <span>等待重试 {num(r.retrying.count)} 条 · 下一次 <Time at={r.retrying.next} /></span>}
              {r.errors.length > 0 && <Button size="sm" onClick={() => setRequeue("")}>全部重新处理</Button>}
            </span>
          }
          pad={false}
        >
          <DataTable
            dense
            rows={r.errors}
            rowKey={(e) => e.error}
            empty="没有处理失败"
            columns={[
              { key: "e", label: "错误", render: (e) => <span className="font-mono text-[11.5px] text-ink-2">{e.error}</span> },
              { key: "n", label: "条数", align: "right", render: (e) => num(e.n) },
              { key: "x", label: "示例", render: (e) => <Link className="text-accent" to={`/admin/content/${e.example}`}>查看</Link> },
              { key: "l", label: "最近", render: (e) => <Time at={e.last} /> },
              { key: "a", label: "", align: "right", render: (e) => <Button size="sm" onClick={() => setRequeue(e.error)}>重新处理</Button> },
            ]}
          />
        </Card>
      </div>

      {r.leaderboard && (
        <Card
          className="mt-5"
          title="模型榜评测来源"
          right={<span>最近抓取 {bj(r.leaderboard.at)} · 成功 {r.leaderboard.sources.filter((x) => x.ok).length}/{r.leaderboard.sources.length}</span>}
          pad={false}
        >
          <div className="max-h-[360px] overflow-y-auto">
            <DataTable
              dense
              rows={r.leaderboard.sources}
              rowKey={(x) => x.key}
              columns={[
                { key: "k", label: "来源", render: (x) => <span className="font-mono text-[12.5px]">{x.key}</span> },
                { key: "s", label: "上次抓取", render: (x) => <Badge tone={x.ok ? "ok" : "bad"}>{x.ok ? (x.changed ? "有更新" : "无变化") : "失败"}</Badge> },
                { key: "ok", label: "上次成功", render: (x) => <Time at={x.lastOkAt} /> },
                { key: "n", label: "行数", align: "right", render: (x) => (x.rows == null ? "—" : num(x.rows)) },
                { key: "e", label: "错误", render: (x) => <span className="line-clamp-1 text-[12px] text-ink-3" title={x.error ?? ""}>{x.error}</span> },
              ]}
            />
          </div>
        </Card>
      )}

      <div className="mt-5 grid gap-5 xl:grid-cols-2">
        <Card title="任务时间线" pad={false}>
          <div className="max-h-[420px] overflow-y-auto">
            <DataTable
              dense
              rows={r.timeline}
              rowKey={(t) => t.id}
              columns={[
                { key: "at", label: "开始", render: (t) => <span className="num whitespace-nowrap">{bj(t.started_at)}</span> },
                { key: "j", label: "任务", render: (t) => <span className="font-mono text-[12px]">{t.job}</span> },
                { key: "s", label: "结果", render: (t) => <Badge tone={t.status === "ok" ? "ok" : t.status === "failed" ? "bad" : "muted"} title={t.error ?? undefined}>{t.status ?? "运行中"}</Badge> },
                { key: "d", label: "耗时", align: "right", render: (t) => duration(t.started_at, t.finished_at) },
              ]}
            />
          </div>
        </Card>
        <Card title="外部上报" pad={false}>
          {r.ingest.length ? (
            <DataTable
              dense
              rows={r.ingest}
              rowKey={(e) => `${e.client}-${e.created_at}`}
              columns={[
                { key: "at", label: "时间", render: (e) => <Time at={e.created_at} /> },
                { key: "c", label: "客户端", render: (e) => e.client },
                { key: "k", label: "类型", render: (e) => e.kind },
                { key: "s", label: "结果", render: (e) => <Badge tone={e.status === "ok" ? "ok" : e.status === "error" ? "bad" : "muted"} title={e.error ?? undefined}>{e.status}</Badge> },
                { key: "x", label: "摘要", render: (e) => <Json value={e.summary} label="摘要" /> },
              ]}
            />
          ) : (
            <Empty>还没有外部上报（公众号截图监控、采集脚本）</Empty>
          )}
        </Card>
      </div>

      {r.processes.length > 0 && (
        <Card className="mt-5" title="进程">
          <ul className="grid gap-2 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
            {r.processes.map((p) => (
              <li key={p.role} className="flex items-center gap-2">
                <Dot tone={p.alive ? "ok" : "bad"} />
                <span className="font-medium">{p.role}</span>
                <span className="text-ink-3">{p.host} · pid {p.pid} · {p.release} · 启动于 {bj(p.startedAt)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <ReasonDialog
        open={!!receipt}
        title={`核对回执 #${receipt?.id ?? ""} · 第${receiptAttempt}次调用`}
        description={billingOnly ? "只记录所选原调用的核账结果，不触发模型调用、停止或重放。业务恢复不表示原调用费用已核实。" : "核账不触发调用；停止保留原回执；重放会重新进入业务队列，可能再次计费。明确拒绝的请求须先修正输入，不能原样重放。"}
        confirmLabel={receiptAction === 'replay' ? '授权重放' : receiptAction === 'stop' ? '记录并停止' : '只记录核账'}
        busy={pending === "release"}
        onClose={closeReceipt}
        onSubmit={async (note) => (await run("POST", `/api/admin/receipts/${receipt!.id}/review`, { attempt: receiptAttempt, action: billingOnly ? "record" : receiptAction, billed: billed === 'unknown' ? null : billed === "true", note, acceptDuplicateCharge }, { label: "release", success: receiptAction === 'replay' ? '已记录重放授权' : '处置已记录' })) !== null}
      >
        <Field label="供应商是否计费">
          <Select value={billed} onChange={(e) => setBilled(e.target.value)}>
            <option value="unknown">尚不清楚</option>
            <option value="false">已核实未计费</option>
            <option value="true">已核实计费</option>
          </Select>
        </Field>
        {!billingOnly && <Field label="本次操作"><Select value={receiptAction} onChange={e => setReceiptAction(e.target.value)}>
          <option value="record">只记录核账，不重放</option>
          {receipt?.status !== 'completed' && <option value="stop">停止同一请求，保留历史</option>}
          {receipt?.status === 'unknown' && !receipt?.business_recovery && !['content_policy_rejected','invalid_request'].includes(receipt?.recovery_status) && !['stopped','superseded'].includes(receipt?.review?.disposition) && <option value="replay">授权业务重放</option>}
        </Select></Field>}
        {receiptAction === 'replay' && <label className="flex gap-2 text-[13px]"><input type="checkbox" checked={acceptDuplicateCharge} onChange={e => setAcceptDuplicateCharge(e.target.checked)} />我已核查，接受本次重放可能再次计费</label>}
      </ReasonDialog>
      <ReasonDialog
        open={requeue !== null}
        title={requeue ? "重新处理这一类失败" : "重新处理全部失败"}
        description="这些文章会重新进入处理队列（正文、判断、发布）。模型调用会重新计费；供应商拒绝的内容可能再次失败。"
        confirmLabel="重新处理"
        busy={pending === "requeue"}
        onClose={() => setRequeue(null)}
        onSubmit={async (reason) => (await run("POST", "/api/admin/processing/requeue", { group: requeue || null, reason }, { label: "requeue", success: "已重新排队" })) !== null}
      />
      <ReasonDialog
        open={!!delivery}
        title="处理投递"
        description="先到对应飞书群确认有没有收到。确认没收到再重发；开发环境不会真的发出。"
        confirmLabel="确认"
        danger={outcome === "resend"}
        busy={pending === "delivery"}
        onClose={() => setDelivery(null)}
        onSubmit={async (note) => (await run("POST", `/api/admin/deliveries/${delivery!.id}/resolve`, { outcome, note }, { label: "delivery", success: "已处理" })) !== null}
      >
        <Field label="结果">
          <Select value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
            <option value="sent">群里已收到，标记为已送达</option>
            <option value="drop">不再发送</option>
            <option value="resend">群里没有，重新发送</option>
          </Select>
        </Field>
      </ReasonDialog>
    </AdminPage>
  );
}
