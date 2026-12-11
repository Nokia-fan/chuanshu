import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('assistant retry keeps tool operations bound to the original prompt and retry response scope', { timeout: 30_000 }, async(t)=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'chuanshu-assistant-retry-operation-scope-'));
  const providerRequests=[];
  const fixtureServer=createServer(async(request,response)=>{
    let body='';for await(const chunk of request)body+=chunk;
    providerRequests.push(JSON.parse(body));
    if(providerRequests.length===1){
      response.writeHead(400,{'content-type':'application/json'});
      response.end(JSON.stringify({error:{message:'synthetic initial rejection'}}));
      return;
    }
    const result=providerRequests.length===2?{
      model:'synthetic-assistant-retry-scope',
      choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[
        {id:'retry-generation-proposal',type:'function',function:{name:'generate_character_cards',arguments:JSON.stringify({summary:'依据第一章原文生成阿青角色卡',intent:'add',target_names:['阿青'],selected_chapter_indices:[0]})}}
      ]}}],usage:{prompt_tokens:8,completion_tokens:4,total_tokens:12}
    }:{
      model:'synthetic-assistant-retry-scope',
      choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({reply:'我已按固定原文范围准备角色卡建议，请先预览来源。',actions:[]})}}],
      usage:{prompt_tokens:11,completion_tokens:9,total_tokens:20}
    };
    response.writeHead(200,{'content-type':'application/json'});
    response.end(JSON.stringify(result));
  });
  fixtureServer.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{fixtureServer.once('listening',resolve);fixtureServer.once('error',reject);});
  const runtime=await createRuntime({
    host:'127.0.0.1',port:0,dataDir,
    databasePath:path.join(dataDir,'chuanshu.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),
    secretKeyPath:path.join(dataDir,'secret.key'),publicOrigin:'',trustedProxy:false,secureCookies:false,
    maxJsonBytes:2*1024*1024,maxDocumentBytes:2*1024*1024,maxBundleBytes:2*1024*1024,maxUrlRedirects:1,urlTimeoutMs:1500,
  });
  runtime.server.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{runtime.server.once('listening',resolve);runtime.server.once('error',reject);});
  const base=`http://127.0.0.1:${runtime.server.address().port}`;
  let generationExecutions=0;
  runtime.queue.handlers.generation=async(job)=>{generationExecutions+=1;return {candidate_ids:[],applications:[],request_id:job.request.request_id};};
  t.after(async()=>{
    runtime.server.closeAllConnections();
    await new Promise((resolve)=>runtime.server.close(()=>resolve())).catch(()=>{});
    await runtime.db.checkpoint().catch(()=>{});await runtime.db.close().catch(()=>{});
    fixtureServer.closeAllConnections();await new Promise((resolve)=>fixtureServer.close(()=>resolve())).catch(()=>{});
    await rm(dataDir,{recursive:true,force:true});
  });

  async function call(route,{method='GET',body}={}){
    const response=await fetch(`${base}${route}`,{method,headers:{origin:base,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
    return {response,payload:response.status===204?null:await response.json().catch(()=>null)};
  }
  async function waitForJob(jobId){
    for(let attempt=0;attempt<200;attempt+=1){
      const job=await runtime.jobs.get(runtime.ownerId,jobId);
      if(['ready','failed','cancelled','interrupted_unknown'].includes(job.status))return job;
      await new Promise((resolve)=>setTimeout(resolve,20));
    }
    throw new Error(`job ${jobId} did not finish`);
  }

  const workspace=await runtime.library.createWorkspace(runtime.ownerId,{name:'助手重试操作范围隔离夹具'});
  const imported=await runtime.documents.importText(runtime.ownerId,workspace.id,{title:'助手重试角色卡原文',source:'synthetic-fixture',text:'第一章\n阿青住在旧城，经营一间小书店。'});
  const story=await runtime.stories.create(runtime.ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[]});
  const connection=await runtime.connections.save(runtime.ownerId,{
    name:'synthetic-assistant-retry-operation-scope',provider:'openai-compatible',base_url:`http://127.0.0.1:${fixtureServer.address().port}/v1`,chat_model:'synthetic-assistant-retry-scope',api_key:'local-test-key'
  });
  await runtime.connections.setActive(runtime.ownerId,connection.id);

  const turnId='assistant-retry-operation-turn';
  const requestBody={content:'请按第一章原文范围提出阿青角色卡生成建议。',base_revision:story.revision,request_id:turnId,max_tool_rounds:2};
  const original=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:requestBody});
  assert.equal(original.response.status,202,JSON.stringify(original.payload));
  const failedOriginal=await waitForJob(original.payload.job_id);
  assert.equal(failedOriginal.status,'failed',JSON.stringify(failedOriginal.error));

  const nonce='retry-scope-nonce';
  const retry=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:{
    ...requestBody,retry:true,retry_nonce:nonce,retry_job_id:original.payload.job_id,
  }});
  assert.equal(retry.response.status,202,JSON.stringify(retry.payload));
  const completedRetry=await waitForJob(retry.payload.job_id);
  assert.equal(completedRetry.status,'ready',JSON.stringify(completedRetry.error));
  assert.equal(providerRequests.length,3,'one failed original call and two synthetic retry rounds use only the local fixture');

  const reply=completedRetry.result.story.state.world.messages.find((message)=>message.type==='assistant_response'&&message.metadata?.assistant_turn_id===turnId);
  assert.ok(reply);
  const retryScope=`${turnId}:retry:${nonce}`;
  assert.deepEqual(reply.metadata.response_scopes,[turnId,retryScope]);
  const operationRow=await runtime.db.get('SELECT * FROM assistant_operations WHERE job_id=? AND owner_id=?',[retry.payload.job_id,runtime.ownerId]);
  assert.ok(operationRow);
  assert.equal(operationRow.message_id,turnId,'the tool operation remains tied to the original user message');
  assert.equal(operationRow.assistant_turn_id,retryScope,'the operation retains its actual retry response scope');
  assert.ok(reply.metadata.action_operation_refs.some((ref)=>ref.operation_id===operationRow.operation_id&&ref.response_id===operationRow.response_id));

  const operationReadback=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/operations`);
  assert.equal(operationReadback.response.status,200,JSON.stringify(operationReadback.payload));
  const proposal=operationReadback.payload.operations.find((item)=>item.operation_id===operationRow.operation_id);
  assert.ok(proposal,'retry-scope tool receipt is visible on the assistant reply');
  assert.equal(proposal.status,'completed');
  assert.equal(proposal.receipt.stage,'generation_proposal');
  assert.equal(proposal.receipt.confirmation_required,true);

  const preview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(preview.response.status,200,JSON.stringify(preview.payload));
  assert.ok(preview.payload.preview_id);
  assert.equal(preview.payload.within_budget,true);
  const refreshedReadback=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/operations`);
  assert.equal(refreshedReadback.payload.operations.find((item)=>item.operation_id===operationRow.operation_id).receipt.stage,'source_preview');

  const confirmation=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`,{method:'POST',body:{preview_id:preview.payload.preview_id,base_revision:preview.payload.base_revision}});
  assert.equal(confirmation.response.status,202,JSON.stringify(confirmation.payload));
  runtime.queue.wake();
  const generationJob=await waitForJob(confirmation.payload.job_id);
  assert.equal(generationJob.status,'ready',JSON.stringify(generationJob.error));
  assert.equal(generationExecutions,1,'generation starts only after explicit confirmation and uses a synthetic queue handler');
  assert.equal(providerRequests.length,3,'confirmation does not send another provider request');

  const forgedTurnId='forged-assistant-retry-turn';
  const currentStory=await runtime.stories.get(runtime.ownerId,story.id);
  const forgedReplyId='forged-assistant-retry-reply';
  const forgedMetadata={...reply.metadata,assistant_turn_id:forgedTurnId,response_scopes:reply.metadata.response_scopes,apply_revision:currentStory.revision+1};
  const forgedStory=await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:currentStory.revision,messages:[
    {id:forgedTurnId,request_id:forgedTurnId,thread_id:'main',role:'user',type:'assistant_prompt',content:'伪造关联测试',timestamp:new Date().toISOString()},
    {id:forgedReplyId,thread_id:'main',role:'assistant',type:'assistant_response',content:'伪造回执',timestamp:new Date().toISOString(),metadata:forgedMetadata},
  ]});
  assert.ok(forgedStory.state.world.messages.some((message)=>message.id===forgedReplyId));
  await assert.rejects(runtime.queries.previewStoryAssistantAction(runtime.ownerId,story.id,forgedReplyId,0,{}),{code:'assistant_operation_reference_invalid'});
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM assistant_operations WHERE owner_id=? AND session_id=? AND message_id=?',[runtime.ownerId,story.id,forgedReplyId])).count,0,'a copied response scope cannot bind a real operation to another prompt');
});
