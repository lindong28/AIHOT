import { gate, Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { BudgetExceededError, paidRequest } from "@aihot/backend/providers/receipts";
import { collectPosts, monitorTick, processPending } from "@aihot/backend/monitor/scan";
import { readXSearch, type XBacklog } from "@aihot/backend/sources/x";

const T = tag();
const queries: string[] = [];
const tweet = (id: string, parent?: string) => ({ id_str: id, tweet_created_at: new Date().toISOString(), full_text: `post ${id}`,
  user: { name: "Tibo", screen_name: "thsottiaux" }, in_reply_to_status_id_str: parent });
let answer: (u: URL) => unknown = () => ({ tweets: [] });
const api = await stub((_hit, req) => {
  const u = new URL(req.url, "http://stub");
  queries.push(u.searchParams.get("query") ?? u.pathname);
  return answer(u);
});
process.env.SOCIALDATA_BASE_URL = api.url;
process.env.SOCIALDATA_API_KEY = "test-only";
config.allowPrivateNetworkFetch = true;
config.modelCallsEnabled = false;
let budget: { per_minute: number; per_hour: number; per_day: number };
before(async () => {
  [budget] = await sql`SELECT per_minute, per_hour, per_day FROM budgets WHERE service = 'socialdata'`;
  await sql`UPDATE budgets SET per_minute = 10000, per_hour = 10000, per_day = 100000 WHERE service = 'socialdata'`;
});
after(async () => {
  await sql`UPDATE budgets SET per_minute = ${budget.per_minute}, per_hour = ${budget.per_hour}, per_day = ${budget.per_day} WHERE service = 'socialdata'`;
  await sql`DELETE FROM monitor_state WHERE key IN ('cursor', 'watermarks', 'lookbackPending')`;
  await api.close();
  await closeDb();
});

test("a crash after receipt save replays the same page across time buckets without another purchase", async () => {
  answer = () => ({ tweets: [tweet("900"), tweet("899")], next_cursor: "p2" });
  let saved: { lastId: string | null; backlog: XBacklog[] } = { lastId: "800", backlog: [] };
  const base = `from:crash${T}`;
  const checkpoint = async (tweets: unknown[], state: typeof saved) => {
    if (tweets.length) throw new Error("database unavailable after paid response");
    saved = structuredClone(state);
  };
  await assert.rejects(readXSearch(base, { ...saved, subject: T, window: "2020-01-01T00:00:00Z", checkpoint }), /database unavailable/);
  const hits = api.hits();
  const recovered = await readXSearch(base, { ...saved, subject: T, window: "2030-01-01T00:00:00Z", maxPages: 1,
    checkpoint: async (_tweets, state) => { saved = structuredClone(state); } });
  assert.equal(api.hits(), hits);
  assert.equal(recovered.lastId, "900");
  assert.equal(saved.backlog[0]!.next, "p2");
  assert.equal(saved.backlog[0]!.window, "2020-01-01T00:00:00Z");
});

test("expired cursor recovers by saved ID boundary; older ranges are never truncated to five", async () => {
  answer = (u) => u.searchParams.get("cursor") === "expired" ? new Reply(422, {})
    : u.searchParams.get("query")!.includes("max_id:80") ? { tweets: [tweet("79"), tweet("78")] } : { tweets: [] };
  const base = `from:expiry${T}`;
  let state = { lastId: "100" as string | null, backlog: [
    { query: `${base} since_id:10`, next: "expired", maxId: "80", window: "2020-01-01" },
    ...Array.from({ length: 6 }, (_, i) => ({ query: `from:legacy${i}`, next: "expired", error: "no saved boundary" })),
  ] as XBacklog[] };
  const checkpoint = async (_tweets: unknown[], s: typeof state) => { state = structuredClone(s); };
  const first = await readXSearch(base, { ...state, subject: T, checkpoint });
  assert.equal(first.backlog.length, 7);
  assert.equal(first.backlog[0]!.next, null);
  assert.match(first.backlog[0]!.query, /since_id:10 max_id:80$/);
  const second = await readXSearch(base, { ...state, subject: T, checkpoint });
  assert.deepEqual(second.tweets.map((t) => t.id_str), ["79", "78"]);
  assert.equal(second.backlog.length, 6);
  assert.equal(second.dropped, 0);
});

test("an invalid legacy cursor without an ID boundary remains visible", async () => {
  answer = (u) => u.searchParams.get("cursor") ? new Reply(400, {}) : { tweets: [] };
  const r = await readXSearch(`from:legacy${T}`, { lastId: "100", subject: T, backlog: [{ query: "from:old", next: "bad" }] });
  assert.equal(r.backlog.length, 1);
  assert.match(r.backlog[0]!.error!, /no saved/);
});

test("monitor stores raw pages before context and does not recognize across an unread older page", async () => {
  await sql`DELETE FROM monitor_state WHERE key IN ('cursor', 'watermarks')`;
  await sql`INSERT INTO monitor_state (key, value) VALUES ('cursor', '{"sinceId":null}')`;
  const base = String(BigInt(Date.now()) * 10000n);
  const newest = String(BigInt(base) + 3n);
  const older = String(BigInt(base) + 1n);
  answer = (u) => {
    if (!u.pathname.endsWith("/search")) throw new Error("context fetched during collection");
    if (u.searchParams.get("cursor")) return { tweets: [tweet(older, "22")] };
    if (u.searchParams.get("query")!.includes("since_id:")) return { tweets: [] };
    return { tweets: [tweet(newest, "21")], next_cursor: "older" };
  };
  const first = await collectPosts();
  assert.equal(first.stored, 1);
  const [row] = await sql`SELECT raw FROM monitor_posts WHERE id = ${newest}`;
  assert.equal(row.raw.contextPending, true);
  assert.deepEqual(await processPending(), { processed: 0, failed: 0 }, "older announcement must be collected before newer confirmation is recognized");
  const second = await collectPosts();
  assert.equal(second.stored, 1);
  assert.ok(queries.some((q) => q === `from:thsottiaux since_id:${newest}`));
  const [cursor] = await sql`SELECT value FROM monitor_state WHERE key = 'cursor'`;
  assert.equal(cursor.value.backlog.length, 0);
  assert.equal(cursor.value.sinceId, newest);
});

test("upgrade recovers already paid monitor pages before its first incremental search", async () => {
  const id = String(BigInt(Date.now()) * 100000n);
  await paidRequest({ service: "socialdata", purpose: "monitor.scan", identity: `upgrade-${T}`,
    requestSummary: { query: "from:thsottiaux", type: "Latest" } }, async () => ({ response: { tweets: [tweet(id, "31")] } }));
  await sql`DELETE FROM monitor_state WHERE key = 'cursor'`;
  answer = () => ({ tweets: [] });
  const before = queries.length;
  await collectPosts();
  assert.equal(queries[before], `from:thsottiaux since_id:${id}`);
  const [post] = await sql`SELECT raw FROM monitor_posts WHERE id = ${id}`;
  assert.equal(post.raw.contextPending, true);
});

test("daily lookback and normal tick cannot overwrite the same monitor cursor", async () => {
  const entered = gate();
  const release = gate();
  answer = async () => { entered.open(); await release.promise; return { tweets: [] }; };
  await sql`UPDATE monitor_posts SET processed_at = now() WHERE processed_at IS NULL`;
  const first = monitorTick({ force: true });
  await entered.promise;
  try {
    const other = await monitorTick({ lookbackHours: 48 });
    assert.equal(other.skipped, true);
    assert.ok("reason" in other);
    assert.equal(other.reason, "monitor already running");
  } finally { release.open(); }
  await first;
  answer = () => ({ tweets: [] });
  await monitorTick();
  assert.ok(queries.some((q) => q.startsWith("from:thsottiaux since_time:")), "the contending lookback is consumed by the next tick");
  assert.equal((await sql`SELECT 1 FROM monitor_state WHERE key = 'lookbackPending'`).length, 0);
});

test("bounded monitor recovery finishes only frozen pages and one final increment, never spends on other work", async () => {
  const { activeRecovery, scanRecovery } = await import("@aihot/backend/providers/monitor-allowance");
  const { listBudgets } = await import("@aihot/backend/admin/settings");
  const issuedAt = new Date(Date.now() - 1000).toISOString();
  const grant = { issuedAt, verified: "previous", windows: [T], limit: 2, attemptIds: [] };
  const cursor = { sinceId: "990", backlog: [{ query: "from:thsottiaux since_id:800", next: "resume", window: T }] };
  const budgeted = async () => Number((await listBudgets()).find(b => b.service === "socialdata")!.used_day);
  const get = async (key: string) => (await sql`SELECT value FROM monitor_state WHERE key=${key}`)[0]!.value;
  const request = (purpose: string, id: string) => paidRequest({ service: "socialdata", purpose, identity: T + id }, async () => ({ response: {} }));
  const before = queries.length;
  await sql`UPDATE monitor_posts SET processed_at=now() WHERE processed_at IS NULL`;
  await sql`DELETE FROM monitor_state WHERE key IN ('cursor','watermarks','lookbackPending','scanRecovery')`;
  await sql`INSERT INTO monitor_state(key,value) VALUES ('cursor',${sql.json(cursor)}),('watermarks','{"lastVerifiedAt":"previous"}'),
    ('lookbackPending','{"since":1234,"window":"tomorrow"}'),('scanRecovery',${sql.json(grant)})`;
  try {
    const { autoReleaseUnknownReceipts } = await import("@aihot/backend/admin/runs");
    const { ReceiptRecoveryStoppedError } = await import("@aihot/backend/providers/receipts");
    const lost = { service: "socialdata", purpose: "monitor.context", identity: T + "lost", subject: T + "lost" };
    let sends = 0;
    const send = () => paidRequest(lost, async () => { sends++; throw new Error("response lost"); });
    await assert.rejects(send());
    await sql`UPDATE receipts SET updated_at=now()-interval '31 minutes' WHERE subject=${lost.subject}`;
    await autoReleaseUnknownReceipts();
    const [released] = await sql`SELECT r.status AS parent, a.status AS attempt FROM receipts r JOIN receipt_attempts a
      ON a.receipt_id=r.id AND a.attempt=r.attempts WHERE r.subject=${lost.subject}`;
    assert.equal(released!.parent, "failed");
    assert.equal(released!.attempt, "unknown");
    await request("source_fetch", "base");
    const normal = await budgeted();
    await sql`UPDATE budgets SET per_minute=10000,per_day=${normal},per_hour=1 WHERE service='socialdata'`;
    await assert.rejects(scanRecovery.run(issuedAt, send), ReceiptRecoveryStoppedError);
    assert.equal(sends, 1);
    assert.deepEqual((await get("scanRecovery")).attemptIds, []);
    await assert.rejects(request("monitor.scan","ordinary"), BudgetExceededError);
    await assert.rejects(scanRecovery.run(issuedAt, () => request("source_fetch","news")), BudgetExceededError);
    answer = () => ({ tweets: [] });
    await monitorTick();
    assert.deepEqual(queries.slice(before), ["from:thsottiaux since_id:800"]);
    const first = await get("scanRecovery");
    assert.equal(first.attemptIds.length, 1);
    assert.equal((await get("watermarks")).lastVerifiedAt, "previous");
    assert.equal((await get("cursor")).backlog[0].window, first.finalWindow);
    assert.equal(await budgeted(), normal);
    await sql`UPDATE budgets SET per_minute=1 WHERE service='socialdata'`;
    await monitorTick();
    assert.equal((await get("scanRecovery")).attemptIds.length, 1);
    assert.equal((await get("cursor")).backlog[0].window, first.finalWindow);
    await sql`UPDATE budgets SET per_minute=10000 WHERE service='socialdata'`;
    await monitorTick();
    const finished = await get("scanRecovery");
    assert.equal(finished.attemptIds.length, 2);
    assert.equal((await get("watermarks")).lastVerifiedAt, first.finalWindow);
    assert.equal((await get("lookbackPending")).window, "tomorrow");
    assert.deepEqual(queries.slice(before), ["from:thsottiaux since_id:800","from:thsottiaux since_id:990"]);
    assert.equal(await activeRecovery(sql), null);
    assert.equal(await budgeted(), normal);
    await assert.rejects(scanRecovery.run(issuedAt, () => request("monitor.context","closed")), BudgetExceededError);

    // Race two context requests for one remaining reservation. Reusing a result is free.
    await sql`UPDATE monitor_state SET value=value || ${sql.json({ limit: 3, verified: first.finalWindow })} WHERE key='scanRecovery'`;
    const calls = await scanRecovery.run(issuedAt, () => Promise.allSettled(["a","b"].map(i => request("monitor.context",i))));
    assert.equal(calls.filter(c => c.status === "fulfilled").length, 1);
    const reused = await request("monitor.context", calls[0]!.status === "fulfilled" ? "a" : "b");
    assert.equal(reused.reused, true);
    assert.equal((await get("scanRecovery")).attemptIds.length, 3);
    assert.equal(await budgeted(), normal);
    await sql`UPDATE monitor_state SET value=value || '{"limit":4,"issuedAt":"2020-01-01T00:00:00Z"}'::jsonb WHERE key='scanRecovery'`;
    assert.equal(await activeRecovery(sql), null);
    await assert.rejects(scanRecovery.run("2020-01-01T00:00:00Z", () => request("monitor.context","old")), BudgetExceededError);
  } finally {
    await sql`DELETE FROM monitor_state WHERE key IN ('cursor','watermarks','lookbackPending','scanRecovery')`;
    await sql`UPDATE budgets SET per_minute=10000,per_hour=10000,per_day=100000 WHERE service='socialdata'`;
  }
});

test("rolling budget waits for the latest blocking release, including lower limits", async () => {
  const service = `test-budget-${T}`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day) VALUES (${service}, 10, 10, 10)`;
  for (let i = 0; i < 3; i++) await paidRequest({ service, purpose: "test", identity: i }, async () => ({ response: {} }));
  await sql`UPDATE receipt_attempts SET started_at = now() - interval '30 seconds' WHERE service = ${service}`;
  await sql`UPDATE budgets SET per_minute = 1, per_hour = 2, per_day = 3 WHERE service = ${service}`;
  await assert.rejects(paidRequest({ service, purpose: "test", identity: "blocked" }, async () => { throw new Error("must not send"); }), (e: unknown) => {
    assert.ok(e instanceof BudgetExceededError);
    assert.ok(e.retryAfterSeconds > 86360 && e.retryAfterSeconds <= 86371, "day window dominates hour and minute");
    return true;
  });
  await sql`UPDATE budgets SET per_day = 10000 WHERE service = ${service}`;
  await assert.rejects(paidRequest({ service, purpose: "test", identity: "hour" }, async () => ({ response: {} })), (e: unknown) => e instanceof BudgetExceededError && e.retryAfterSeconds > 3560 && e.retryAfterSeconds <= 3571);
  await sql`UPDATE budgets SET per_hour = 10000 WHERE service = ${service}`;
  await assert.rejects(paidRequest({ service, purpose: "test", identity: "minute" }, async () => ({ response: {} })), (e: unknown) => e instanceof BudgetExceededError && e.retryAfterSeconds > 20 && e.retryAfterSeconds <= 31);
  await sql`UPDATE receipt_attempts SET started_at = now() - interval '2 days' WHERE service = ${service}`;
  await paidRequest({ service, purpose: "test", identity: "released" }, async () => ({ response: {} }));
});

test("only explicit tweet privacy stops a monitor parent chain, with reusable evidence", async () => {
  const { getTweet } = await import("@aihot/backend/providers/socialdata");
  const { ProviderRejectedError } = await import("@aihot/backend/providers/receipts");
  const observed = "Forbidden: Requested resource cannot be viewed due to user's privacy settings";
  const lookup = (id: string, subject = T, purpose = "monitor.context") => getTweet(id, { subject, purpose });
  for (const [i, message] of [observed, "Tweet not available"].entries()) {
    const id = T + "restricted" + i;
    answer = () => new Reply(403, { status: "error", message });
    const hits = api.hits();
    assert.equal(await lookup(id), null);
    assert.equal(await lookup(id, T + "other"), null);
    assert.equal(api.hits(), hits + 1);
    const [a] = await sql`SELECT a.status,a.cost,a.usage,a.response FROM receipt_attempts a JOIN receipts r ON r.id=a.receipt_id
      WHERE r.request->>'tweet'=${id}`;
    assert.equal(a!.status, "received");
    assert.equal(a!.cost, null);
    assert.equal(a!.response, null);
    assert.equal(a!.usage.unavailable, "private");
    await assert.rejects(lookup(id, T, "not-monitor"), ProviderRejectedError);
  }
  const legacy = T + "parent";
  const error = "socialdata HTTP 403: " + JSON.stringify({ status: "error", message: observed });
  await assert.rejects(paidRequest({ service: "socialdata", purpose: "monitor.context", subject: T, identity: { tweet: legacy },
    requestSummary: { tweet: legacy } }, async () => { throw new ProviderRejectedError(error, 403, false); }));
  const oldHits = api.hits();
  assert.equal(await lookup(legacy, T + "later"), null);
  assert.equal(api.hits(), oldHits);
  const [prior] = await sql`SELECT status,attempts FROM receipts WHERE request->>'tweet'=${legacy}`;
  assert.equal(prior!.status, "failed");
  assert.equal(prior!.attempts, 1);
  for (const [i, response] of [new Reply(403, { status: "error", message: "Forbidden" }),
    new Reply(403, { message: observed }), new Reply(401, { status: "error", message: observed }),
    new Reply(429, { status: "error", message: observed })].entries()) {
    answer = () => response;
    await assert.rejects(lookup(T + "denied" + i), ProviderRejectedError);
  }
  answer = () => new Reply(404, {});
  assert.equal(await lookup(T + "gone"), null);
  answer = () => tweet("42");
  assert.equal((await lookup(T + "visible"))?.id_str, "42");
});

test("empty search costs are explicitly an estimated bound, not zero billing", async () => {
  answer = () => ({ tweets: [] });
  const base = `from:empty${T}`;
  await readXSearch(base, { lastId: "1", backlog: [], subject: T });
  const [receipt] = await sql`SELECT usage, cost, cost_basis FROM receipts WHERE service = 'socialdata' AND request->>'query' = ${`${base} since_id:1`}`;
  assert.equal(receipt.cost, 0.0002);
  assert.equal(receipt.cost_basis, "estimated");
  assert.equal(receipt.usage.costLowerUsd, 0);
  assert.equal(receipt.usage.costUpperUsd, 0.0002);
});

// The clock crosses the reader's delay threshold *while* both consumers are waiting.
test("one ordinary opening goes to an overdue blocked scan, then back to waiting news", async t => {
  const enabled = t.mock.getter(config, "monitorScheduled", () => true);
  const get = async (key: string) => (await sql`SELECT value FROM monitor_state WHERE key=${key}`)[0]?.value;
  const slots = async (n: number) => sql`UPDATE budgets SET per_day = (SELECT count(*)::int FROM receipt_attempts
    WHERE service='socialdata' AND origin='live' AND started_at > now()-interval '24 hours') + ${n}::int WHERE service='socialdata'`;
  const age = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const move = async (verified: number, retry: number) => sql`UPDATE monitor_state SET value=value ||
    ${sql.json({ lastVerifiedAt: age(verified), retryAt: age(retry) })} WHERE key='watermarks'`;
  const news = (i: string, purpose = "source_fetch") => paidRequest({ service: "socialdata", purpose, identity: T + "turn" + i },
    async () => ({ response: {} }));
  await sql`DELETE FROM monitor_state WHERE key IN ('watermarks','cursor','socialdataTurn')`;
  await sql`UPDATE monitor_posts SET processed_at=now() WHERE processed_at IS NULL`;
  await sql`INSERT INTO monitor_state(key,value) VALUES ('cursor','{"sinceId":"123"}'),('watermarks',${sql.json({ lastVerifiedAt: age(39) })})`;
  answer = () => ({ tweets: [] });
  try {
    await news("seed");
    await slots(0);
    const hits = api.hits();
    await monitorTick({ force: true });
    assert.equal(api.hits(), hits);
    assert.ok((await get("watermarks")).retryAt);
    await assert.rejects(news("a"), BudgetExceededError);
    await move(41, 0);
    await slots(2);
    const pair = await Promise.allSettled([news("a"), news("b","x_article")]);
    assert.equal(pair.filter(r => r.status === "fulfilled").length, 1, "parallel news may use spare capacity but leave one opening");
    const held = pair.find(r => r.status === "rejected");
    assert.ok(held?.reason instanceof BudgetExceededError);
    assert.equal((await news("seed")).reused, true);
    await monitorTick();
    assert.equal(api.hits(), hits + 1);
    assert.deepEqual((await get("cursor")).backlog, []);
    assert.ok(Date.parse((await get("watermarks")).lastVerifiedAt) > Date.now() - 10_000);
    await slots(1);
    const blocked = () => paidRequest({ service: "socialdata", purpose: "monitor.context", identity: T + "turncontext" },
      async () => ({ response: {} }));
    await assert.rejects(blocked(), BudgetExceededError);
    await news("next");
    await assert.rejects(blocked(), BudgetExceededError);
    await slots(1);
    await blocked();

    await monitorTick({ force: true });
    await move(39, 0);
    await slots(1);
    await news("healthy");
    await move(44, 3);
    await slots(1);
    await news("expired");
    await move(45, 0);
    await sql`UPDATE monitor_state SET value=value-'budgetWait' WHERE key='watermarks'`;
    await slots(1);
    await news("only-a-page-retry");
    await monitorTick({ force: true });
    await move(45, 0);
    await slots(1);
    enabled.mock.mockImplementation(() => false);
    await news("monitor-disabled");
    enabled.mock.mockImplementation(() => true);

    // A continuation wins before another incremental scan, but never advances verification alone.
    const verified = (await get("watermarks")).lastVerifiedAt;
    await sql`UPDATE monitor_state SET value=${sql.json({ sinceId: "321", backlog: [
      { query: "from:thsottiaux since_id:123", window: T, next: "cont" }] })} WHERE key='cursor'`;
    await slots(1);
    const q = queries.length;
    await monitorTick();
    assert.deepEqual(queries.slice(q), ["from:thsottiaux since_id:123"]);
    assert.equal((await get("watermarks")).lastVerifiedAt, verified);
    await slots(1);
    await news("after-continuation");

    // The same scarce slot must next reach a waiting parent, not yet another incremental scan.
    const id = String(BigInt(Date.now()) * 1000n);
    const parent = String(BigInt(id) - 1n);
    const grandparent = String(BigInt(id) - 2n);
    answer = () => ({ tweets: [tweet(id, parent)] });
    await slots(1);
    await monitorTick({ force: true });
    assert.equal((await get("watermarks")).budgetWait, `context:${id}`);
    await assert.rejects(news("competing", "x_article"), BudgetExceededError);
    await move(46, 0);
    // Two slots free up before the next tick. The parent must leave the other for news.
    await slots(2);
    const before = queries.length;
    answer = () => tweet(parent, grandparent);
    await monitorTick();
    assert.deepEqual(queries.slice(before), [`/twitter/tweets/${parent}`]);
    assert.equal((await get("watermarks")).budgetWait, `context:${id}`);
    assert.ok(Date.parse((await get("watermarks")).retryAt) > Date.now());
    // The pending article must survive a five-minute content.sweep interval.
    assert.ok((await get("socialdataTurn")).newsUntil >= Date.now() + 5 * 60_000);
    await move(47, 0);
    await slots(1);
    await monitorTick();
    assert.equal(queries.length, before + 1, "the next opening belongs to waiting news");
    await news("competing", "x_article");
    await sql`DELETE FROM monitor_posts WHERE id=${id}`;

    // The 48h lookback must not advance the cursor past the first 12h of a 60h outage.
    await sql`UPDATE monitor_state SET value='{"sinceId":"100"}' WHERE key='cursor'`;
    await sql`UPDATE monitor_state SET value=${sql.json({ lastVerifiedAt: age(60 * 60) })} WHERE key='watermarks'`;
    const early = String(BigInt(id) + 110n);
    const recent = String(BigInt(id) + 120n);
    const post = (i: string, hours: number) => ({ ...tweet(i, grandparent), tweet_created_at: age(hours * 60) });
    answer = u => ({ tweets: u.searchParams.get("query")?.includes("since_id:100")
      ? [post(recent, 30), post(early, 50)] : [post(recent, 30)] });
    await slots(1);
    await monitorTick({ lookbackHours: 48 });
    const after = await get("cursor");
    const [stored] = await sql`SELECT count(*)::int AS n FROM monitor_posts WHERE id IN (${early},${recent})`;
    assert.ok(stored.n === 2 || after.sinceId === "100" || after.backlog.some((b: XBacklog) => b.query === "from:thsottiaux since_id:100"),
      "an incomplete lookback cannot lose the older incremental range");
    await slots(1);
    await monitorTick({ force: true });
    const posts = await sql`DELETE FROM monitor_posts WHERE id IN (${early},${recent}) RETURNING id`;
    assert.equal(posts.length, 2);
  } finally {
    await sql`DELETE FROM monitor_state WHERE key IN ('watermarks','cursor','socialdataTurn')`;
    await sql`UPDATE budgets SET per_day=100000 WHERE service='socialdata'`;
  }
});
