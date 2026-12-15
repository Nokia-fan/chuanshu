import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';
import { INLINE_CHARACTER_SOURCE_TEXT, makeInlineCharacterCardAction } from '../fixtures/assistant-inline-character-card.mjs';

test('assistant inline character card previews source then imports without another provider request', { timeout: 30_000 }, async (t) => {
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'chuanshu-assistant-inline-character-'));
  const providerRequests=[];
  const fixtureServer=createServer(async(request,response)=>{
    let body='';for await(const chunk of request)body+=chunk;
    const payload=JSON.parse(body);providerRequests.push(payload);
    const userMessage=[...(payload.messages||[])].reverse().find((message)=>message.role==='user');
    const wantsCard=/角色卡/u.test(String(userMessage?.content||''));
    const userContent=String(userMessage?.content||'');
    const cardAction=userContent.includes('空龄角色')
      ? makeInlineCharacterCardAction('空龄角色',{age:''})
      : userContent.includes('模糊角色')
        ? makeInlineCharacterCardAction('模糊角色',{age:'中年'})
        : makeInlineCharacterCardAction('阿青');
    const content=wantsCard
      ? JSON.stringify({reply:'角色卡已生成，可查看来源后导入。',actions:[cardAction]})
      : JSON.stringify({reply:'我会依据当前故事资料回答。',actions:[]});
    response.writeHead(200,{'content-type':'application/json'});
    response.end(JSON.stringify({
      model:'synthetic-inline-card',
      choices:[{finish_reason:'stop',message:{role:'assistant',content}}],
      usage:{prompt_tokens:17,completion_tokens:23,total_tokens:40},
    }));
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
  async function askForCard(story,requestId,content='不要刷新现有卡，请依据第一章原文直接新增阿青的完整角色卡。'){
    const queued=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:{
      content,base_revision:story.revision,request_id:requestId,
    }});
    assert.equal(queued.response.status,202,JSON.stringify(queued.payload));
    runtime.queue.wake();
    const job=await waitForJob(queued.payload.job_id);
    assert.equal(job.status,'ready',JSON.stringify(job.error));
    return job.result.story.state.world.messages.find((message)=>message.type==='assistant_response'&&message.metadata?.assistant_turn_id===requestId);
  }

  const workspace=await runtime.library.createWorkspace(runtime.ownerId,{name:'inline card synthetic workspace'});
  const imported=await runtime.documents.importText(runtime.ownerId,workspace.id,{title:'inline card synthetic source',source:'synthetic-fixture',text:INLINE_CHARACTER_SOURCE_TEXT});
  const story=await runtime.stories.create(runtime.ownerId,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[]});
  const connection=await runtime.connections.save(runtime.ownerId,{
    name:'inline-card-local-provider',provider:'openai-compatible',base_url:`http://127.0.0.1:${fixtureServer.address().port}/v1`,chat_model:'synthetic-inline-card',api_key:'local-test-key'
  });
  await runtime.connections.setActive(runtime.ownerId,connection.id);

  const staleReply=await askForCard(story,'inline-card-stale-turn');
  assert.equal(staleReply.metadata.actions[0].type,'import_character_card');
  assert.equal(providerRequests.length,1,'one final assistant response carries the whole card action');
  assert.equal(providerRequests[0].max_tokens,undefined,'an omitted max_tokens defaults to 0 internally and is omitted from the HTTP request');
  assert.match(providerRequests[0].messages[0].content,/最终 JSON actions 返回 draft_character_card/u);
  assert.match(providerRequests[0].messages[0].content,/fixed\.age 除外：它必须是非空的单一整数年龄/u);
  assert.match(JSON.stringify(providerRequests[0].messages),/非空的单一整数年龄/u);
  assert.match(providerRequests[0].messages[0].content,/明确选择原文范围.*generate_character_cards/us,'the legacy async flow stays limited to explicit scope generation or refresh');
  assert.equal((await runtime.db.get("SELECT COUNT(*) AS count FROM jobs WHERE owner_id=? AND kind='generation'",[runtime.ownerId])).count,0,'direct card JSON does not enqueue the legacy generation flow');

  const stalePreview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(staleReply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(stalePreview.response.status,200,JSON.stringify(stalePreview.payload));
  assert.equal(stalePreview.payload.character.fixed.name,'阿青');
  assert.notEqual(stalePreview.payload.character.id,makeInlineCharacterCardAction('阿青').character.id,'the model does not choose a persisted character ID');
  assert.equal(stalePreview.payload.character.id.startsWith('assistant_inline_'),true,'the service selects a stable action-scoped character ID');
  assert.ok(stalePreview.payload.source_refs[0].quote.includes('阿青是一名女旅人'));
  assert.equal(stalePreview.payload.character.temporary.present,true);
  assert.equal(stalePreview.payload.character.temporary.behavior,'等待互动');
  assert.equal(stalePreview.payload.character.temporary.expression,'平静');
  assert.equal(stalePreview.payload.character.temporary.psychology,'平常');
  assert.deepEqual(stalePreview.payload.character.temporary.pose,{upper:'自然放松',lower:'自然站立'});
  assert.deepEqual(stalePreview.payload.character.temporary.effects,[]);
  assert.deepEqual(stalePreview.payload.character.variable.memories,[]);
  assert.deepEqual(stalePreview.payload.character.variable.development,[]);
  assert.deepEqual(stalePreview.payload.character.variable.relationship,{affection:0,trust:0,familiarity:0});
  assert.deepEqual(stalePreview.payload.character.variable.intimacy,{sexualStatus:'尚未建立相关记录',totalCount:0,partnerCounts:[]});
  assert.equal((await runtime.cards.listArtifacts(runtime.ownerId,imported.document.id)).length,0,'preview is read-only');

  const raced=await runtime.stories.edit(runtime.ownerId,story.id,{base_revision:staleReply.metadata.apply_revision,target:'world',patch:{timeNote:'合成测试并发修改'}});
  const staleApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(staleReply.id)}/actions/0`,{method:'POST',body:{preview_id:stalePreview.payload.preview_id,base_revision:stalePreview.payload.base_revision}});
  assert.equal(staleApply.response.status,409);
  assert.equal(staleApply.payload.error.code,'archive_action_stale');
  assert.equal((await runtime.cards.listArtifacts(runtime.ownerId,imported.document.id)).length,0,'a stale confirmation creates no artifact');

  const current=await runtime.stories.get(runtime.ownerId,story.id);
  assert.equal(current.revision,raced.revision);
  const reply=await askForCard(current,'inline-card-success-turn');
  const preview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(preview.response.status,200,JSON.stringify(preview.payload));
  const maliciousCard={fixed:{name:'客户端篡改'},temporary:{},variable:{}};
  const confirmation=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`,{method:'POST',body:{
    base_revision:preview.payload.base_revision,preview_id:preview.payload.preview_id,character:maliciousCard,
  }});
  assert.equal(confirmation.response.status,200,JSON.stringify(confirmation.payload));
  assert.equal(providerRequests.length,2,'preview and confirmation do not make another provider call');
  assert.equal(confirmation.payload.applied,true);
  const importedCharacter=confirmation.payload.story.state.world.characters.find((character)=>character.fixed?.name==='阿青');
  assert.ok(importedCharacter);
  assert.equal(importedCharacter.fixed.name,'阿青','the server action remains authoritative over client-supplied JSON');
  assert.equal(importedCharacter.id,preview.payload.character.id);
  assert.equal(importedCharacter.present,true);
  assert.deepEqual(importedCharacter.location.path,['旧城','小书店']);
  assert.deepEqual(importedCharacter.temporary.location.path,importedCharacter.location.path);
  assert.deepEqual(confirmation.payload.story.state.world.player.location.path,story.state.world.player.location.path);
  assert.deepEqual(importedCharacter.sceneParticipation,{mode:'none'});
  assert.equal(importedCharacter.temporaryNpc,undefined,'model-supplied temporary NPC controls are discarded');
  assert.equal(importedCharacter.field_locks,undefined,'model-supplied field locks are discarded');
  const importedArtifacts=await runtime.cards.listArtifacts(runtime.ownerId,imported.document.id);
  assert.equal(importedArtifacts.length,1);
  assert.equal(importedArtifacts[0].data.extra.chuanshu.instance_active,undefined,'model-supplied runtime activation metadata is discarded');
  assert.equal(importedArtifacts[0].data.extra.chuanshu.field_locks,undefined,'model-supplied locks are discarded');
  assert.equal(importedArtifacts[0].data.extra.chuanshu.source_evidence.fake,undefined,'model-supplied source references are discarded');
  assert.equal(importedArtifacts[0].data.extra.runtime_state,undefined,'model-supplied runtime state is discarded');

  const duplicate=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0`,{method:'POST',body:{
    base_revision:preview.payload.base_revision,preview_id:preview.payload.preview_id,
  }});
  assert.equal(duplicate.response.status,200,JSON.stringify(duplicate.payload));
  assert.equal(duplicate.payload.already_applied,true);
  assert.equal(duplicate.payload.story.revision,confirmation.payload.story.revision,'duplicate confirmation is idempotent');
  assert.equal((await runtime.cards.listArtifacts(runtime.ownerId,imported.document.id)).length,1);

  const afterImport=await runtime.stories.get(runtime.ownerId,story.id);
  const repeatedNameReply=await askForCard(afterImport,'inline-card-same-name-turn');
  const repeatedNamePreview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(repeatedNameReply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(repeatedNamePreview.response.status,409);
  assert.equal(repeatedNamePreview.payload.error.code,'character_add_target_exists','a separate action cannot add a duplicate name');
  assert.equal((await runtime.cards.listArtifacts(runtime.ownerId,imported.document.id)).length,1,'a rejected duplicate name does not create another artifact');

  const finalStory=await runtime.stories.get(runtime.ownerId,story.id);
  const ordinaryQuery=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:{
    content:'请总结一下当前故事背景。',base_revision:finalStory.revision,request_id:'inline-card-following-ordinary-query',
  }});
  assert.equal(ordinaryQuery.response.status,202,JSON.stringify(ordinaryQuery.payload));
  runtime.queue.wake();
  const ordinaryJob=await waitForJob(ordinaryQuery.payload.job_id);
  assert.equal(providerRequests.at(-1).max_tokens,undefined,'ordinary assistant replies omit max_tokens by default');

  const positiveStory=await runtime.stories.get(runtime.ownerId,story.id);
  const positiveQuery=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:{
    content:'请总结一下当前故事背景（带显式上限）。',base_revision:positiveStory.revision,request_id:'inline-card-explicit-positive-query',max_tokens:4096
  }});
  assert.equal(positiveQuery.response.status,202,JSON.stringify(positiveQuery.payload));
  runtime.queue.wake();
  const positiveJob=await waitForJob(positiveQuery.payload.job_id);
  assert.equal(positiveJob.status,'ready',JSON.stringify(positiveJob.error));
  assert.equal(providerRequests.at(-1).max_tokens,4096,'explicit positive max_tokens is honored and sent in HTTP payload');

  for (const [turnId,expectedName] of [['inline-card-missing-age-turn','空龄角色'],['inline-card-vague-age-turn','模糊角色']]) {
    const currentStory=await runtime.stories.get(runtime.ownerId,story.id);
    const reply=await askForCard(currentStory,turnId,`不要刷新现有卡，请依据第一章原文新增${expectedName}的完整角色卡。`);
    const preview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(reply.id)}/actions/0/preview`,{method:'POST',body:{}});
    assert.equal(preview.response.status,422,`${expectedName} must not pass JSON preview validation`);
    assert.equal(preview.payload.error.code,'character_import_age_required');
    assert.equal((await runtime.cards.listArtifacts(runtime.ownerId,imported.document.id)).length,1,'an invalid-age preview creates no card artifact');
  }
});
