import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb, sql } from '@aihot/backend/db';
import { replayExhaustedPrefilter } from '@aihot/backend/admin/receipt-recovery';
import { loadAnalyzeInput, prefilterRequest } from '@aihot/backend/editorial/analyze';
import { modelFor } from '@aihot/backend/editorial/models';
import type { PgBoss } from 'pg-boss';
import { config } from '@aihot/backend/config';
import { processArticle, registerContentJobs } from '@aihot/backend/jobs/content';
import { settleReceiptRecoveryBatch } from '@aihot/backend/admin/receipt-batch-recovery';
import { ensureQueue, QUEUES, stopBoss } from '@aihot/backend/jobs/queue';
import { prepareGatewayRequest } from '@aihot/backend/providers/gateway';
import { GatewayResponseError } from '@aihot/backend/providers/gateway-error';
import { describeChatRequest } from '@aihot/backend/providers/llm';
import { logicalKeyFor, paidRequest } from '@aihot/backend/providers/receipts';
import { withReconsideration } from '@aihot/backend/providers/reconsideration';

const auth={note:'测试用一次授权',acceptDuplicateCharge:true};
before(async()=>{
  process.env.LLM_GATEWAY_URL='http://127.0.0.1:1'; process.env.LLM_GATEWAY_PROJECT='fixture';
  process.env.LLM_GATEWAY_REQUEST_RECOVERY_ENABLED='true'; await ensureQueue(QUEUES.analyze);
});
after(async()=>{await stopBoss(); await closeDb()});
async function fixture() {
  const source=tag(), articleId=tag();
  await sql`INSERT INTO sources(id,name,kind,enabled) VALUES (${source},'fixture','mp_account',false)`;
  await sql`INSERT INTO articles(id,source_id,identity_key,url,title,body_text,body_status,processing_state,discovered_at,timeline_at)
    VALUES (${articleId},${source},${articleId},${'https://example.test/'+articleId},'fixture',${'体育赛事的详细赛程。'.repeat(30)},'ok','failed',now(),now())`;
  const article=(await loadAnalyzeInput(articleId))!;
  const req=describeChatRequest({...prefilterRequest(article),model:await modelFor('prefilter')});
  const gateway=prepareGatewayRequest(req.model!,120000)!;
  const error=(uuid:string)=>new GatewayResponseError(503,uuid,
    {version:1,httpStatus:null,category:'transport_error',providerCode:null,retryable:true},
    undefined,{version:1,logical_request_id:uuid,action:'retry_same_request',retry_after_s:1});
  const request=(uuid:string)=>({...req,gatewayRecovery:true,gatewayRequestId:uuid,outputMaxAttempts:3,
    requestSummary:{...req.requestSummary,gateway:{...gateway.summary,logicalRequestId:uuid}}});
  for(let i=0;i<3;i++){
    await assert.rejects(paidRequest(request(gateway.requestId),async()=>{throw error(gateway.requestId)}));
    await sql`UPDATE receipts SET retry_after=NULL WHERE logical_key=${logicalKeyFor(req)}`;
  }
  const [r]=await sql`SELECT * FROM receipts WHERE logical_key=${logicalKeyFor(req)}`;
  return {f:{id:Number(r!.id),attempt:1,requestId:gateway.requestId,articleId,revision:1,logicalKey:logicalKeyFor(req)},request,error};
}
test('a frozen transport replay is idempotent and only its queued job can spend one generation',async()=>{
  const {f,request,error}=await fixture(), ref={receiptId:f.id,attempt:1};
  const original=await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${f.id} AND attempt=1`;
  assert.equal(original[0]!.recovery_sends,3);
  assert.equal((await replayExhaustedPrefilter(f)).result,'eligible');
  await assert.rejects(replayExhaustedPrefilter({...f,requestId:randomUUID()},auth));
  await assert.rejects(replayExhaustedPrefilter(f,{...auth,acceptDuplicateCharge:false}));
  const admitted=await Promise.all([replayExhaustedPrefilter(f,auth),replayExhaustedPrefilter(f,auth)]);
  assert.deepEqual(admitted.map(x=>x.result).sort(),['already_authorized','authorized']);
  let calls=0; const fail=async(uuid?:string)=>{calls++; throw error(uuid!)};
  await assert.rejects(paidRequest(request(randomUUID()),fail));
  await assert.rejects(withReconsideration(ref,()=>paidRequest({...request(randomUUID()),identity:{changed:true}},fail)));
  assert.equal(calls,0);
  await Promise.allSettled([1,2].map(()=>withReconsideration(ref,()=>paidRequest(request(randomUUID()),fail))));
  assert.equal(calls,1);
  await assert.rejects(paidRequest(request(randomUUID()),fail));
  await assert.rejects(withReconsideration(ref,()=>paidRequest(request(randomUUID()),fail)));
  assert.equal(calls,1);
  assert.deepEqual(await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${f.id} AND attempt=1`,original);
  const [r]=await sql`SELECT attempts,status,retry_after,recovery_exhausted FROM receipts WHERE id=${f.id}`;
  assert.deepEqual({...r},{attempts:2,status:'unknown',retry_after:null,recovery_exhausted:true});
  assert.equal((await replayExhaustedPrefilter(f,auth)).result,'already_authorized');
});
test('successful replay is reusable and peer policy stops block authorization',async()=>{
  const {f,request}=await fixture();
  const admitted=await replayExhaustedPrefilter(f,auth);
  let calls=0; const ok=async()=>{calls++; return {response:{ok:true}}};
  const ref={receiptId:f.id,attempt:1};
  const result=await withReconsideration(ref,()=>paidRequest(request(randomUUID()),ok));
  assert.equal(result.reused,false);
  assert.equal((await withReconsideration(ref,()=>paidRequest(request(randomUUID()),ok))).reused,true);
  assert.equal(calls,1);
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh)
    VALUES (${f.articleId},1,'model','pass','测试标题','测试正文')`;
  await sql`UPDATE articles SET processing_state='analyzed' WHERE id=${f.articleId}`;
  const { publishArticle }=await import('@aihot/backend/publication/publish');
  await publishArticle(f.articleId);
  await settleReceiptRecoveryBatch(admitted.batch);
  const [published]=await sql`SELECT analysis_id FROM publications WHERE article_id=${f.articleId}`;
  assert.ok(published!.analysis_id);
  assert.equal((await withReconsideration(ref,()=>processArticle(f.articleId))).state,'settled-recovery');
  const [final]=await sql`SELECT a.processing_state,p.analysis_id,r.attempts FROM articles a JOIN publications p ON p.article_id=a.id,
    receipts r WHERE a.id=${f.articleId} AND r.id=${f.id}`;
  assert.deepEqual({...final},{processing_state:'analyzed',analysis_id:published!.analysis_id,attempts:2});
  const other=await fixture();
  const sibling={...other.request(randomUUID()),purpose:'structure_article',identity:{articleId:other.f.articleId,other:'stage'}};
  await assert.rejects(paidRequest(sibling,async()=>{throw new GatewayResponseError(400,sibling.gatewayRequestId,
    {version:1,httpStatus:400,category:'content_policy_rejected',providerCode:'1301',retryable:false})}));
  await assert.rejects(replayExhaustedPrefilter(other.f,auth),/同篇存在/);
});

test('only an editorial analyze job carries the grant; changing source policy does not spend it',async()=>{
  const {f}=await fixture();
  const switchMode=(mode:string)=>sql`UPDATE sources SET participation_mode=${mode}
    WHERE id=(SELECT source_id FROM articles WHERE id=${f.articleId})`;
  await switchMode('isolated');
  await assert.rejects(replayExhaustedPrefilter(f),/编辑预筛队列/);
  await assert.rejects(replayExhaustedPrefilter(f,auth),/编辑预筛队列/);
  await switchMode('editorial');
  const admitted=await replayExhaustedPrefilter(f,auth);
  if (!('jobId' in admitted) || !admitted.jobId) throw new Error('预筛未入队');
  const [job]=await sql`SELECT name,data FROM pgboss.job WHERE id=${admitted.jobId}`;
  assert.equal(job!.name,QUEUES.analyze);
  assert.deepEqual(job!.data.reconsideration,{receiptId:f.id,attempt:1});
  await switchMode('hot_signal');
  assert.equal((await withReconsideration(job!.data.reconsideration,()=>processArticle(f.articleId))).state,'skipped');
  const groups=await sql`SELECT 1 FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId'=${f.articleId}`;
  assert.equal(groups.length,0);
  await sql`UPDATE pgboss.job SET state='completed' WHERE id=${admitted.jobId}`;
  await settleReceiptRecoveryBatch(admitted.batch);
  const [state]=await sql`SELECT x.state,r.attempts FROM receipt_recoveries x JOIN receipts r ON r.id=x.receipt_id WHERE x.receipt_id=${f.id}`;
  assert.deepEqual({...state},{state:'blocked',attempts:1});
});

