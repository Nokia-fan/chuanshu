import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

function deferred(){
  let resolve;
  const promise=new Promise((done)=>{resolve=done;});
  return {promise,resolve};
}

async function makeFixture(t){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'assistant-clear-gates-'));
  const started=deferred();
  const release=deferred();
  let providerRequests=0;
  const providerServer=createServer(async(request,response)=>{
    for await(const _chunk of request){}
    providerRequests+=1;
    started.resolve();
    await release.promise;
    response.writeHead(200,{'content-type':'application/json'});
    response.end(JSON.stringify({
      model:'synthetic-assistant-clear-gate',
      choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({reply:'清空前已开始的请求不能重新挂回。',actions:[]})}}],
      usage:{prompt_tokens:3,completion_tokens:5,total_tokens:8},
    }));
  });
  providerServer.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{providerServer.once('listening',resolve);providerServer.once('error',reject);});
  const runtime=await createRuntime({
    host:'127.0.0.1',port:0,dataDir,
    databasePath:path.join(dataDir,'chuanshu.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),
    secretKeyPath:path.join(dataDir,'secret.key'),publicOrigin:'',trustedProxy:false,secureCookies:false,
    maxJsonBytes:2*1024*1024,maxDocumentBytes:2*1024*1024,maxBundleBytes:2*1024*1024,maxUrlRedirects:1,urlTimeoutMs:1500,
  });
  t.after(async()=>{
    runtime.server.closeAllConnections();
    await new Promise((resolve)=>runtime.server.close(()=>resolve())).catch(()=>{});
    providerServer.closeAllConnections();
    await new Promise((resolve)=>providerServer.close(()=>resolve())).catch(()=>{});
    await runtime.db.checkpoint().catch(()=>{});
    await runtime.db.close().catch(()=>{});
    await rm(dataDir,{recursive:true,force:true});
  });
  const owner=runtime.ownerId;
  const workspace=await runtime.library.createWorkspace(owner,{name:'助手清空门禁隔离'});
  const imported=await runtime.documents.importText(owner,workspace.id,{title:'助手清空门禁原文',source:'synthetic-fixture',text:'第一章\n这是只用于隔离测试的书店片段。'});
  const story=await runtime.stories.create(owner,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[]});
  const connection=await runtime.connections.save(owner,{
    name:'synthetic-assistant-clear-gate',provider:'openai-compatible',base_url:`http://127.0.0.1:${providerServer.address().port}/v1`,chat_model:'synthetic-assistant-clear-gate',api_key:'local-test-key',
  });
  await runtime.connections.setActive(owner,connection.id);
  return {runtime,owner,story,started,release,providerRequests:()=>providerRequests};
}

async function waitForJob(runtime,owner,jobId){
  for(let attempt=0;attempt<200;attempt+=1){
    const job=await runtime.jobs.get(owner,jobId);
    if(['ready','failed','cancelled','interrupted_unknown'].includes(job.status))return job;
    await new Promise((resolve)=>setTimeout(resolve,10));
  }
  throw new Error(`job ${jobId} did not finish`);
}

test('clearing while retrieval is pending prevents the provider call and cancels the assistant job', {timeout:30_000}, async(t)=>{
  const fixture=await makeFixture(t);
  const retrievalStarted=deferred();
  const finishRetrieval=deferred();
  fixture.runtime.queries.retrieve=async()=>{retrievalStarted.resolve();await finishRetrieval.promise;return[];};
  const queued=await fixture.runtime.queries.queueStoryAssistantMessage(fixture.owner,fixture.story.id,{
    content:'请根据当前证据回答。',request_id:'clear-before-provider',base_revision:fixture.story.revision,
  });
  fixture.runtime.queue.wake();
  await retrievalStarted.promise;
  const current=await fixture.runtime.stories.get(fixture.owner,fixture.story.id);
  await fixture.runtime.stories.edit(fixture.owner,fixture.story.id,{base_revision:current.revision,target:'assistant_clear',patch:{thread_id:'main'}});
  finishRetrieval.resolve();

  const job=await waitForJob(fixture.runtime,fixture.owner,queued.job_id);
  assert.equal(job.status,'cancelled');
  assert.equal(fixture.providerRequests(),0,'a prompt cleared before provider dispatch never reaches the local provider fixture');
  assert.equal((await fixture.runtime.db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE owner_id=? AND session_id=?',[fixture.owner,fixture.story.id])).count,0);
  assert.equal((await fixture.runtime.stories.get(fixture.owner,fixture.story.id)).state.world.messages.some((message)=>message.type==='assistant_response'),false);
});

test('clearing while the local provider is pending cancels the job without caching or reattaching its reply', {timeout:30_000}, async(t)=>{
  const fixture=await makeFixture(t);
  const queued=await fixture.runtime.queries.queueStoryAssistantMessage(fixture.owner,fixture.story.id,{
    content:'请根据当前证据回答。',request_id:'clear-during-provider',base_revision:fixture.story.revision,
  });
  fixture.runtime.queue.wake();
  await fixture.started.promise;
  const current=await fixture.runtime.stories.get(fixture.owner,fixture.story.id);
  await fixture.runtime.stories.edit(fixture.owner,fixture.story.id,{base_revision:current.revision,target:'assistant_clear',patch:{thread_id:'main'}});
  fixture.release.resolve();

  const job=await waitForJob(fixture.runtime,fixture.owner,queued.job_id);
  assert.equal(job.status,'cancelled');
  assert.equal(fixture.providerRequests(),1,'the already-started local provider request completes once');
  assert.equal((await fixture.runtime.db.get('SELECT COUNT(*) AS count FROM assistant_responses WHERE owner_id=? AND session_id=?',[fixture.owner,fixture.story.id])).count,0,'the late provider result is rejected before response/operation persistence');
  assert.equal((await fixture.runtime.stories.get(fixture.owner,fixture.story.id)).state.world.messages.some((message)=>message.type==='assistant_response'),false,'the cleared reply is not appended again');
});
