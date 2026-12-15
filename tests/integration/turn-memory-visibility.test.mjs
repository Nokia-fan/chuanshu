import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { buildStoryContext } from '../../server/services/story-context.mjs';
import { projectCharacterAtSource } from '../../shared/domain/character-visibility.mjs';
import { storyMemoryCursor, eligibleEntries, cursorPosition } from '../../shared/domain/story-memory-visibility.mjs';
import { planAutoCompression } from '../../server/services/story-memory-auto-compress.mjs';
import { collectMemorySources } from '../../server/services/story-memory-compression.mjs';

const old={id:'ALREADY_GONE',label:'CLOSED_LABEL',kind:'condition',active:false};
const live={id:'STILL_ACTIVE',label:'LIVE_LABEL',kind:'condition',active:true};
const closed={id:'frozen',enabled:false,condition:'一听见海浪',prompt:'SECRET_WHILE_CLOSED'};
for (const runtime of [true,false]) for (const bound of [true,false]) {
  test('only current effects reach characters, guest and player, preserving other false values '+runtime+' '+bound,()=>{
    const effects=[old,live];
    const char={id:'min',fixed:{name:'小敏'},temporary:{effects},variable:{effects,possibilities:[closed]},
      can_reply:false,provenance_by_path:{'temporary.effects#ALREADY_GONE':{origin:'turn'}},
      extra:{chuanshu:{character_state:{observations:[{value:old}]}}}};
    const guest={id:'guest',fixed:{name:'来客'},temporaryNpc:{status:'active'},temporary:{effects}};
    const world={character_policy:runtime?'rumu-runtime-v2':'source_bound',characters:[char,guest],
      player:{character_id:bound?'min':null,effects},decisionCards:[{id:'choice',state:{finished:false}}]};
    const before=structuredClone(world);
    const {context,serialized}=buildStoryContext({world,visibleCharacters:[char,guest],cursor:{chapter_index:0,active_end:100}});
    assert.doesNotMatch(serialized,/ALREADY_GONE|CLOSED_LABEL|SECRET_WHILE_CLOSED/);
    assert.deepEqual(context.player.effects,[live]);
    assert.deepEqual(context.characters[0].temporary.effects,[live]);
    assert.deepEqual(context.characters[0].variable.effects,[live]);
    assert.deepEqual(context.scene_npcs[0].effects,[live]);
    assert.equal(context.characters[0].can_reply,false);
    assert.equal(context.possibilities[0].enabled,false);
    assert.equal(context.possibilities[0].condition,closed.condition);
    assert.equal(context.decision_cards[0].state.finished,false);
    assert.deepEqual(world,before);
  });
}

async function fixture(t) {
  const ctx=await startBrowserTestRuntime();
  const r=ctx.runtime,owner=r.ownerId,calls=[],queue=[];
  const provider=createServer(async(req,res)=>{
    let raw='';
    req.setEncoding('utf8');
    for await(const chunk of req) raw+=chunk;
    calls.push(JSON.parse(raw).messages.map(m=>m.content).join('\n'));
    const content=JSON.stringify({elapsedMinutes:1,narrative:'大家核对完演出安排，工作人员合上登记簿。',sourceAdvanceCodepoints:0,...queue.shift()});
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({model:'synthetic',choices:[{finish_reason:'stop',message:{role:'assistant',content}}],usage:{prompt_tokens:11,completion_tokens:22,total_tokens:33}}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));await ctx.cleanup();});
  const connection=await r.connections.save(owner,{name:'模拟记忆',provider:'test',base_url:'http://127.0.0.1:'+provider.address().port+'/v1',chat_model:'synthetic',api_key:'synthetic'});
  await r.connections.setActive(owner,connection.id);
  const ws=await r.library.createWorkspace(owner,{name:'记忆测试'});
  const {document}=await r.documents.importText(owner,ws.id,{title:'公演',text:'第一章 排练\n'+Array.from({length:260},(_,i)=>'候场第'+i+'号，等小敏拿本子来，对一对时间。').join('\n')});
  const location={path:['礼堂']};
  const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,advance_mode:'codepoints',advance_chars:1200,
    model_source_window_chars:2000,player:{name:'陆闻'},world:{location},characters:[{id:'min',fixed:{name:'小敏',role:'同事'},temporary:{},
      variable:{possibilities:[closed],memories:[{id:'later',text:'FUTURE_MEMO',known_from:{chapter_index:1,offset:5}}]},
      location,present:true,extra:{chuanshu:{instance_active:true}}}]});
  const read=()=>r.stories.get(owner,story.id);
  const play=async (result={},action='我请小敏和大家一起核对时间。')=>{
    const head=await read();
    const n=calls.length;
    queue.push(result);
    const pending=await r.stories.queueTurn(owner,story.id,{base_revision:head.revision,branch_id:head.current_branch_id,
      turn_id:randomUUID(),action,advance_policy:'codepoints'});
    r.queue.wake();
    for(let i=0;i<300;i++){
      const job=await r.jobs.get(owner,pending.job_id);
      if(!['queued','running','validating'].includes(job.status)){
        assert.equal(job.status,'ready',JSON.stringify(job.error));
        assert.equal(calls.length,n+1);
        return read();
      }
      await delay(20);
    }
    throw Error('mock timeout');
  };
  return {ctx,r,owner,read,play,calls};
}

