import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql, closeDb } from '@aihot/backend/db';
import { paidRequest, logicalKeyFor } from '@aihot/backend/providers/receipts';
import { GatewayResponseError } from '@aihot/backend/providers/gateway-error';
import { withReconsideration, reconsiderationBatchStopped } from '@aihot/backend/providers/reconsideration';
import { createReceiptRecoveryBatch, advanceReceiptRecoveryBatch, settleReceiptRecoveryBatch, receiptRecoveryStatus } from '@aihot/backend/admin/receipt-batch-recovery';
import { stopBoss } from '@aihot/backend/jobs/queue';
import { settleReceiptReviews } from '@aihot/backend/admin/receipt-reviews';

after(async () => { await stopBoss(); await closeDb(); });
const failure = (id: string, policy = false) => new GatewayResponseError(400,id,{version:1,httpStatus:400,category:policy?'content_policy_rejected':'invalid_request',providerCode:null,retryable:false});
async function fixture(purpose='prefilter_article', subject?: string, attemptTag?: string) {
  if (!subject) {
    const id=tag(), source=tag();
    await sql`INSERT INTO sources(id,name,kind,enabled) VALUES(${source},'test','rss',false)`;
    await sql`INSERT INTO articles(id,source_id,identity_key,url,title,processing_state,body_status,discovered_at,timeline_at)
      VALUES(${id},${source},${id},${`https://example.test/${id}`},'test','failed','ok',now(),now())`;
    subject=`article:${id}@1`;
  }
  const req={service:'reconsider-test',purpose,subject,attemptTag,model:'fixture',identity:{id:tag()},gatewayRequestId:randomUUID(),gatewayRecovery:true,outputMaxAttempts:3,
    requestSummary:{gateway:{baseUrl:'http://127.0.0.1:1',project:'fixture',mode:'personal',model:'fixture',routes:[{provider:'fixture'}],registryRevision:'fixture',retry:{maxAttempts:1}}}};
  await assert.rejects(paidRequest(req,async()=>{throw failure(req.gatewayRequestId);}));
  const [r]=await sql`SELECT * FROM receipts WHERE logical_key=${logicalKeyFor(req)}`;
  const snapshot={id:Number(r!.id),attempt:1,requestId:req.gatewayRequestId,logicalKey:logicalKeyFor(req)};
  const ref={receiptId:snapshot.id,attempt:1};
  return {req,snapshot,ref,batch:tag()};
}
async function authorize(f: Awaited<ReturnType<typeof fixture>>) {
  await createReceiptRecoveryBatch(f.batch,'fixture explicit one generation',undefined,{receipts:[f.snapshot],acceptDuplicateCharge:true});
  await advanceReceiptRecoveryBatch(f.batch,6);
}
const ok=async()=>({response:{ok:true}});

for(const changedKey of [false,true]) test(`one authorized generation, changed input=${changedKey}, original bill preserved`,async()=>{
  const f=await fixture();
  const before=await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${f.snapshot.id}`;
  let calls=0;
  await assert.rejects(paidRequest(f.req,async()=>{calls++;return ok();}));
  assert.equal(calls,0);
  await authorize(f);
  const req={...f.req,gatewayRequestId:randomUUID(),...(changedKey?{identity:{id:tag()}}:{})};
  const result=await withReconsideration(f.ref,()=>paidRequest(req,async()=>{calls++;return ok();}));
  assert.equal(calls,1);
  assert.equal((await withReconsideration(f.ref,()=>paidRequest(req,async()=>{calls++;return ok();}))).reused,true);
  assert.equal(calls,1);
  assert.deepEqual(await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${f.snapshot.id} AND attempt=1`,before);
  assert.equal((await createReceiptRecoveryBatch(f.batch,'repeat',undefined,{receipts:[f.snapshot],acceptDuplicateCharge:true})).reused,true);
  await assert.rejects(withReconsideration(f.ref,()=>paidRequest({...req,identity:{id:tag()}},ok)),/consumed/);
  assert.ok(result.receiptId);
  // A genuinely later, different logical request outside this recovery execution remains normal.
  await paidRequest({...req,identity:{id:tag()}},ok);
});

