// An operator may fund a single interrupted scan. No grant is created by a timer or by a retry.
// The attempt IDs stay on the original ledger even after the extra allowance has closed.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type Db } from "../db.ts";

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
