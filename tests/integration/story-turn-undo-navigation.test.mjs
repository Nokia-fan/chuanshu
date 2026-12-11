import { tmpdir as testTempDir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(testTempDir(),'chuanshu-turn-navigation-'));
  const runtime = await createRuntime({host:'127.0.0.1',port:0,dataDir,databasePath:path.join(dataDir,'db.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),secretKeyPath:path.join(dataDir,'secret.key'),publicOrigin:'',trustedProxy:false,secureCookies:false,maxJsonBytes:4194304,maxDocumentBytes:8388608,maxBundleBytes:1048576,maxUrlRedirects:1,urlTimeoutMs:1000});
  runtime.provider.request = async () => { throw new Error('No provider calls in navigation fixtures'); };
  t.after(async () => { await runtime.db.close(); await rm(dataDir,{recursive:true,force:true}); });
  const owner = runtime.ownerId;
  const workspace = await runtime.library.createWorkspace(owner,{name:'撤回隔离测试'});
  const imported = await runtime.documents.importText(owner,workspace.id,{title:'合成原文',text:'第一章\n窗边放着一本书。'});
  const story = await runtime.stories.create(owner,{workspace_id:workspace.id,document_id:imported.document.id,start_chapter_index:0,characters:[]});
  return { runtime, owner, story };
}

async function commitFixtureTurn(runtime, owner, story, action, { legacy = false } = {}) {
  const id = randomUUID(), turnId = randomUUID(), stamp = new Date().toISOString();
  const next = structuredClone(story.state);
  next.revision = story.revision + 1;
  next.generation_epoch += 1;
  next.world.turn += 1;
  next.world.player.behavior = action;
  next.world.messages.push({id:randomUUID(),role:'user',type:'action',turn_id:turnId,content:action}, {id:randomUUID(),role:'assistant',type:'narrative',turn_id:turnId,content:'合成剧情'});
  const nav = next.turn_navigation;
  if (legacy) delete next.turn_navigation;
  else next.turn_navigation = {version:1,active_turn_id:turnId,active_turn_revision_id:id};
  const json = canonicalJson(next);
  const receipt = {turn_id:turnId,revision_id:id,...(!legacy ? {base_revision_id:story.current_revision_id,previous_active_turn_id:nav?.active_turn_id||null,previous_active_turn_revision_id:nav?.active_turn_revision_id||null} : {})};
  await runtime.db.batch([
    {sql:'INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',params:[id,story.id,story.current_branch_id,next.revision,story.current_revision_id,'turn_stay',json,createHash('sha256').update(json).digest('hex'),stamp]},
    {sql:'UPDATE sessions SET current_revision_id=?,generation_epoch=? WHERE id=?',params:[id,next.generation_epoch,story.id]},
    ...(!legacy ? [{sql:'INSERT INTO turn_receipts(owner_id,session_id,turn_id,request_hash,status,revision_id,receipt_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',params:[owner,story.id,turnId,'fixture','committed',id,JSON.stringify(receipt),stamp,stamp]}] : [])
  ]);
  return runtime.stories.get(owner,story.id);
}

async function appendAssistant(runtime,owner,story) {
  return runtime.stories.appendAssistantMessages(owner,story.id,{base_revision:story.revision,messages:[{id:randomUUID(),role:'user',type:'assistant_prompt',content:'当前在哪里？'},{id:randomUUID(),role:'assistant',type:'assistant_response',content:'在窗边。'}]});
}

test('undo skips assistant revisions, replays idempotently and walks two committed turns',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  let s=await commitFixtureTurn(r,o,initial,'第一轮');
  s=await appendAssistant(r,o,s);
  s=await commitFixtureTurn(r,o,s,'第二轮');
  s=await appendAssistant(r,o,s);
  const request={base_revision:s.revision,request_id:'undo-second'};
  s=await r.stories.undoTurn(o,s.id,request);
  assert.equal(s.state.world.turn,1);
  assert.equal(s.state.world.player.behavior,'第一轮');
  assert.equal(s.state.world.messages.some(m=>m.content==='第二轮'),false);
  assert.equal((await r.stories.undoTurn(o,s.id,request)).revision,s.revision);
  await assert.rejects(r.stories.undoTurn(o,s.id,{...request,base_revision:s.revision}),e=>e.code==='undo_request_conflict');
  s=await r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'undo-first'});
  assert.equal(s.state.world.turn,0);
  assert.equal(s.state.world.messages.some(m=>m.type==='assistant_response'),false);
  assert.equal(s.state.world.messages.some(m=>m.type==='action'),false);
  await assert.rejects(r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'undo-empty'}),e=>e.code==='no_parent_turn');
  assert.equal((await r.stories.get(o,s.id)).revision,s.revision);
});

test('manual edits after the target turn are protected, including across an earlier undo',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  let s=await commitFixtureTurn(r,o,initial,'第一轮');
  s=await r.stories.edit(o,s.id,{base_revision:s.revision,target:'player',patch:{behavior:'手动修改'}});
  const authored=s;
  await assert.rejects(r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'blocked'}),e=>e.code==='undo_state_conflict');
  assert.equal((await r.stories.get(o,s.id)).state.world.player.behavior,'手动修改');
  s=await commitFixtureTurn(r,o,s,'第二轮');
  s=await r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'undo-second'});
  assert.equal(s.state.world.player.behavior,authored.state.world.player.behavior);
  await assert.rejects(r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'blocked-first'}),e=>e.code==='undo_state_conflict');
});

test('undo crosses memory compression after a turn without treating it as a manual edit',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  let s=await commitFixtureTurn(r,o,initial,'待撤回回合');
  s=await r.stories.applyMemoryCompression(o,s.id,{
    base_revision:s.revision,
    branch_id:s.current_branch_id,
    job_id:'fixture-memory',
    compression:{version:1,scopes:{}},
  });
  assert.equal(s.state.world.turn,1);
  s=await r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'undo-after-memory-compression'});
  assert.equal(s.state.world.turn,0);
  assert.equal(s.state.world.messages.some((message)=>message.type==='action'),false);
});

test('legacy turns without navigation or receipts are recovered through their action identities',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  let s=await commitFixtureTurn(r,o,initial,'旧第一轮',{legacy:true});
  s=await commitFixtureTurn(r,o,s,'旧第二轮',{legacy:true});
  s=await appendAssistant(r,o,s);
  s=await r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'legacy-second'});
  assert.equal(s.state.world.player.behavior,'旧第一轮');
  assert.equal(s.state.world.turn,1);
  s=await r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'legacy-first'});
  assert.equal(s.state.world.turn,0);
  assert.equal(s.state.world.messages.some(m=>m.type==='action'),false);
});

test('assistant-only history and ambiguous legacy history cannot be mistaken for a turn',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  let s=await appendAssistant(r,o,initial);
  await assert.rejects(r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'no-turn'}),e=>e.code==='no_parent_turn');
  s=await commitFixtureTurn(r,o,s,'legacy',{legacy:true});
  const row=await r.db.get('SELECT state_json FROM session_revisions WHERE id=?',[s.current_revision_id]);
  const state=JSON.parse(row.state_json);
  delete state.world.messages.find(m=>m.type==='action').turn_id;
  await r.db.run('UPDATE session_revisions SET state_json=? WHERE id=?',[JSON.stringify(state),s.current_revision_id]);
  await assert.rejects(r.stories.undoTurn(o,s.id,{base_revision:s.revision,request_id:'ambiguous'}),e=>e.code==='legacy_history_ambiguous');
});