test('concurrent same and different keys share one atomic generation',async()=>{
  for(const different of [false,true]) {
    const f=await fixture();await authorize(f);let calls=0;
    const outcomes=await Promise.allSettled([0,1].map(i=>withReconsideration(f.ref,()=>paidRequest({...f.req,gatewayRequestId:randomUUID(),...(different?{identity:{id:`${tag()}-${i}`}}:{})},async()=>{calls++;await new Promise(r=>setTimeout(r,30));return ok();}))));
    assert.equal(calls,1);assert.ok(outcomes.some(r=>r.status==='fulfilled'));
  }
});

test('new rejection stops cohort; a consumed failed generation cannot escape through ordinary retries',async()=>{
  const f=await fixture();await authorize(f);
  const req={...f.req,identity:{id:tag()},gatewayRequestId:randomUUID()};
  await assert.rejects(withReconsideration(f.ref,()=>paidRequest(req,async()=>{throw failure(req.gatewayRequestId);}))); 
  assert.equal(await reconsiderationBatchStopped(sql,f.batch),true);
  await assert.rejects(withReconsideration(f.ref,()=>paidRequest({...req,identity:{id:tag()}},ok)),/consumed/);
  const [consumed]=await sql`SELECT id FROM receipts WHERE logical_key=${logicalKeyFor(req)}`;
  // Model-output or transport failure does not renew the one-generation authority.
  await sql`UPDATE receipts SET status='failed' WHERE id=${consumed!.id}`;
  await sql`UPDATE receipt_attempts SET error_details=NULL,error=NULL WHERE receipt_id=${consumed!.id}`;
  await assert.rejects(paidRequest(req,ok),/consumed/);
});

for(const change of ['uuid','key','attempt','stop','policy','consent']) test(`authorization rejects ${change}`,async()=>{
  const f=await fixture();const s={...f.snapshot};
  if(change==='uuid')s.requestId=randomUUID();
  if(change==='key')s.logicalKey+='changed';
  if(change==='attempt')s.attempt++;
  if(change==='stop')await sql`UPDATE receipt_reviews SET disposition='stopped' WHERE receipt_id=${s.id}`;
  if(change==='policy')await sql`UPDATE receipt_attempts SET error_details='{"version":1,"httpStatus":400,"category":"content_policy_rejected"}' WHERE receipt_id=${s.id}`;
  await assert.rejects(createReceiptRecoveryBatch(f.batch,'fixture',undefined,{receipts:[s],acceptDuplicateCharge:change!=='consent'}));
  assert.equal((await sql`SELECT count(*)::int n FROM receipt_recoveries WHERE batch=${f.batch}`)[0]!.n,0);
});

test('worker rechecks changed revision, model, subject and stopped disposition',async()=>{
  for(const change of ['revision','model','subject','stop']) {
    const f=await fixture();await authorize(f);
    if(change==='revision')await sql`UPDATE articles SET revision=2 WHERE id=${f.req.subject.split(':')[1]!.split('@')[0]!}`;
    if(change==='stop')await sql`UPDATE receipt_reviews SET disposition='stopped' WHERE receipt_id=${f.snapshot.id}`;
    await assert.rejects(withReconsideration(f.ref,()=>paidRequest({...f.req,...(change==='model'?{model:'different'}:{}),...(change==='subject'?{subject:f.req.subject+'changed'}:{})},ok)));
  }
});

test('report pilots precede article admission and require persisted report business results',async()=>{
  const a=await fixture(),d=await fixture('report_lead','report:daily:2026-10-26'),w=await fixture('report_weekly','report:weekly:2026-W43');
  const batch=tag();await createReceiptRecoveryBatch(batch,'pilot',undefined,{receipts:[a.snapshot,d.snapshot,w.snapshot],acceptDuplicateCharge:true});
  await advanceReceiptRecoveryBatch(batch,6);
  const rows=await sql`SELECT receipt_id,state,evidence FROM receipt_recoveries WHERE batch=${batch}`;
  assert.equal(rows.find(r=>r.receipt_id===a.snapshot.id)!.state,'planned');
  for(const f of [d,w]) {
    const r=rows.find(r=>r.receipt_id===f.snapshot.id)!;assert.equal(r.state,'queued');
    const [job]=await sql`SELECT data FROM pgboss.job WHERE id=${r.evidence.jobId}`;assert.deepEqual(job!.data.reconsideration,f.ref);
  }
  await settleReceiptRecoveryBatch(batch);
  assert.equal((await receiptRecoveryStatus(batch)).counts.recovered,undefined);
});