function view(story) {
  const cursor=storyMemoryCursor(story);
  const c=story.state.world.characters[0];
  return projectCharacterAtSource(c,{...cursor,active_end:cursor.active_window.consumption_range.end},{
    requireKnown:false,branchId:story.current_branch_id,sourceRevision:story.state.source_binding.document_revision});
}
const fact='全组一致改到西楼公演。';
const privateMemo='小敏私下交代备用票藏在蓝包里。';
test('a manual correction remains visible after shrinking the model preview without exposing later events',async t=>{
  const {r,owner,play,read,calls}=await fixture(t);
  const one=await play(memoryOutput);
  const prior=view(one).variable.memories[0];
  const changed='确认备用票改放黄包。';
  await r.stories.edit(owner,one.id,{target:'character',character_id:'min',base_revision:one.revision,
    patch:{variable:{memories:[{id:prior.id,text:changed},{text:'记得最后一次排练。'}]}}});
  const edited=await read();
  assert.deepEqual(view(edited).variable.memories.map(m=>m.text),[changed,'记得最后一次排练。']);
  assert.equal(view(edited).variable.memories[0].known_from.offset,one.state.cursor.next_offset);
  assert.ok(edited.state.world.characters[0].variable.memories.some(m=>m.text==='FUTURE_MEMO'));
  await r.stories.edit(owner,one.id,{target:'settings',base_revision:edited.revision,patch:{model_source_window_chars:55}});
  await play();
  assert.ok(calls[1].includes(changed)&&calls[1].includes('记得最后一次排练。'));
  assert.doesNotMatch(calls[1],/FUTURE_MEMO/);
});

test('adding new world memories preserves earlier keyed entries',async t=>{
  const {r,owner,play,read}=await fixture(t);
  const start=await read();
  await r.stories.edit(owner,start.id,{target:'world',base_revision:start.revision,
    patch:{memories:{hall:{text:'剧场开演。'},ticket:'先前已售票。'}}});
  const next=await play(memoryOutput);
  const visible=eligibleEntries(next.state.world.memories,cursorPosition(storyMemoryCursor(next)));
  assert.deepEqual(visible.map(x=>x.text),['剧场开演。','先前已售票。',fact]);
  assert.equal(visible[0].id,'hall');
});

const memoryOutput={worldMemoryAdditions:[{text:fact},' '+fact+' ',null],characterChanges:[{id:'min',memoryAdditions:{text:privateMemo}}]};

test('real HTTP envelope carries committed changes at zero progress, drops cleared status and never records proposals as facts', async t=>{
  const {r,owner,play,calls}=await fixture(t);
  const first=await play({...memoryOutput,player:{conditionChanges:{试验咳嗽:true}},characterChanges:[{...memoryOutput.characterChanges[0],conditionChanges:{试验困意:true,试验酸痛:true}}]});
  assert.equal(first.state.cursor.next_offset,0);
  assert.deepEqual(first.state.world.memories.map(m=>m.text),[fact]);
  assert.equal(first.state.world.memories[0].known_from.offset,0);
  assert.deepEqual(view(first).variable.memories.map(m=>m.text),[privateMemo]);
  assert.match(calls[0],/worldMemoryAdditions/);
  const second=await play({worldMemoryAdditions:fact,player:{conditionChanges:{试验咳嗽:false}},characterChanges:[{id:'min',conditionChanges:{试验困意:false},memoryAdditions:[' '+privateMemo+' ']}]});
  assert.match(calls[1],/试验困意/);
  assert.match(calls[1],/试验咳嗽/);
  assert.equal(second.state.world.characters[0].temporary.effects.find(x=>x.condition==='试验困意').active,false);
  await r.stories.edit(owner,second.id,{target:'settings',base_revision:second.revision,patch:{model_source_window_chars:75}});
  const last=await play({},'我想提约定个新时间，最后没说出口。');
  assert.doesNotMatch(calls[2],/试验困意|试验咳嗽|FUTURE_MEMO|SECRET_WHILE_CLOSED/);
  assert.match(calls[2],/试验酸痛/);
  assert.ok(calls[2].includes(privateMemo)&&calls[2].includes(fact));
  assert.deepEqual(last.state.world.memories.map(m=>m.text),[fact]);
  assert.deepEqual(view(last).variable.memories.map(m=>m.text),[privateMemo]);
  assert.equal(calls.length,3);
});

