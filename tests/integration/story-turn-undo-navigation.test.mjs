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

test('manual edits undo one step at a time, including across a turn undo and a redo', async t=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  const first=await commitFixtureTurn(r,o,initial,'第一轮');
  const change=await r.stories.edit(o,first.id,{base_revision:first.revision,target:'player',patch:{behavior:'手动修改'}});
  const latest=await r.stories.edit(o,change.id,{base_revision:change.revision,target:'settings',patch:{model_source_window_chars:1750}});
  assert.equal(latest.undo_action,'change');
  const undo=st=>r.stories.undoTurn(o,st.id,navigation(st));
  const redo=st=>r.stories.redoTurn(o,st.id,navigation(st));
  const second=await commitFixtureTurn(r,o,latest,'第二轮');
  const a=await undo(second);
  assert.equal(a.state.world.player.behavior,'手动修改');
  assert.equal(a.state.settings.model_source_window_chars,1750);
  assert.equal(a.undo_action,'change');
  const b=await undo(a);
  assert.deepEqual(b.state.settings,change.state.settings);
  assert.equal(b.state.world.player.behavior,'手动修改');
  const c=await undo(b);
  assert.deepEqual(c.state.world,first.state.world);
  assert.equal(c.undo_action,'turn');
  const d=await undo(c);
  assert.equal(d.state.world.turn,0);
  assert.equal(d.undo_action,'none');
  const restored=await redo(await redo(await redo(await redo(d))));
  assert.deepEqual(restored.state.world,second.state.world);
  assert.deepEqual(restored.state.settings,second.state.settings);
  assert.equal(restored.can_redo_turn,false);
  const again=await undo(await undo(restored));
  assert.deepEqual(again.state.settings,change.state.settings);
  assert.deepEqual(again.state.turn_navigation,first.state.turn_navigation);
});

test('whole-turn retry crosses later edits, restores the pre-action snapshot, and redo restores the later edits',async t=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  const edit=(s,target,patch)=>r.stories.edit(o,s.id,{base_revision:s.revision,target,patch});
  const seed=await edit(initial,'player',{situation:'张明独自拜访。'});
  const played=await commitFixtureTurn(r,o,seed,'第一轮');
  const linked=await edit(played,'world',{textStyle:{mode:'custom',text:'云雨将至。'},prompt:'随存档的提示'});
  const changed=await edit(linked,'settings',{model_source_window_chars:1250});
  const s=await appendAssistant(r,o,changed);
  const op={...navigation(s),scope:'turn'};
  const [back,replay]=await Promise.all([r.stories.undoTurn(o,s.id,op),r.stories.undoTurn(o,s.id,op)]);
  assert.equal(back.current_revision_id,replay.current_revision_id);
  assert.equal(back.state.world.turn,0);
  assert.deepEqual(back.state.settings,seed.state.settings);
  assert.equal(back.state.world.textStyle,undefined);
  assert.equal(back.state.world.player.situation,seed.state.world.player.situation);
  assert.equal(back.undo_action,'change');
  await assert.rejects(r.stories.undoTurn(o,s.id,{...op,scope:'step'}),e=>e.code==='undo_request_conflict');
  await assert.rejects(r.stories.undoTurn(o,s.id,{...navigation(back),branch_id:'alien'}),e=>e.code==='story_revision_conflict');
  const forward=await r.stories.redoTurn(o,s.id,navigation(back));
  assert.deepEqual(forward.state.world,s.state.world);
  assert.deepEqual(forward.state.settings,s.state.settings);
  assert.equal(forward.undo_action,'change');
  const restored=await r.stories.undoTurn(o,s.id,{...navigation(forward),scope:'turn'});
  const original=await r.stories.undoTurn(o,s.id,navigation(restored));
  assert.deepEqual(original.state.world,initial.state.world);
});