test('Gateway changes are rejected before a new call, while fresh UUID and key remain allowed',async()=>{
  const f=await fixture();await authorize(f);let calls=0;
  for(const change of [{baseUrl:'http://127.0.0.1:2'},{project:'different'},{mode:'company'},{routes:[{provider:'other'}]},{registryRevision:'other'},{retry:{maxAttempts:2}}]) {
    await assert.rejects(withReconsideration(f.ref,()=>paidRequest({...f.req,identity:{id:tag()},gatewayRequestId:randomUUID(),requestSummary:{gateway:{...f.req.requestSummary.gateway,...change}}},async()=>{calls++;return ok();})),/Gateway/);
  }
  assert.equal(calls,0);
  await withReconsideration(f.ref,()=>paidRequest({...f.req,identity:{id:tag()},gatewayRequestId:randomUUID(),requestSummary:{gateway:{...f.req.requestSummary.gateway,logicalRequestId:randomUUID()}}},async()=>{calls++;return ok();}));
  assert.equal(calls,1);
});

test('a score receipt without a vote identity cannot be authorized',async()=>{
  const f=await fixture('score_article');
  await assert.rejects(authorize(f),/不符合授权/);
  assert.equal((await sql`SELECT count(*)::int n FROM receipt_recoveries WHERE batch=${f.batch}`)[0]!.n,0);
});