test('legacy preview-end timestamps resolve from actual committed turns in UI, roleplay and compression without rewriting raw state',async t=>{
  const {r,owner,read,play,calls}=await fixture(t);
  const before=await play(memoryOutput);
  const row=await r.db.get('SELECT state_json FROM session_revisions WHERE id=?',[before.current_revision_id]);
  const raw=JSON.parse(row.state_json);
  const char=raw.world.characters[0],m=char.variable.memories.find(m=>m.text===privateMemo);
  const point=m.known_from;
  assert.match(m.source_window,/_0_2000$/);
  assert.ok(raw.cursor.active_window.consumption_range.end<2000);
  point.offset=2000;delete point.basis;
  m.effective_at={...point};
  raw.world.memories[0].known_from={chapter_index:0,document_revision:point.document_revision,offset:2000};
  const obs=char.extra.chuanshu.character_state.observations.find(o=>o.item_id===m.id);
  obs.known_from=point;obs.effective_at=point;obs.value=structuredClone(m);
  raw.world.memories.push({...raw.world.memories[0],id:'uncommitted',turn_id:'no-such-turn',text:'UNCOMMITTED'});
  raw.world.memories.push({...raw.world.memories[0],id:'unlocked-later',unlock_condition:{chapter_index:1,source_offset:1},text:'HIDDEN_BY_UNLOCK'});
  const oldJson=canonicalJson(raw),hash=createHash('sha256').update(oldJson).digest('hex');
  await r.db.run('UPDATE session_revisions SET state_json=?,canonical_hash=? WHERE id=?',[oldJson,hash,before.current_revision_id]);
  const story=await read();
  const summary=await r.stories.getSummary(owner,before.id);
  assert.deepEqual(summary.state.world.messages,[]);
  assert.deepEqual(view(summary).variable.memories.map(m=>m.text),[privateMemo]);
  assert.deepEqual(story.state.world,raw.world);
  const transferred=r.stories.transferCast(story).find(x=>x.c.id==='min');
  assert.deepEqual(transferred.view.variable.memories.map(m=>m.text),[privateMemo]);
  assert.deepEqual(story.legacy_memory_points.items[m.id],[m.turn_id,2000,0]);
  const entries=eligibleEntries(story.state.world.memories,cursorPosition(storyMemoryCursor(story)));
  assert.deepEqual(entries.map(x=>x.text),[fact]);
  const sources=collectMemorySources(story.state.world,storyMemoryCursor(story));
  assert.ok(sources.every(s=>!s.entries.some(m=>m.text==='FUTURE_MEMO')));
  // Without the old committed memory the two 195-character entries are
  // below 400. Counting the future entry would be a false positive.
  const planWorld=structuredClone(story.state.world);
  planWorld.characters[0].variable.memories.push(...['甲','乙'].map(text=>({text:text.repeat(195)})));
  const plan=cursor=>planAutoCompression({world:planWorld,cursor,
    config:{world:{enabled:true,trigger_chars:600,target_chars:250},personal:{enabled:true,trigger_chars:400,target_chars:150}}});
  assert.equal(plan(story.state.cursor),null);
  const planned=plan(storyMemoryCursor(story));
  assert.ok(planned.sources.some(source=>source.key==='character:min'));
  assert.deepEqual(planned.sources[0].entries.map(m=>m.text),[privateMemo,'甲'.repeat(195),'乙'.repeat(195)]);
  assert.equal(planned.sources[0].target_chars,150);
  assert.equal((await r.db.get('SELECT state_json FROM session_revisions WHERE id=?',[before.current_revision_id])).state_json,oldJson);
  await r.stories.edit(owner,story.id,{target:'settings',base_revision:story.revision,patch:{model_source_window_chars:80}});
  await play();
  assert.ok(calls[1].includes(fact)&&calls[1].includes(privateMemo));
  assert.doesNotMatch(calls[1],/FUTURE_MEMO|UNCOMMITTED|HIDDEN_BY_UNLOCK/);
});

test('restoring a manual checkpoint retains that branch’s prior memories and excludes later turns', async t=>{
  const {r,owner,play,calls,read}=await fixture(t);
  const start=await play(memoryOutput);
  const point=await r.stories.createCheckpoint(owner,start.id,{base_revision:start.revision,name:'已约定 · 西楼',request_id:randomUUID()});
  const next=await play({worldMemoryAdditions:['已经散场。'],characterChanges:[{id:'min',memoryAdditions:['散场后她拿走备用票。']}]});
  assert.ok(view(next).variable.memories.some(m=>m.text==='散场后她拿走备用票。'));
  await r.stories.restoreCheckpoint(owner,start.id,point.id,{base_revision:next.revision,request_id:randomUUID()});
  const restored=await read();
  assert.notEqual(restored.current_branch_id,start.current_branch_id);
  assert.deepEqual(restored.state.world.memories.map(m=>m.text),[fact]);
  assert.deepEqual(view(restored).variable.memories?.map(m=>m.text),[privateMemo]);
  await play();
  assert.ok(calls[2].includes(privateMemo)&&calls[2].includes(fact));
  assert.doesNotMatch(calls[2],/散场后|FUTURE_MEMO/);
});
