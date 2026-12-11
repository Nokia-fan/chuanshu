import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('same-database restart resumes a saved story-assistant response and operation without provider replay', { timeout: 30_000 }, async (t) => {
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'chuanshu-story-assistant-recovery-'));
  let fixtureRequests=0;
  const fixtureServer=createServer((_request,response)=>{
    fixtureRequests+=1;
    response.writeHead(500,{'content-type':'application/json'});
    response.end(JSON.stringify({error:{message:'The saved assistant response should make provider replay unnecessary.'}}));
  });
  fixtureServer.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{fixtureServer.once('listening',resolve);fixtureServer.once('error',reject);});
  const runtimeConfig={
    host:'127.0.0.1',port:0,dataDir,
    databasePath:path.join(dataDir,'chuanshu.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),
    secretKeyPath:path.join(dataDir,'secret.key'),publicOrigin:'',trustedProxy:false,secureCookies:false,
    maxJsonBytes:2*1024*1024,maxDocumentBytes:2*1024*1024,maxBundleBytes:2*1024*1024,maxUrlRedirects:1,urlTimeoutMs:1500
  };
  let runtime=await createRuntime(runtimeConfig);

  async function closeRuntime(instance){
    await new Promise((resolve)=>instance.server.close(()=>resolve())).catch(()=>{});
    await instance.db.checkpoint().catch(()=>{});
    await instance.db.close().catch(()=>{});
  }

  t.after(async()=>{
    await closeRuntime(runtime);
    fixtureServer.closeAllConnections();
    await new Promise((resolve)=>fixtureServer.close(()=>resolve())).catch(()=>{});
    await rm(dataDir,{recursive:true,force:true});
  });

  const workspace=await runtime.library.createWorkspace(runtime.ownerId,{name:'助手重启恢复隔离夹具'});
  const imported=await runtime.documents.importText(runtime.ownerId,workspace.id,{title:'助手重启恢复原文',source:'synthetic-fixture',text:'第一章\n林遥在旧车站等候朋友。'});
  const story=await runtime.stories.create(runtime.ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[],world:{records:[{id:'recovery-record',title:'恢复记录',content:'通过助手工具读回。'}]}});
  const connection=await runtime.connections.save(runtime.ownerId,{
    name:'isolated-recovery-provider-fixture',provider:'openai-compatible',base_url:`http://127.0.0.1:${fixtureServer.address().port}/v1`,chat_model:'saved-response-only',api_key:'synthetic-local-test-key'
  });
  await runtime.connections.setActive(runtime.ownerId,connection.id);

  const turnId='assistant-recovery-turn';
  const queued=await runtime.queries.queueStoryAssistantMessage(runtime.ownerId,story.id,{content:'读取当前存档概况',base_revision:story.revision,request_id:turnId});
  const job=await runtime.jobs.get(runtime.ownerId,queued.job_id);
  const common={ownerId:runtime.ownerId,sessionId:story.id,messageId:turnId,assistantTurnId:turnId,contextRevisionId:job.request.context_revision_id,baseEpoch:job.request.base_epoch,jobId:job.id};
  const savedToolCall={content:'',tool_calls:[{id:'saved-inspect-call',type:'function',function:{name:'inspect_story_state',arguments:JSON.stringify({section:'records'})}}],model:'synthetic-saved',finish_reason:'tool_calls',attempt_id:'saved-round-0'};
  const first=await runtime.queries.assistantOperations.persistResponse({...common,round:0,response:savedToolCall,usage:{input_tokens:5,output_tokens:2}});
  await runtime.queries.assistantOperations.recordOperation(runtime.ownerId,story.id,first.operations[0].operation_id,{status:'running'});
  const partialOperations=await runtime.queries.storyAssistantOperations(runtime.ownerId,story.id,turnId);
  assert.equal(partialOperations.operations.length,1,'the prompt ID reads operation state before a final assistant reply exists');
  assert.equal(partialOperations.operations[0].status,'running');
  await runtime.queries.assistantOperations.persistResponse({...common,round:1,response:{content:JSON.stringify({reply:'我已读取并核对当前存档概况。',actions:[]}),tool_calls:[],model:'synthetic-saved',finish_reason:'stop',attempt_id:'saved-round-1'},usage:{input_tokens:4,output_tokens:6}});
  await runtime.db.run("UPDATE jobs SET status='running',updated_at=? WHERE id=?",[new Date().toISOString(),job.id]);
  await closeRuntime(runtime);

  runtime=await createRuntime(runtimeConfig);
  let recovered=null;
  for(let attempt=0;attempt<160;attempt+=1){
    recovered=await runtime.jobs.get(runtime.ownerId,job.id);
    if(['ready','failed','cancelled','interrupted_unknown'].includes(recovered.status))break;
    await new Promise((resolve)=>setTimeout(resolve,25));
  }
  assert.equal(recovered.status,'ready',JSON.stringify(recovered.error));
  assert.equal(fixtureRequests,0,'both provider rounds were already durably saved before restart');
  assert.match(recovered.result.content,/读取并核对/u);

  const assistantHistory=await runtime.queries.storyAssistantMessages(runtime.ownerId,story.id);
  const finalMessage=assistantHistory.messages.find((message)=>message.role==='assistant'&&message.metadata?.assistant_turn_id===turnId);
  assert.ok(finalMessage,'the recovered final answer is readable from the story');
  const operations=await runtime.queries.storyAssistantOperations(runtime.ownerId,story.id,finalMessage.id);
  assert.equal(operations.operations.length,1);
  assert.equal(operations.operations[0].status,'completed');
  const toolReceipt=operations.operations[0].receipt;
  assert.equal(toolReceipt.records[0].id,'recovery-record');
  assert.equal(toolReceipt.records[0].content,'通过助手工具读回。');
  assert.equal(toolReceipt.total,1);
  assert.equal(Object.hasOwn(toolReceipt,'query'),false,'an omitted optional filter stays valid canonical JSON');
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE owner_id=? AND session_id=? AND assistant_turn_id=?',[runtime.ownerId,story.id,turnId])).count,2);
  assert.equal((await runtime.db.get('SELECT COUNT(*) AS count FROM assistant_operations WHERE owner_id=? AND session_id=? AND assistant_turn_id=?',[runtime.ownerId,story.id,turnId])).count,1);
});