for (const failedVote of [1,2]) test(`a frozen score vote ${failedVote} alone consumes its grant`, async () => {
  const root = 'edition:1';
  const f = await fixture('score_article', undefined, `${root}:score-${failedVote}`);
  const other = { ...f.req, attemptTag: `${root}:score-${3-failedVote}`, gatewayRequestId:randomUUID() };
  const target = { ...f.req, gatewayRequestId:randomUUID() };
  const original = await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${f.snapshot.id}`;
  let targetCalls = 0, peerCalls = 0;
  const sendTarget = () => withReconsideration(f.ref,()=>paidRequest(target,async()=>{targetCalls++;return ok();}));
  const sendPeer = () => withReconsideration(f.ref,()=>paidRequest(other,async()=>{peerCalls++;return ok();}));
  const unexpected = async () => { assert.fail('unapproved generation reached provider'); };
  const prior = failedVote===2 ? await paidRequest(other,ok) : null;
  await authorize(f);
  for (const stale of [{...target,identity:{id:tag()}}, {...target,attemptTag:'another:score-1'}, {...other,subject:'article:another@1'}]) {
    await assert.rejects(withReconsideration(f.ref,()=>paidRequest(stale,unexpected)),/Recovery identity|授权的输入/);
  }
  if (prior) {
    const reused = await sendPeer();
    assert.ok(reused.reused);
    assert.equal(reused.receiptId,prior.receiptId);
  } else {
    await assert.rejects(sendPeer(),/原评分票/);
  }
  assert.equal((await sendTarget()).receiptId,f.snapshot.id);
  if (!prior) {
    await sql`INSERT INTO budgets(service,per_minute,per_hour,per_day) VALUES(${f.req.service},0,0,0)`;
    try { await assert.rejects(sendPeer(),/Budget/); }
    finally { await sql`DELETE FROM budgets WHERE service=${f.req.service}`; }
    assert.equal((await sendPeer()).reused,false);
  }
  assert.ok((await sendTarget()).reused);
  assert.ok((await sendPeer()).reused);
  assert.equal(targetCalls,1);
  assert.equal(peerCalls,prior ? 0 : 1);
  assert.deepEqual(await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${f.snapshot.id} AND attempt=1`,original);
  const [v] = await sql`SELECT evidence FROM receipt_reviews WHERE receipt_id=${f.snapshot.id} AND attempt=1`;
  assert.deepEqual(v!.evidence.reconsideration.consumed,{receiptId:f.snapshot.id,attempt:2,requestId:target.gatewayRequestId,logicalKey:f.snapshot.logicalKey});
  const articleId=f.req.subject!.slice('article:'.length,-2);
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh) VALUES(${articleId},1,'model','pass','评分标题','评分结果')`;
  await sql`UPDATE articles SET processing_state='analyzed' WHERE id=${articleId}`;
  const {publishArticle}=await import('@aihot/backend/publication/publish');
  await publishArticle(articleId);
  await settleReceiptRecoveryBatch(f.batch);
  const {processArticle}=await import('@aihot/backend/jobs/content');
  assert.equal((await withReconsideration(f.ref,()=>processArticle(articleId))).state,'settled-recovery');
  const [final]=await sql`SELECT a.processing_state,p.analysis_id FROM articles a JOIN publications p ON p.article_id=a.id WHERE a.id=${articleId}`;
  assert.equal(final!.processing_state,'analyzed'); assert.ok(final!.analysis_id);
});

test('a peer invalidated while recovery waits for its receipt lock cannot start another attempt',async()=>{
  const f = await fixture('score_article',undefined,'score-2');
  const first = {...f.req,attemptTag:'score-1',gatewayRequestId:randomUUID()};
  const prior = await paidRequest(first,ok);
  await authorize(f);
  let calls = 0, checked: Promise<void> | undefined;
  await sql.begin(async tx=>{
    const [validator] = await tx`SELECT pg_backend_pid() AS pid FROM receipts WHERE id=${prior.receiptId} FOR UPDATE`;
    checked = assert.rejects(withReconsideration(f.ref,()=>paidRequest(first,async()=>{calls++;return ok();})),/score peer no longer reusable/);
    // Wait until paidRequest has read the received status and is waiting for this row lock.
    const until = Date.now()+5000;
    for (;;) {
      const [waiter] = await tx`SELECT 1 FROM pg_locks WHERE NOT granted AND ${validator!.pid} = ANY(pg_blocking_pids(pid)) LIMIT 1`;
      if (waiter) break;
      assert.ok(Date.now()<until,'peer reuse did not reach the final receipt lock');
      await new Promise(r=>setTimeout(r,10));
    }
    await tx`UPDATE receipt_attempts SET output_validation_error='invalid',status='failed' WHERE id=${prior.attemptId}`;
    await tx`UPDATE receipts SET status='failed' WHERE id=${prior.receiptId}`;
  });
  await checked;
  assert.equal(calls,0);
  assert.equal((await sql`SELECT attempts FROM receipts WHERE id=${prior.receiptId}`)[0]!.attempts,1);
});

test('a new refusal on the ordinary second vote stops remaining score recoveries',async()=>{
  for (const policy of [false,true]) {
    const f = await fixture('score_article',undefined,'score-1'), pending = await fixture('score_article',undefined,'score-1');
    await createReceiptRecoveryBatch(f.batch,'two original votes',undefined,{receipts:[f.snapshot,pending.snapshot],acceptDuplicateCharge:true});
    await advanceReceiptRecoveryBatch(f.batch,2);
    const first = {...f.req,gatewayRequestId:randomUUID()};
    const second = {...f.req,attemptTag:'score-2',gatewayRequestId:randomUUID()};
    await withReconsideration(f.ref,()=>paidRequest(first,ok));
    await assert.rejects(withReconsideration(f.ref,()=>paidRequest(second,async()=>{throw failure(second.gatewayRequestId,policy);})));
    assert.ok(await reconsiderationBatchStopped(sql,f.batch));
    const [v] = await sql`SELECT evidence FROM receipt_reviews WHERE receipt_id=${f.snapshot.id} AND attempt=1`;
    assert.equal(v!.evidence.reconsideration.consumed.requestId,first.gatewayRequestId);
    assert.equal(v!.evidence.reconsideration.ordinaryScoreVote.requestId,second.gatewayRequestId);
    let calls=0;
    await assert.rejects(withReconsideration(pending.ref,()=>paidRequest({...pending.req,gatewayRequestId:randomUUID()},async()=>{calls++;return ok();})),/batch stopped/);
    assert.equal(calls,0);
  }
});

test('a missing first vote or a non-reusable peer blocks the score grant before dispatch',async()=>{
  const noFirst = await fixture('score_article',undefined,'score-2');
  await assert.rejects(authorize(noFirst),/另一张评分票/);
  const f = await fixture('score_article',undefined,'score-1');
  await authorize(f);
  const other = {...f.req,attemptTag:'score-2',gatewayRequestId:randomUUID()};
  await assert.rejects(paidRequest(other,async()=>{throw new Error('unknown outcome');}));
  let calls=0;
  await assert.rejects(withReconsideration(f.ref,()=>paidRequest({...f.req,gatewayRequestId:randomUUID()},async()=>{calls++; return ok();})),/另一张评分票/);
  assert.equal(calls,0);
  const stale = await fixture('score_article',undefined,'score-1');
  await paidRequest({...stale.req,attemptTag:'score-2',identity:{id:tag()},gatewayRequestId:randomUUID()},ok);
  await assert.rejects(authorize(stale),/另一张评分票/);
});

test('empty report without a successful pilot call never releases the remaining cohort',async()=>{
  const d=await fixture('report_lead','report:daily:2098-01-01'),a=await fixture();
  await createReceiptRecoveryBatch(d.batch,'pilot',undefined,{receipts:[d.snapshot,a.snapshot],acceptDuplicateCharge:true});
  await advanceReceiptRecoveryBatch(d.batch,6);
  await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at) VALUES('daily','2098-01-01',now(),now(),'{}',now())
    ON CONFLICT(kind,key) DO UPDATE SET generated_at=now()`;
  const [r]=await sql`SELECT evidence FROM receipt_recoveries WHERE receipt_id=${d.snapshot.id}`;
  await sql`UPDATE pgboss.job SET state='completed' WHERE id=${r!.evidence.jobId}`;
  const result=await advanceReceiptRecoveryBatch(d.batch,6);
  assert.equal(result.results[0]?.result,'report_pilot_failed');
  assert.equal(result.counts.blocked,1);assert.equal(result.counts.planned,1);
});