test('opening edits, source shifts and chapter jumps undo without changing the active branch or charging for a new turn',async t=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  const changed=await r.stories.edit(o,initial.id,{base_revision:0,target:'world',patch:{time:'2026-12-14T10:30',location:{path:['旧街','茶室']}}});
  const {story:manual}=await r.stories.shiftSource(o,initial.id,{...navigation(changed),unit:'codepoints',delta:2});
  const jump=await r.stories.navigate(o,manual.id,{base_revision:manual.revision,chapter_index:0});
  assert.notEqual(jump.current_branch_id,manual.current_branch_id);
  const back=await r.stories.undoTurn(o,jump.id,navigation(jump));
  assert.deepEqual(back.state.cursor,manual.state.cursor);
  assert.equal(back.current_branch_id,jump.current_branch_id);
  assert.equal(back.state.segment_navigation.anchor.branch_id,jump.current_branch_id);
  const reset=await r.stories.undoTurn(o,back.id,navigation(back));
  assert.deepEqual(reset.state.cursor,changed.state.cursor);
  const start=await r.stories.undoTurn(o,reset.id,navigation(reset));
  assert.deepEqual(start.state.world,initial.state.world);
  assert.equal(start.undo_action,'none');
  assert.equal((await r.stories.redoTurn(o,start.id,navigation(start))).state.world.time,'2026-12-14T10:30');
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

function navigation(story) {
  return {request_id:randomUUID(), base_revision:story.revision, branch_id:story.current_branch_id};
}

test('redo survives summary reloads, restores the whole head and follows multiple undos in order',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  const first=await appendAssistant(r,o,await commitFixtureTurn(r,o,initial,'第一步'));
  const last=await appendAssistant(r,o,await commitFixtureTurn(r,o,first,'第二步'));
  const undo=s=>r.stories.undoTurn(o,s.id,navigation(s));
  const redo=s=>r.stories.redoTurn(o,s.id,navigation(s));
  const oneBack=await undo(last);
  const twoBack=await undo(oneBack);
  const summary=await r.stories.getSummary(o,last.id);
  assert.equal(summary.can_redo_turn,true);
  assert.deepEqual(summary.state.world.messages,[]);
  const oneForward=await redo(summary);
  assert.deepEqual(oneForward.state.world,oneBack.state.world);
  assert.deepEqual(oneForward.state.cursor,oneBack.state.cursor);
  assert.equal(oneForward.state.generation_epoch,twoBack.state.generation_epoch+1);
  const page=await r.stories.getMessagePage(o,last.id,{includeSummary:true});
  assert.equal(page.story.can_redo_turn,true);
  assert.equal(page.messages.some(m=>m.content==='第二步'),false);
  const twoForward=await redo(page.story);
  assert.deepEqual(twoForward.state.world,last.state.world);
  assert.deepEqual(twoForward.state.turn_navigation,last.state.turn_navigation);
  assert.deepEqual(twoForward.state.cursor,last.state.cursor);
  assert.equal(twoForward.can_redo_turn,false);
  assert.equal(twoForward.revision,last.revision+4);
  await assert.rejects(redo(twoForward),e=>e.code==='no_redo_turn');
  const again=await undo(twoForward);
  assert.equal(again.state.world.turn,1);
  const afterRedoUndo=await redo(await undo(await redo(await undo(again))));
  assert.equal(afterRedoUndo.state.world.turn,1);
  assert.deepEqual((await redo(afterRedoUndo)).state.world,last.state.world);
});

test('redo uses the current owner, story, branch and revision and deduplicates concurrent retries',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  await assert.rejects(r.stories.redoTurn(o,initial.id,{}),e=>e.code==='redo_request_invalid');
  const played=await commitFixtureTurn(r,o,initial,'开窗');
  const undo=navigation(played);
  const back=await r.stories.undoTurn(o,played.id,undo);
  const args=navigation(back);
  await assert.rejects(r.stories.redoTurn('other-owner',played.id,args),e=>e.code==='story_not_found');
  await assert.rejects(r.stories.redoTurn(o,played.id,{...args,branch_id:'other-branch'}),e=>e.code==='story_revision_conflict');
  await assert.rejects(r.stories.redoTurn(o,played.id,{...args,request_id:undo.request_id}),e=>e.code==='redo_request_conflict');
  const redo=()=>r.stories.redoTurn(o,played.id,args);
  const [a,b]=await Promise.all([redo(),redo()]);
  assert.equal(a.revision,back.revision+1);
  assert.equal(b.current_revision_id,a.current_revision_id);
  assert.equal((await redo()).current_revision_id,a.current_revision_id);
  assert.deepEqual(a.state.world,played.state.world);
  await assert.rejects(r.stories.redoTurn(o,played.id,{...args,base_revision:a.revision}),e=>e.code==='redo_request_conflict');
  const count=await r.db.get("SELECT count(*) AS n FROM session_revisions WHERE session_id=? AND kind='redo_turn'",[played.id]);
  assert.equal(count.n,1);
});

test('new actions and manual edits close redo without overwriting a newer save',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  const played=await commitFixtureTurn(r,o,initial,'开窗');
  const back=await r.stories.undoTurn(o,played.id,navigation(played));
  const replacement=await commitFixtureTurn(r,o,back,'关门');
  assert.ok(!replacement.can_redo_turn);
  await assert.rejects(r.stories.redoTurn(o,played.id,navigation(back)),e=>e.code==='story_revision_conflict');
  await assert.rejects(r.stories.redoTurn(o,played.id,navigation(replacement)),e=>e.code==='no_redo_turn');
  const again=await r.stories.undoTurn(o,played.id,navigation(replacement));
  const edited=await r.stories.edit(o,played.id,{base_revision:again.revision,target:'player',patch:{behavior:'走出门外'}});
  assert.ok(!edited.can_redo_turn);
  await assert.rejects(r.stories.redoTurn(o,played.id,navigation(again)),e=>e.code==='story_revision_conflict');
  await assert.rejects(r.stories.redoTurn(o,played.id,navigation(edited)),e=>e.code==='no_redo_turn');
  assert.equal((await r.stories.get(o,played.id)).state.world.player.behavior,'走出门外');
});

test('legacy action histories can be restored and undone again without provider calls',async(t)=>{
  const {runtime:r,owner:o,story:initial}=await fixture(t);
  const played=await commitFixtureTurn(r,o,initial,'旧档开门',{legacy:true});
  const back=await r.stories.undoTurn(o,played.id,navigation(played));
  const restored=await r.stories.redoTurn(o,played.id,navigation(back));
  assert.deepEqual(restored.state.world,played.state.world);
  assert.equal((await r.stories.undoTurn(o,played.id,navigation(restored))).state.world.turn,0);
});
