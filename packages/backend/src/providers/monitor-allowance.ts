// An operator may fund a single interrupted scan. No grant is created by a timer or by a retry.
// The attempt IDs stay on the original ledger even after the extra allowance has closed.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type Db } from "../db.ts";
import { config } from "../config.ts";
import { MONITOR_AUTHOR, MONITOR_DELAY_MS } from "../monitor/cadence.ts";

export interface ScanRecovery {
  issuedAt: string;
  verified: string;
  windows: string[];
  limit: number;
  attemptIds: number[];
  finalWindow?: string;
}

export const scanRecovery = new AsyncLocalStorage<string>();

// A single state row belongs to the entire interruption, not to a worker process. Keep its IDs
// until they roll out of both windows. The minute limiter and billing always see every attempt.
export const ordinaryAttempt = sql`a.id NOT IN (
  SELECT jsonb_array_elements_text(value->'attemptIds')::bigint FROM monitor_state WHERE key='scanRecovery'
)`;

export async function activeRecovery(db: Db): Promise<ScanRecovery | null> {
  const [row] = await db<{ value: ScanRecovery }[]>`
    SELECT g.value FROM monitor_state g JOIN monitor_state w ON w.key='watermarks'
    WHERE g.key='scanRecovery' AND g.value->>'verified'=w.value->>'lastVerifiedAt'
      AND (g.value->>'issuedAt')::timestamptz <= clock_timestamp()
      AND (g.value->>'issuedAt')::timestamptz > clock_timestamp() - interval '24 hours'
      AND jsonb_array_length(g.value->'attemptIds') < (g.value->>'limit')::int
      AND (g.value->>'limit')::int BETWEEN 1 AND 500`;
  return row?.value ?? null;
}

// Called under the same provider lock and transaction as startAttempt. A rejected reservation
// rolls back both the receipt and the attempt. Reusing a response never needs a reservation.
export async function spendRecovery(db: Db, attemptId: number) {
  const grant = await activeRecovery(db);
  if (!grant || grant.issuedAt !== scanRecovery.getStore()) throw new Error("Monitor recovery authorization changed");
  const rows = await db`UPDATE monitor_state SET value=jsonb_set(value,'{attemptIds}',(value->'attemptIds') || to_jsonb(${attemptId}::bigint)),
      updated_at=clock_timestamp()
    WHERE key='scanRecovery' AND value=${db.json(grant as never)}
      AND (value->>'issuedAt')::timestamptz > clock_timestamp() - interval '24 hours' RETURNING key`;
  if (!rows.length) throw new Error("Monitor recovery reservation expired");
}

// Source and monitor jobs poll every minute. X article extraction rejoins via content.sweep
// (three-minute minimum age, five-minute schedule, one minute for pickup).
const TURN_MS = 2 * 60_000;
const ARTICLE_TURN_MS = (3 + 5 + 1) * 60_000;
interface Turn {
  waitingUntil?: number;
  articleUntil?: number;
  newsUntil?: number;
  served?: string;
}

interface Wait {
  lastVerifiedAt?: string;
  retryAt?: string;
  budgetWait?: string;
}

async function readyMonitor(db: Db, w: Wait, turn: Turn, now: number): Promise<boolean> {
  if (!w.budgetWait || !w.retryAt || w.retryAt === turn.served || !config.monitorScheduled) return false;
  const due = Date.parse(w.retryAt);
  if (!(now >= due - 60_000 && now < due + TURN_MS && now - Date.parse(w.lastVerifiedAt ?? "") > MONITOR_DELAY_MS)) return false;
  if (await activeRecovery(db)) return false;
  const [cursor] = await db<{ value: { backlog?: { error?: string }[] } }[]>`
    SELECT value FROM monitor_state WHERE key='cursor'`;
  const backlog = cursor?.value.backlog ?? [];
  if (w.budgetWait === "scan") return backlog.some(b => !b.error);
  if (backlog.length) return false;
  const [head] = await db`SELECT id, raw->>'contextPending' AS pending, raw->'tweet'->>'in_reply_to_status_id_str' AS parent
    FROM monitor_posts WHERE processed_at IS NULL AND author=${MONITOR_AUTHOR} ORDER BY published_at,id LIMIT 1`;
  return !!head?.parent && head.pending === "true" && w.budgetWait === `context:${head.id}`;
}

// Under the provider's transaction lock, after reuse/authorization checks and before startAttempt.
// Return only a delay. The caller commits a waiting claim without creating a receipt or dispatch.
export async function ordinaryTurn(db: Db, purpose: string, blocked: number, afterTaking: () => Promise<number>): Promise<number> {
  const news = purpose === "source_fetch" || purpose === "x_article";
  const monitor = purpose === "monitor.scan" || purpose === "monitor.context";
  if (scanRecovery.getStore() || (!news && !monitor) || (monitor && blocked)) return 0;
  const [row] = await db<{ turn: Turn | null; watermarks: Wait | null }[]>`
    SELECT (SELECT value FROM monitor_state WHERE key='socialdataTurn') AS turn,
           (SELECT value FROM monitor_state WHERE key='watermarks') AS watermarks`;
  const turn = row?.turn ?? {};
  const w = row?.watermarks ?? {};
  const now = Date.now();
  const save = async (value: Turn) => db`
    INSERT INTO monitor_state (key,value) VALUES ('socialdataTurn',${db.json(value as never)})
    ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=now()`;
  const markNewsWaiting = async (due: number) => {
    const article = purpose === "x_article";
    const key = article ? "articleUntil" : "waitingUntil";
    const until = due + (article ? ARTICLE_TURN_MS : TURN_MS);
    if ((turn[key] ?? 0) < until - 1000) await save({ ...turn, [key]: until });
  };
  if (blocked) {
    await markNewsWaiting(now + blocked * 1000);
    return 0;
  }
  const newsDue = (turn.newsUntil ?? 0) > now;
  const articleWaiting = (turn.articleUntil ?? 0) > now;
  const waiting = articleWaiting || (turn.waitingUntil ?? 0) > now;
  if (news) {
    if (!newsDue && await readyMonitor(db, w, turn, now) && await afterTaking()) {
      await markNewsWaiting(Date.parse(w.retryAt!));
      return 30;
    }
    if (newsDue || waiting) await save({ served: turn.served });
  } else {
    if (newsDue && await afterTaking()) return 30;
    if (w.budgetWait && w.retryAt && w.retryAt !== turn.served) {
      // An actual attempt consumes this claim even on provider failure. A rollback consumes nothing.
      // Zero means the next opening is already available, not that the other queue is empty.
      const next = waiting && now - Date.parse(w.lastVerifiedAt ?? "") > MONITOR_DELAY_MS ? await afterTaking() : null;
      const pickup = articleWaiting ? ARTICLE_TURN_MS : TURN_MS;
      await save({ ...turn, served: w.retryAt, ...(next !== null ? { newsUntil: now + next * 1000 + pickup } : {}) });
    }
  }
  return 0;
}