test('successful pilot call and persisted report release the next target',async()=>{
  const d=await fixture('report_lead','report:daily:2098-01-02'),a=await fixture();
  await createReceiptRecoveryBatch(d.batch,'pilot',undefined,{receipts:[d.snapshot,a.snapshot],acceptDuplicateCharge:true});
  await advanceReceiptRecoveryBatch(d.batch,6);
  await withReconsideration(d.ref,()=>paidRequest({...d.req,gatewayRequestId:randomUUID()},ok));
  await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at) VALUES('daily','2098-01-02',now(),now(),'{"lead":"fixture"}',now())
    ON CONFLICT(kind,key) DO UPDATE SET generated_at=now()`;
  const result=await advanceReceiptRecoveryBatch(d.batch,6);
  assert.equal(result.counts.recovered,1);assert.equal(result.counts.queued,1);
});

test('terminal report and monitor jobs without business proof become blocked',async()=>{
  for(const state of ['failed','cancelled','completed']) for(const monitor of [false,true]) {
    const f=monitor?await fixture('monitor.recognize',`x:${tag()}`):await fixture('report_lead',`report:daily:2098-02-${state==='failed'?'01':state==='cancelled'?'02':'03'}`);
    await authorize(f);
    const [r]=await sql`SELECT evidence FROM receipt_recoveries WHERE receipt_id=${f.snapshot.id}`;
    await sql`UPDATE pgboss.job SET state=${state}::pgboss.job_state WHERE id=${r!.evidence.jobId}`;
    await settleReceiptRecoveryBatch(f.batch);
    assert.equal((await receiptRecoveryStatus(f.batch)).counts.blocked,1);
  }
});

test('business supersession retains consumed authorization and the batch rejection stop',async()=>{
  const [story]=await sql`INSERT INTO stories(public_id,title,digest,version) VALUES(${randomUUID()},'fixture','这是一份完整而有效的事件综述。',1) RETURNING id`;
  const f=await fixture('story_digest',`story:${story!.id}@1`);await authorize(f);
  const req={...f.req,identity:{id:tag()},gatewayRequestId:randomUUID()};
  await assert.rejects(withReconsideration(f.ref,()=>paidRequest(req,async()=>{throw failure(req.gatewayRequestId);}))); 
  const success=await paidRequest({...req,identity:{id:tag()},purpose:'fixture'},ok);
  await sql`UPDATE receipts SET status='completed' WHERE id=${success.receiptId}`;
  await sql`INSERT INTO story_digests(story_id,version,digest,receipt_id) VALUES(${story!.id},1,'这是一份完整而有效的事件综述。',${success.receiptId})`;
  await settleReceiptReviews();
  const [v]=await sql`SELECT disposition,evidence FROM receipt_reviews WHERE receipt_id=${f.snapshot.id} AND attempt=1`;
  assert.equal(v!.disposition,'superseded');assert.ok(v!.evidence.reconsideration.consumed);
  assert.equal(await reconsiderationBatchStopped(sql,f.batch),true);
});