test('a publish failure after committed analysis keeps the job retryable and its generation reusable',async()=>{
  const {f,request}=await fixture(), ref={receiptId:f.id,attempt:1};
  const admission=await replayExhaustedPrefilter(f,auth);
  const picked=await withReconsideration(ref,()=>paidRequest(request(randomUUID()),async()=>({
    response:{choices:[{finish_reason:'stop',message:{content:JSON.stringify({label:'BLOCK',reason:'体育赛程'})}}]},
  })));
  assert.equal(picked.reused,false);
  type Batch=Array<{data:{articleId:string;reconsideration:typeof ref}}>;
  type Handler=(jobs:Batch)=>Promise<unknown>;
  let handle:Handler|undefined;
  await registerContentJobs({work:async(name:string,_opts:unknown,handler:Handler)=>{
    if(name===QUEUES.analyze)handle=handler;
  }} as unknown as PgBoss);
  assert.ok(handle);
  // This trigger exists only in the isolated test database, for this article's projection.
  await sql.unsafe(`CREATE FUNCTION fail_frozen_prefilter_publish() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected publication failure'; END; $$`);
  const enabled=config.modelCallsEnabled;
  try {
    config.modelCallsEnabled=true; // real processing reads the prepared answer, Gateway points at the local fixture only
    await sql.unsafe(`CREATE TRIGGER fail_frozen_prefilter_publish BEFORE INSERT OR UPDATE ON publications
      FOR EACH ROW WHEN (NEW.article_id='${f.articleId}') EXECUTE FUNCTION fail_frozen_prefilter_publish()`);
    const job=[{data:{articleId:f.articleId,reconsideration:ref}}];
    await assert.rejects(handle(job),/injected publication failure/);
    const [state]=await sql`SELECT a.processing_state,x.state FROM articles a,receipt_recoveries x
      WHERE a.id=${f.articleId} AND x.receipt_id=${f.id}`;
    assert.deepEqual({...state},{processing_state:'blocked',state:'queued'});
    await sql.unsafe('DROP TRIGGER fail_frozen_prefilter_publish ON publications');
    await handle(job);
    await settleReceiptRecoveryBatch(admission.batch);
    const [after]=await sql`SELECT x.state,r.attempts,p.analysis_id FROM receipt_recoveries x JOIN receipts r ON r.id=x.receipt_id,
      publications p WHERE x.receipt_id=${f.id} AND p.article_id=${f.articleId}`;
    assert.equal(after!.state,'recovered'); assert.equal(after!.attempts,2); assert.ok(after!.analysis_id);
  } finally {
    config.modelCallsEnabled=enabled;
    await sql.unsafe('DROP FUNCTION fail_frozen_prefilter_publish() CASCADE');
  }
});
