import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('multi-round native assistant reads archive state before proposing a persistent dry-run write', { timeout: 30_000 }, async (t) => {
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'chuanshu-native-authoring-proposal-'));
  const requests=[];
  const fixtureServer=createServer(async(request,response)=>{
    let body='';for await(const chunk of request)body+=chunk;
    requests.push(JSON.parse(body));
    const responseBody=requests.length===1?{
      model:'synthetic-native-tool',
      choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{
        id:'native-state-inspection',type:'function',function:{name:'inspect_story_state',arguments:JSON.stringify({section:'overview'})}
      }]}}],usage:{prompt_tokens:7,completion_tokens:4,total_tokens:11}
    }:requests.length===2?{
      model:'synthetic-native-tool',
      choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{
        id:'native-location-proposal',type:'function',function:{name:'propose_archive_change',arguments:JSON.stringify({
          summary:'新增一处用户要求的地点',
          command:{id:'native-create-location',op:'create',entity_type:'location',entity_id:'native-created-location',patch:{parentId:'native-existing-room',name:'画室',aliases:['绘画室']}}
        })}
      }]}}],usage:{prompt_tokens:8,completion_tokens:5,total_tokens:13}
    }:{
      model:'synthetic-native-tool',
      choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({reply:'我已核对这条记录，差异已列出；请预览并确认后写入存档。',actions:[]})}}],
      usage:{prompt_tokens:12,completion_tokens:12,total_tokens:24}
    };
    response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(responseBody));
  });
  fixtureServer.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{fixtureServer.once('listening',resolve);fixtureServer.once('error',reject);});
  const runtime=await createRuntime({
    host:'127.0.0.1',port:0,dataDir,
    databasePath:path.join(dataDir,'chuanshu.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),
    secretKeyPath:path.join(dataDir,'secret.key'),publicOrigin:'',trustedProxy:false,secureCookies:false,
    maxJsonBytes:2*1024*1024,maxDocumentBytes:2*1024*1024,maxBundleBytes:2*1024*1024,maxUrlRedirects:1,urlTimeoutMs:1500
  });
  t.after(async()=>{
    runtime.server.closeAllConnections();
    await new Promise((resolve)=>runtime.server.close(()=>resolve())).catch(()=>{});
    await runtime.db.checkpoint().catch(()=>{});await runtime.db.close().catch(()=>{});
    fixtureServer.closeAllConnections();await new Promise((resolve)=>fixtureServer.close(()=>resolve())).catch(()=>{});
    await rm(dataDir,{recursive:true,force:true});
  });

  const workspace=await runtime.library.createWorkspace(runtime.ownerId,{name:'原生作者工具隔离工作区'});
  const imported=await runtime.documents.importText(runtime.ownerId,workspace.id,{title:'原生作者工具原文',source:'synthetic-fixture',text:'第一章\n他们约定在旧车站碰面。'});
  let story=await runtime.stories.create(runtime.ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,world:{records:[],location:{locationId:'native-existing-room',path:['校园','教室']},locationRegistry:[{id:'native-campus',name:'校园'},{id:'native-existing-room',parentId:'native-campus',name:'教室'}]}});
  const connection=await runtime.connections.save(runtime.ownerId,{
    name:'native-authoring-local-provider',provider:'openai-compatible',base_url:`http://127.0.0.1:${fixtureServer.address().port}/v1`,chat_model:'synthetic-native-tool',api_key:'local-test-key'
  });
  await runtime.connections.setActive(runtime.ownerId,connection.id);

  const queued=await runtime.queries.queueStoryAssistantMessage(runtime.ownerId,story.id,{content:'请先查看当前存档，再在教室下新增一个画室地点。',base_revision:story.revision,request_id:'native-authoring-turn'});
  runtime.queue.wake();
  let job;
  for(let attempt=0;attempt<160;attempt+=1){
    job=await runtime.jobs.get(runtime.ownerId,queued.job_id);
    if(['ready','failed','cancelled'].includes(job.status))break;
    await new Promise((resolve)=>setTimeout(resolve,25));
  }
  assert.equal(job.status,'ready',JSON.stringify(job.error));
  assert.equal(requests.length,3,'the provider reads the archive, receives that read result, proposes a write, and then writes its final reply');
  assert.ok(requests[0].tools.some((tool)=>tool.function?.name==='inspect_story_state'));
  assert.ok(requests[1].messages.some((message)=>message.role==='tool'&&message.tool_call_id==='native-state-inspection'));
  assert.match(requests[1].messages.find((message)=>message.role==='tool')?.content||'',/native-existing-room/);
  assert.match(requests[2].messages.find((message)=>message.role==='tool'&&message.tool_call_id==='native-location-proposal')?.content||'',/confirmation_required/);

  story=await runtime.stories.get(runtime.ownerId,story.id);
  assert.equal(story.state.world.locationRegistry.length,2,'a native authoring function call cannot write before user confirmation');
  const reply=job.result.story.state.world.messages.find((message)=>message.type==='assistant_response'&&message.metadata?.assistant_turn_id==='native-authoring-turn');
  assert.ok(reply);
  assert.equal(reply.metadata.protocol_version,'story_assistant_tools_v5');
  assert.equal(reply.metadata.actions.length,1,'the persisted native-tool proposal is normalized into the existing confirmation action path');
  assert.equal(reply.metadata.actions[0].type,'authoring_commands');
  assert.equal(reply.metadata.actions[0].commands[0].entity_id,'native-created-location');
  const operationRows=await runtime.queries.storyAssistantOperations(runtime.ownerId,story.id,reply.id);
  assert.equal(operationRows.operations.length,2);
  const inspection=operationRows.operations.find((operation)=>operation.tool_name==='inspect_story_state');
  const proposal=operationRows.operations.find((operation)=>operation.tool_name==='propose_archive_change');
  assert.equal(inspection.status,'completed');
  assert.match(JSON.stringify(inspection.receipt),/native-existing-room/);
  assert.equal(proposal.status,'completed');
  assert.deepEqual(proposal.receipt.proposed_action,reply.metadata.actions[0]);
  assert.equal(proposal.receipt.preview.changes[0].after.name,'画室');
  assert.deepEqual(proposal.receipt.preview.changes[0].after.path,['校园','教室','画室']);

  const preview=await runtime.archiveCommands.applyCommands(runtime.ownerId,story.id,{
    request_id:`assistant:${story.id}:${reply.id}:0`,base_revision:story.revision,commands:reply.metadata.actions[0].commands,dry_run:true
  });
  assert.equal(preview.dry_run,true);
  assert.equal(preview.changes[0].entity_id,'native-created-location');
  assert.equal((await runtime.stories.get(runtime.ownerId,story.id)).state.world.locationRegistry.length,2,'opening the confirmation preview also leaves the story unchanged');
  const applied=await runtime.queries.applyStoryAssistantAction(runtime.ownerId,story.id,reply.id,0,{});
  assert.equal(applied.applied,true);
  assert.equal(applied.receipt.undoable,true);
  assert.equal(applied.story.state.world.locationRegistry.find((location)=>location.id==='native-created-location').name,'画室');
  assert.deepEqual(applied.story.state.world.locationRegistry.find((location)=>location.id==='native-created-location').path,['校园','教室','画室']);
  assert.equal((await runtime.archiveCommands.getCommandReceipt(runtime.ownerId,story.id,`assistant:${story.id}:${reply.id}:0`)).status,'applied');
  const undone=await runtime.archiveCommands.undoCommands(runtime.ownerId,story.id,`assistant:${story.id}:${reply.id}:0`);
  assert.equal(undone.story.state.world.locationRegistry.some((location)=>location.id==='native-created-location'),false);
});
