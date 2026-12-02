-- Print one private monitoring snapshot. Invoke with psql -XqAt -v ON_ERROR_STOP=1.
\set ON_ERROR_STOP on
\if :{?public_origin}
\else
\set public_origin ''
\endif
\if :{?through_date}
\else
\set through_date ''
\endif
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout = '30s';
WITH clock AS (
  SELECT now() AS observed_at, now() AT TIME ZONE 'Asia/Shanghai' AS local_now
), bounds AS (
  SELECT least(nullif(:'through_date','')::date,(local_now - interval '8 hours')::date) AS last_due
  FROM clock
), calendar AS (
  -- composeDaily publishes date D at 08:00 Shanghai. The native missing-issue alert starts at 10:00.
  SELECT to_char(d, 'YYYY-MM-DD') AS key,
         (d + interval '8 hours') AT TIME ZONE 'Asia/Shanghai' AS due_at
  FROM clock CROSS JOIN bounds
  CROSS JOIN LATERAL generate_series(
    greatest(last_due - 179, least((SELECT min(key)::date FROM reports WHERE kind = 'daily'),
          (SELECT (min(started_at) AT TIME ZONE 'Asia/Shanghai')::date FROM job_runs WHERE job = 'reports.daily'),
          (local_now - interval '8 hours')::date))::timestamp,
    last_due::timestamp, interval '1 day'
  ) AS d
), leads AS MATERIALIZED (
  SELECT d.key, r.id, r.attempts, r.status, r.updated_at
  FROM calendar d JOIN receipts r ON r.subject = 'report:daily:' || d.key
  WHERE r.purpose = 'report_lead' AND r.origin = 'live'
), expected AS (
  SELECT key, sum(attempts) AS n, max(updated_at) AS last_receipt,
         bool_or(status = 'failed') AS failed
  FROM leads GROUP BY key
), attempts AS (
  -- receipt_reviews is keyed by (receipt_id, attempt). A confirmed non-billable request costs zero;
  -- 'billed' without an amount does not establish a USD price.
  SELECT l.key, a.status, a.finished_at, a.output_validation_error,
         CASE WHEN v.billed IS FALSE THEN 0
              WHEN a.cost >= 0 AND a.currency = 'USD' AND a.cost_basis IN ('actual','estimated') THEN a.cost END AS usd,
         (v.billed IS NOT FALSE AND a.cost_basis = 'estimated') AS estimated
  FROM leads l JOIN receipt_attempts a ON a.receipt_id = l.id AND a.origin = 'live'
  LEFT JOIN receipt_reviews v ON v.receipt_id = a.receipt_id AND v.attempt = a.attempt
), charges AS (
  -- Count each source attempt once. Retransmitting the same Gateway UUID does not add a model call.
  SELECT key, count(*) AS n, count(*) FILTER (WHERE status = 'received' OR output_validation_error IS NOT NULL) AS accepted,
         count(*) FILTER (WHERE status IN ('unknown','pending')) AS uncertain,
         count(usd) AS priced, sum(usd) AS subtotal, bool_or(estimated) AS estimated,
         min(finished_at) FILTER (WHERE status = 'failed' OR output_validation_error IS NOT NULL) AS first_error
  FROM attempts GROUP BY key
), runs AS (
  -- A failed hourly catch-up can concern a different edition. Attribute only a returned edition
  -- key or the source's own typed Receipt error containing an edition-linked receipt ID.
  SELECT coalesce(l.key, j.detail->>'key') AS key, j.status, coalesce(j.finished_at,j.started_at) AS at
  FROM job_runs j LEFT JOIN leads l ON l.id::text = substring(j.error FROM '^Error: Receipt ([0-9]+) ')
  WHERE j.job IN ('reports.daily','reports.catch-up')
    AND (l.id IS NOT NULL OR (j.job = 'reports.daily' AND j.detail ? 'key'))
  UNION ALL
  SELECT substr(k, 7), j.status, coalesce(j.finished_at,j.started_at)
  FROM job_runs j CROSS JOIN LATERAL jsonb_array_elements_text(j.detail->'generated') AS k
  WHERE j.job = 'reports.catch-up' AND j.status = 'ok' AND k LIKE 'daily:%'
), run_counts AS (
  SELECT key, count(*) AS n, count(*) FILTER (WHERE status = 'failed') AS failures,
         min(at) FILTER (WHERE status = 'failed') AS first_error,
         max(at) FILTER (WHERE status = 'failed') AS last_error
  FROM runs GROUP BY key
), queue_runs AS (
  -- Retained pg-boss jobs cover failures before creation of a model receipt. An explicit
  -- reconsideration uses its payload key; ordinary daily work uses Shanghai date at execution.
  SELECT coalesce(data#>>'{report,key}',to_char(started_on AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')) AS key,
         state, completed_on, started_on, retry_count,
         (data#>>'{report,key}' IS NOT NULL
          OR (created_on AT TIME ZONE 'Asia/Shanghai')::date = (started_on AT TIME ZONE 'Asia/Shanghai')::date) AS same_edition
  FROM pgboss.job WHERE name = 'cron.reports.daily' AND started_on IS NOT NULL
), queue_errors AS (
  SELECT key, least(min(completed_on) FILTER (WHERE state = 'failed'),
                    min(started_on) FILTER (WHERE retry_count > 0 AND same_edition)) AS first_error,
         max(completed_on) FILTER (WHERE state = 'failed') AS last_error,
         sum(retry_count) FILTER (WHERE same_edition) AS retries
  FROM queue_runs GROUP BY key
), facts AS (
  SELECT d.key, d.due_at, p.generated_at, p.created_at AS published_at,
         p.content#>>'{metrics,totalEvents}' AS entries,
         (p.origin = 'model' AND p.revision = 1 AND p.content#>>'{metrics,totalEvents}' = '0' AND e.n IS NULL) IS TRUE AS empty_without_call,
         least(j.first_error, q.first_error, a.first_error) AS first_error,
         greatest(j.last_error, q.last_error, CASE WHEN e.failed THEN e.last_receipt END) AS last_error,
         coalesce(j.n,0) AS tagged_runs, coalesce(j.failures,0) AS failed_runs, coalesce(q.retries,0) AS retries,
         e.n AS expected_n, coalesce(a.n,0) AS recorded, coalesce(a.accepted,0) AS accepted,
         coalesce(a.uncertain,0) AS uncertain, coalesce(a.priced,0) AS priced, a.subtotal, a.estimated
  FROM calendar d LEFT JOIN reports p ON p.kind = 'daily' AND p.key = d.key
  LEFT JOIN expected e ON e.key = d.key LEFT JOIN charges a ON a.key = d.key
  LEFT JOIN run_counts j ON j.key = d.key LEFT JOIN queue_errors q ON q.key = d.key
), items AS (
  SELECT f.*, CASE WHEN generated_at IS NOT NULL THEN
                     CASE WHEN entries = '0' THEN 'no_topic' WHEN first_error <= published_at THEN 'recovered' ELSE 'delivered' END
                   WHEN last_error IS NOT NULL THEN 'failed'
                   WHEN observed_at < due_at + interval '2 hours' THEN 'pending'
                   ELSE 'expired' END AS status,
         CASE WHEN empty_without_call THEN 0
              WHEN expected_n = recorded AND uncertain = 0 THEN accepted END AS dispatches,
         CASE WHEN empty_without_call THEN 0
              WHEN expected_n = recorded AND priced = recorded AND recorded > 0 THEN subtotal END AS usd
  FROM facts f CROSS JOIN clock
)
SELECT json_build_object('observed_at', observed_at, 'items', coalesce((
  SELECT json_agg(jsonb_strip_nulls(jsonb_build_object(
    'key', key, 'status', status,
    'at', coalesce(generated_at,last_error,CASE WHEN status='expired' THEN due_at + interval '2 hours' ELSE due_at END),
    'summary', concat_ws('。',
      CASE status WHEN 'no_topic' THEN '本期已出刊，入选条目为 0'
        WHEN 'delivered' THEN '本期已出刊' WHEN 'recovered' THEN '本期在早前失败后已出刊'
        WHEN 'failed' THEN '本期未出刊，源端记录了执行失败'
        WHEN 'pending' THEN '已到出刊时间，仍在源端等待窗口内'
        ELSE '本期已过 10:00，源库未见刊物或可归期的终态失败' END,
      CASE WHEN tagged_runs > 0 THEN format('明确关联本期的运行 %s 次，失败 %s 次',tagged_runs,failed_runs) END,
      CASE WHEN retries > 0 THEN format('源日报队列重试 %s 次',retries) END,
      CASE WHEN empty_without_call THEN '空期未调用导读模型' WHEN expected_n IS NULL THEN '未找到可归期的模型回执，费用未知'
           ELSE format('源端模型请求记录 %s 笔，USD 费用覆盖 %s/%s 笔',recorded,priced,greatest(expected_n,recorded)) END,
      CASE WHEN usd IS NULL AND priced > 0 THEN format('已知费用小计 %s USD',subtotal) END),
    'url', CASE WHEN generated_at IS NOT NULL AND :'public_origin' ~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?$'
                THEN :'public_origin' || '/daily/' || key END
  )) || jsonb_build_object('attempts',dispatches,'cost_usd',usd,'cost_kind',
       CASE WHEN usd IS NULL THEN 'unknown' WHEN estimated THEN 'estimated' ELSE 'actual' END) ORDER BY key)
  FROM items
), '[]'::json)) FROM clock;
COMMIT;
