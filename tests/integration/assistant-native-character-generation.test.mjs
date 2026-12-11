import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('native assistant character generation previews first and atomically rebinds its operation on confirmation', { timeout: 30_000 }, async (t) => {
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'chuanshu-native-character-generation-'));
  const providerRequests=[];
  const fixtureServer=createServer(async(request,response)=>{
    let body='';for await(const chunk of request)body+=chunk;
    const payload=JSON.parse(body);
    providerRequests.push(payload);
    const result=providerRequests.length===1?{
      model:'synthetic-native-generation',
      choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[
        {id:'native-state-read',type:'function',function:{name:'inspect_story_state',arguments:JSON.stringify({section:'overview'})}},
        {id:'native-generation-proposal',type:'function',function:{name:'generate_character_cards',arguments:JSON.stringify({summary:'依据第一章原文生成阿青角色卡',intent:'add',target_names:['阿青'],selected_chapter_indices:[0]})}}
      ]}}],usage:{prompt_tokens:9,completion_tokens:5,total_tokens:14}
    }:{
      model:'synthetic-native-generation',
      choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({reply:'已按固定原文范围准备角色卡建议，请预览并确认。',actions:[]})}}],
      usage:{prompt_tokens:13,completion_tokens:12,total_tokens:25}
    };
    response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(result));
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
    for(let attempt=0;attempt<160;attempt+=1){
      const job=await runtime.jobs.get(runtime.ownerId,jobId);
      if(['ready','failed','cancelled'].includes(job.status))return job;
      await new Promise((resolve)=>setTimeout(resolve,20));
    }
    throw new Error(`job ${jobId} did not finish`);
  }

  const workspace=await runtime.library.createWorkspace(runtime.ownerId,{name:'原生角色生成隔离工作区'});
  const imported=await runtime.documents.importText(runtime.ownerId,workspace.id,{title:'原生角色生成原文',source:'synthetic-fixture',text:'第一章\n阿青住在旧城，经营一间小书店。'});
  const story=await runtime.stories.create(runtime.ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[]});
  const connection=await runtime.connections.save(runtime.ownerId,{
    name:'native-character-generation-local-provider',provider:'openai-compatible',base_url:`http://127.0.0.1:${fixtureServer.address().port}/v1`,chat_model:'synthetic-native-generation',api_key:'local-test-key'
  });
  await runtime.connections.setActive(runtime.ownerId,connection.id);

  const queued=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:{content:'请依据第一章原文生成阿青的角色卡。',base_revision:story.revision,request_id:'native-character-generation-turn'}});
  assert.equal(queued.response.status,202,JSON.stringify(queued.payload));
  runtime.queue.wake();
  const assistantJob=await waitForJob(queued.payload.job_id);
  assert.equal(assistantJob.status,'ready',JSON.stringify(assistantJob.error));
  assert.equal(providerRequests.length,2,'native generation call and assistant final reply are handled by the local fixture');
  assert.ok(providerRequests[0].tools.some((tool)=>tool.function?.name==='generate_character_cards'));
  assert.equal(generationExecutions,0,'the native tool call only creates a source-scope proposal');
  assert.equal((await runtime.db.get("SELECT COUNT(*) AS count FROM jobs WHERE kind='generation'",[])).count,0,'preview does not enqueue a generation job');

  const reply=assistantJob.result.story.state.world.messages.find((message)=>message.type==='assistant_response'&&message.metadata?.assistant_turn_id==='native-character-generation-turn');
  assert.ok(reply);
  assert.equal(reply.metadata.protocol_version,'story_assistant_tools_v5');
  assert.equal(reply.metadata.actions.length,1);
  assert.deepEqual(reply.metadata.actions[0],{
    type:'generate_character_cards',summary:'依据第一章原文生成阿青角色卡',intent:'add',target_names:['阿青'],selected_chapter_indices:[0],candidate_limit:1,input_budget:12000,
  });
  assert.ok(reply.metadata.tools_used.some((tool)=>tool.name==='generate_character_cards'&&tool.ok));
  let operations=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/operations`);
  assert.equal(operations.payload.operations.length,2);
  const generationOperation=operations.payload.operations.find((operation)=>operation.tool_name==='generate_character_cards');
  const operationId=generationOperation.operation_id;
  assert.equal(generationOperation.action_ordinal,1,'the generation call can follow another native tool in the provider response');
  assert.equal(generationOperation.status,'completed');
  assert.equal(generationOperation.receipt.stage,'generation_proposal');
  assert.equal(generationOperation.receipt.confirmation_required,true);
  assert.equal(generationOperation.job,undefined,'the parent assistant request is not exposed as a character-generation child job');
  assert.equal(generationOperation.receipt.preview.document_revision,imported.document.source_revision);

  const skippedPreview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`,{method:'POST',body:{}});
  assert.equal(skippedPreview.response.status,409,'the service rejects confirmation before the source preview endpoint is used');
  assert.equal(skippedPreview.payload.error.code,'character_generation_preview_required');
  assert.equal((await runtime.db.get("SELECT COUNT(*) AS count FROM jobs WHERE kind='generation'",[])).count,0);

  const sourcePreview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(sourcePreview.response.status,200,JSON.stringify(sourcePreview.payload));
  assert.equal(sourcePreview.payload.within_budget,true);
  assert.equal(sourcePreview.payload.base_revision,reply.metadata.apply_revision);
  assert.ok(sourcePreview.payload.preview_id);
  assert.ok(sourcePreview.payload.ranges.some((range)=>range.text.includes('阿青住在旧城')),'the preview shows the exact selected source passage and offsets');
  const generationToolResult=providerRequests[1].messages.find((message)=>message.role==='tool'&&message.name==='generate_character_cards');
  assert.ok(generationToolResult);
  assert.equal(generationToolResult.content.includes('阿青住在旧城'),false,'source text is returned to the UI and is not copied into the assistant tool response');
  assert.equal(generationExecutions,0,'opening the source preview also makes no generation-provider request');
  assert.equal(providerRequests.length,2);
  const recoveredPreview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(recoveredPreview.payload.preview_id,sourcePreview.payload.preview_id,'a still-valid source preview survives a UI reload');

  await runtime.prompts.save(runtime.ownerId,{base_revision:0,templates:{character_generation:'后更新的全局角色生成模板{{candidateLimit}}'}});

  const confirmation=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`,{method:'POST',body:{preview_id:sourcePreview.payload.preview_id,base_revision:sourcePreview.payload.base_revision}});
  assert.equal(confirmation.response.status,202,JSON.stringify(confirmation.payload));
  assert.equal(confirmation.payload.operation_id,operationId);
  assert.equal(confirmation.payload.already_queued,false);
  const generationJob=await waitForJob(confirmation.payload.job_id);
  assert.equal(generationJob.kind,'generation');
  assert.equal(generationJob.status,'ready');
  assert.equal(generationJob.request.prompt_snapshot?.revision,0,'child generation inherits parent frozen snapshot revision');
  assert.notEqual(generationJob.request.prompt_snapshot?.templates?.character_generation?.value,'后更新的全局角色生成模板{{candidateLimit}}','child generation job does not leak templates changed after assistant queue');
  assert.equal(generationExecutions,1,'only explicit confirmation starts the queued generation work');
  assert.equal(providerRequests.length,2,'the synthetic child handler proves no generation model request was sent');

  const duplicate=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`,{method:'POST',body:{preview_id:sourcePreview.payload.preview_id,base_revision:sourcePreview.payload.base_revision}});
  assert.equal(duplicate.response.status,202,JSON.stringify(duplicate.payload));
  assert.equal(duplicate.payload.job_id,generationJob.id);
  assert.equal(duplicate.payload.operation_id,operationId);
  assert.equal(duplicate.payload.already_queued,true);
  assert.equal(generationExecutions,1,'repeated confirmation reuses the same child job');
  operations=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/operations`);
  assert.equal(operations.payload.operations.find((operation)=>operation.tool_name==='generate_character_cards').operation_id,operationId);
  assert.equal(operations.payload.operations.find((operation)=>operation.operation_id===operationId).job.id,generationJob.id,'the native proposal row is atomically linked to its child job');
  assert.equal(operations.payload.operations.find((operation)=>operation.operation_id===operationId).job.status,'ready');
  assert.equal(operations.payload.operations.find((operation)=>operation.operation_id===operationId).status,'completed');
});
