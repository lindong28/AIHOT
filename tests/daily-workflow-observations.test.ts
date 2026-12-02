// Run the actual read-only psql adapter. Temporary source tables isolate these cases from other tests.
import './setup.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { closeDb, sql } from '@aihot/backend/db';
import { getBoss, stopBoss } from '@aihot/backend/jobs/queue';

let queueJob: string | null = null;
after(async () => {
  if (queueJob) await sql`DELETE FROM pgboss.job WHERE name='cron.reports.daily' AND id=${queueJob}`;
  await stopBoss();
  await closeDb();
});

test('attributes retries, dispatches, missing issues and USD coverage to each report key', async () => {
  const boss = await getBoss();
  await boss.createQueue('cron.reports.daily');
  queueJob = await boss.send('cron.reports.daily', {});
  assert.ok(queueJob);
  await sql`UPDATE pgboss.job SET state='completed', retry_count=1,
    created_on=((now() AT TIME ZONE 'UTC')::date - 11 + time '00:00') AT TIME ZONE 'UTC',
    started_on=((now() AT TIME ZONE 'UTC')::date - 11 + time '00:05') AT TIME ZONE 'UTC',
    completed_on=((now() AT TIME ZONE 'UTC')::date - 11 + time '02:01') AT TIME ZONE 'UTC'
    WHERE name='cron.reports.daily' AND id=${queueJob}`;
  const script = readFileSync(new URL('../scripts/daily-workflow-observations.sql', import.meta.url), 'utf8');
  const fixture = `
    SET TIME ZONE 'UTC';
    CREATE TEMP TABLE reports (kind text, key text, content jsonb, generated_at timestamptz, created_at timestamptz, origin text, revision int);
    CREATE TEMP TABLE receipts (id bigint, subject text, purpose text, origin text, attempts int, status text, updated_at timestamptz);
    CREATE TEMP TABLE receipt_reviews (receipt_id bigint, attempt int, billed boolean);
    CREATE TEMP TABLE receipt_attempts (receipt_id bigint, attempt int, origin text, status text, cost numeric, currency text, cost_basis text, finished_at timestamptz, output_validation_error text);
    CREATE TEMP TABLE job_runs (job text, status text, detail jsonb, error text, started_at timestamptz, finished_at timestamptz);
    INSERT INTO reports SELECT 'daily',(current_date-i)::text, jsonb_build_object('metrics',jsonb_build_object('totalEvents',n)),
      current_date-i + interval '2 hours',current_date-i + interval '2 hours','model',1
      FROM (VALUES(220,1),(11,1),(10,3),(9,0),(8,2),(7,1),(6,1)) v(i,n);
    INSERT INTO receipts SELECT i,'report:daily:'||(current_date-i),'report_lead','live',n,s,current_date-i
      FROM (VALUES(10,2,'completed'),(8,2,'completed'),(7,2,'completed'),(6,3,'completed'),(5,1,'unknown')) v(i,n,s);
    INSERT INTO receipt_attempts SELECT i,row_number() OVER (PARTITION BY i ORDER BY s),'live',s,c,cur,b,current_date-i+interval '1 hour',CASE WHEN i=8 AND s='failed' THEN 'invalid model output' END
      FROM (VALUES(10,'failed',null,null,null),(10,'received',0.1,'USD','actual'),(8,'failed',0.1,'USD','actual'),(8,'received',0.2,'USD','estimated'),
        (7,'received',0.1,'USD','actual'),(7,'unknown',null,null,null),(6,'received',0.1,'EUR','actual'),
        (5,'unknown',null,null,null)) v(i,s,c,cur,b);
    INSERT INTO receipt_reviews VALUES (10,1,false);
    INSERT INTO job_runs VALUES
      ('reports.daily','failed',null,'Error: Receipt 8 will recover after 20s',current_date-8,current_date-8),
      ('reports.daily','failed',null,'Error: Receipt 5 automatic recovery stopped',current_date-5,current_date-5),
      ('reports.catch-up','failed',null,'Error: Receipt 5 automatic recovery stopped',current_date-4,current_date-4),
      ('reports.catch-up','failed',null,'unattributable',current_date-3,current_date-3);
  `;
  const raw = execFileSync('psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1', '-v', 'public_origin=https://news.example.test',
    process.env.DATABASE_URL!], {input: fixture + script, encoding: 'utf8'});
  const {observed_at,items} = JSON.parse(raw);
  const date = new Date(observed_at).toISOString().slice(0,10);
  const at = (days: number) => items.find((i: {key:string}) =>
    i.key === new Date(Date.parse(date) - days * 86400000).toISOString().slice(0,10));
  assert.equal(items.length,180);
  assert.equal(at(11).status,'recovered');
  assert.match(at(11).summary,/队列重试 1 次/);
  assert.deepEqual([at(10).status, at(10).attempts, at(10).cost_usd, at(10).cost_kind], ['recovered',1,0.1,'actual']);
  assert.deepEqual([at(9).status, at(9).attempts, at(9).cost_usd], ['no_topic',0,0]);
  assert.deepEqual([at(8).status, at(8).attempts, at(8).cost_usd, at(8).cost_kind], ['recovered',2,0.3,'estimated']);
  assert.equal(at(8).url, 'https://news.example.test/daily/' + at(8).key);
  assert.deepEqual([at(7).status, at(7).attempts, at(7).cost_usd, at(7).cost_kind], ['delivered',null,null,'unknown']);
  assert.match(at(7).summary, /1\/2/);
  assert.match(at(7).summary, /0\.1 USD/);
  assert.deepEqual([at(6).attempts,at(6).cost_usd], [null,null]); // Historical attempts not retained.
  assert.deepEqual([at(5).status, at(5).attempts, at(5).cost_usd], ['failed',null,null]);
  assert.match(at(5).summary, /运行 2 次/);
  assert.equal(at(5).url, undefined);
  assert.deepEqual([at(4).status,at(3).status], ['expired','expired']);
  const cutoff = new Date(Date.parse(date) - 200 * 86400000).toISOString().slice(0,10);
  const history = JSON.parse(execFileSync('psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1', '-v', 'through_date='+cutoff,
    process.env.DATABASE_URL!], {input:fixture+script,encoding:'utf8'}));
  assert.equal(history.items.length,21);
  assert.equal(history.items.at(-1).key,cutoff);
  assert.equal(history.items[0].url,undefined);
  assert.equal(at(0).status, new Date(observed_at).getUTCHours() < 2 ? 'pending' : 'expired');
});
