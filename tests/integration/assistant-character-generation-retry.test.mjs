import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('assistant role-card retry rebinds the same operation to a durable child job', { timeout: 30_000 }, async (t) => {
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'chuanshu-assistant-generation-retry-'));
  const runtime=await createRuntime({
    host:'127.0.0.1',port:0,dataDir,
    databasePath:path.join(dataDir,'chuanshu.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),
    secretKeyPath:path.join(dataDir,'secret.key'),publicOrigin:'',trustedProxy:false,secureCookies:false,
    maxJsonBytes:2*1024*1024,maxDocumentBytes:2*1024*1024,maxBundleBytes:2*1024*1024,maxUrlRedirects:1,urlTimeoutMs:1500,
  });
  runtime.server.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{runtime.server.once('listening',resolve);runtime.server.once('error',reject);});
  const base=`http://127.0.0.1:${runtime.server.address().port}`;
  let retryExecutions=0;
  runtime.queue.handlers.generation=async(job)=>{retryExecutions+=1;return {candidate_ids:[],applications:[],retry_of:job.request.retry_of||null};};
  t.after(async()=>{
    runtime.server.closeAllConnections();
    await new Promise((resolve)=>runtime.server.close(()=>resolve())).catch(()=>{});
    await runtime.db.checkpoint().catch(()=>{});
    await runtime.db.close().catch(()=>{});
    await rm(dataDir,{recursive:true,force:true});
  });

  async function call(route,{method='GET',body}={}){
    const response=await fetch(`${base}${route}`,{method,headers:{origin:base,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
    return {response,payload:response.status===204?null:await response.json().catch(()=>null)};
  }
  async function waitForJob(jobId,status){
    for(let attempt=0;attempt<200;attempt+=1){
      const job=await runtime.jobs.get(runtime.ownerId,jobId);
      if(job.status===status)return job;
      await new Promise((resolve)=>setTimeout(resolve,10));
    }
    throw new Error(`job ${jobId} did not reach ${status}`);
  }

  const workspace=await runtime.library.createWorkspace(runtime.ownerId,{name:'助手角色卡重试隔离夹具'});
  const imported=await runtime.documents.importText(runtime.ownerId,workspace.id,{title:'角色卡重试原文',source:'synthetic-fixture',text:'第一章\n阿青是来自旧城的旅人。'});
  const story=await runtime.stories.create(runtime.ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[]});
  const turnId='assistant-character-retry-turn';
  const action=(summary)=>({type:'generate_character_cards',summary,intent:'add',target_names:['阿青'],selected_chapter_indices:[0]});
  const actions=[action('重试失败的角色卡生成'),action('确认未知任务的角色卡生成重试')];
  const persisted=await runtime.queries.assistantOperations.persistResponse({
    ownerId:runtime.ownerId,sessionId:story.id,messageId:turnId,assistantTurnId:turnId,round:0,
    response:{content:'我会为角色卡生成任务提供显式续办入口。',tool_calls:actions.map((item,index)=>({id:`generation-call-${index}`,type:'function',function:{name:'generate_character_cards',arguments:JSON.stringify(item)}})),model:'synthetic-assistant',finish_reason:'tool_calls'},
    usage:{},contextRevisionId:story.current_revision_id,baseEpoch:0,jobId:null,
  });
  const replyId='assistant-character-retry-response';
  const predictedReplyRevision=story.revision+1;
  await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:story.revision,messages:[
    {id:turnId,request_id:turnId,role:'user',type:'assistant_prompt',content:'生成阿青角色卡',timestamp:new Date().toISOString(),metadata:{request_id:turnId}},
    {id:replyId,role:'assistant',type:'assistant_response',content:'我会为角色卡生成任务提供显式续办入口。',timestamp:new Date().toISOString(),metadata:{
      mode:'archive_assistant',unified_story:true,story_id:story.id,story_revision:story.revision,apply_revision:predictedReplyRevision,
      assistant_turn_id:turnId,response_id:persisted.response_id,actions_stale:false,actions,applied_actions:[],
    }},
  ]});

  const sourceJobs=[];
  for(const [index,operation] of persisted.operations.entries()){
    const actionId=`assistant:${story.id}:${replyId}:${index}`;
    const job=await runtime.jobs.enqueue(runtime.ownerId,'generation',`assistant:${story.id}`,actionId,{
      session_id:story.id,story_id:story.id,request_id:actionId,mode:'targeted',selected_chapter_indices:[0],target_names:['阿青'],
    });
    const status=index===0?'failed':'interrupted_unknown';
    const error=status==='failed'?{code:'synthetic_generation_failure',message:'合成失败'}:{code:'provider_result_unknown',message:'上游结果未知'};
    await runtime.db.batch([
      {sql:'UPDATE jobs SET status=?,error_json=?,updated_at=? WHERE id=? AND owner_id=?',params:[status,JSON.stringify(error),new Date().toISOString(),job.id,runtime.ownerId]},
      {sql:'UPDATE assistant_operations SET job_id=?,status=?,receipt_json=?,error_json=?,updated_at=? WHERE operation_id=? AND owner_id=?',params:[job.id,status==='interrupted_unknown'?'unknown':status,JSON.stringify({job_id:job.id,status}),JSON.stringify(error),new Date().toISOString(),operation.operation_id,runtime.ownerId]},
    ]);
    sourceJobs.push({job,operation});
  }

  const firstParent=sourceJobs[0].job;
  const firstRetry=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(replyId)}/actions/0/retry`,{method:'POST',body:{}});
  assert.equal(firstRetry.response.status,202,JSON.stringify(firstRetry.payload));
  assert.ok(firstRetry.payload.job_id);
  assert.notEqual(firstRetry.payload.job_id,firstParent.id);
  assert.equal(firstRetry.payload.retry_of,firstParent.id);
  const completedFirstRetry=await waitForJob(firstRetry.payload.job_id,'ready');
  assert.equal(completedFirstRetry.request.retry_of,firstParent.id);
  assert.equal(completedFirstRetry.request.explicit_retry,true);
  const firstReadback=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(replyId)}/operations`);
  const firstOperation=firstReadback.payload.operations.find((item)=>item.operation_id===sourceJobs[0].operation.operation_id);
  assert.equal(firstOperation.job.id,firstRetry.payload.job_id,'the existing assistant operation now reads the retried job');
  assert.equal(firstOperation.job.status,'ready');
  assert.equal(firstOperation.status,'completed');
  assert.deepEqual(firstOperation.receipt,{job_id:firstRetry.payload.job_id,status:'completed',result:completedFirstRetry.result});
  const duplicateFirstRetry=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(replyId)}/actions/0/retry`,{method:'POST',body:{}});
  assert.equal(duplicateFirstRetry.response.status,409,'a repeated click cannot create a second child job after the operation has moved');
  assert.equal(duplicateFirstRetry.payload.error.code,'character_generation_operation_not_retryable');

  const secondParent=sourceJobs[1].job;
  for(const invalidBody of [null,[],{acknowledge_duplicate_charge:'false'},{unexpected:true}]){
    const invalidAcknowledgement=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(replyId)}/actions/1/retry`,{method:'POST',body:invalidBody});
    assert.equal(invalidAcknowledgement.response.status,400);
    assert.equal(invalidAcknowledgement.payload.error.code,'invalid_assistant_retry_request');
  }
  assert.equal(retryExecutions,1,'invalid request shapes cannot acknowledge duplicate-charge risk or queue another provider attempt');
  const unacknowledged=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(replyId)}/actions/1/retry`,{method:'POST',body:{}});
  assert.equal(unacknowledged.response.status,409);
  assert.equal(unacknowledged.payload.error.code,'duplicate_charge_ack_required');
  const acknowledged=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(replyId)}/actions/1/retry`,{method:'POST',body:{acknowledge_duplicate_charge:true}});
  assert.equal(acknowledged.response.status,202,JSON.stringify(acknowledged.payload));
  assert.equal(acknowledged.payload.retry_of,secondParent.id);
  const completedUnknownRetry=await waitForJob(acknowledged.payload.job_id,'ready');
  assert.equal(completedUnknownRetry.request.retry_of,secondParent.id);
  const secondReadback=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(replyId)}/operations`);
  const secondOperation=secondReadback.payload.operations.find((item)=>item.operation_id===sourceJobs[1].operation.operation_id);
  assert.equal(secondOperation.job.id,acknowledged.payload.job_id);
  assert.equal(secondOperation.status,'completed');
  assert.equal(retryExecutions,2,'both retried jobs execute through the real queue');
});
