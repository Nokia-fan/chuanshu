import test from 'node:test';
import assert from 'node:assert/strict';
import { generationLocations, locationFields } from '../../server/services/generation-locations.mjs';
import { autoReply, coverageFixture } from '../browser/fixtures/coverage-runtime.mjs';

const actor=(id,path,extra={})=>({id,fixed:{name:'仅在名册出现'+id,age:'32岁'},location:{path},temporary:{location:{path}},present:true,...extra});

test('generation samples distinct complete occupied paths once, keeping the active player path separate',()=>{
  const at=['青城','客栈','前厅'];
  const locations=['甲','乙','丙','丁','戊','己','庚','辛'].map(label=>['青城',label,'门厅']);
  const chars=locations.map((p,i)=>actor('c'+i,p));
  const world={location:{path:at,description:'PRIVATE_DESCRIPTION'},player:{character_id:'b'},
    characters:[actor('a',at),actor('b',['旧城']),actor('x',['空房'],{present:false}),actor('y',['甲所在处 2']),
      actor('z',['临时旧址'],{temporaryNpc:{status:'expired'}}),...chars,actor('again',locations[0])]};
  const sample=generationLocations(world,'stable');
  assert.deepEqual(sample.player_path,at);
  assert.equal(sample.occupied_paths.length,4);
  assert.equal(new Set(sample.occupied_paths.map(JSON.stringify)).size,4);
  for(const path of sample.occupied_paths)assert.ok(locations.some(v=>JSON.stringify(path)===JSON.stringify(v)));
  assert.deepEqual(generationLocations({...world,characters:[...chars].reverse()},'stable'),sample);
  assert.ok(['new','new2','new3'].some(seed=>JSON.stringify(generationLocations(world,seed))!==JSON.stringify(sample)));
  assert.equal(generationLocations({},'empty'),null);
  assert.deepEqual(locationFields(null),{});
  assert.deepEqual(generationLocations({location:{locationId:'gate'},locationRegistry:[{id:'gate',path:at}],
    characters:[{temporary:{location:{path:locations[0]}}}]},'reg'),{player_path:at,occupied_paths:[locations[0]]});
  assert.deepEqual(generationLocations({characters:[actor('a',Array(10).fill('长'.repeat(75))),chars[0]]},'long'),{occupied_paths:[locations[0]]});
});

test('HTTP new card uses this save and the latest player edit, no other-save paths, roster, location notes or evidence envelope',async t=>{
  const ctx=await coverageFixture({text:'第一章 家访\n阿青来到书铺，向掌柜问好。',respond:p=>{
    const out=autoReply(p);
    const role=out.candidates?.[0].character;
    if(role)role.temporary.location={path:p.location_reference?.occupied_paths?.[0]||['书铺']};
    return out;
  }});
  t.after(ctx.cleanup);
  const {runtime:r,owner,ws,document,api,generate,calls}=ctx;
  const start=path=>r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,
    player:{name:'PRIVATE_PLAYER'},world:{title:'进城',location:{path},prompt:'保留局部设定原句。'},
    characters:[actor('keeper',['西城','东街','书铺']),actor('second',['西城','东街','书铺'])]});
  await start(['OTHER_SAVE']);
  const first=await start(['PREVIOUS_LOCATION']);
  const edited=await api('stories/'+first.id+'/edits',{target:'player',base_revision:first.revision,
    patch:{location:{path:['西城','东街','路口'],description:'PRIVATE_DESCRIPTION'}}});
  assert.deepEqual(edited.state.world.location.path,['西城','东街','路口']);
  const job=await generate({story_id:first.id,custom_system_prompt:'按要求生成完整角色卡。',local_prompt:'新角色在书铺。'});
  assert.equal(job.status,'ready',job.error?.code);
  assert.equal(calls.length,1);
  const {wire,payload}=calls[0];
  assert.deepEqual(payload.location_reference.player_path,['西城','东街','路口']);
  assert.deepEqual(payload.location_reference.occupied_paths,[['西城','东街','书铺']]);
  assert.match(payload.location_reference.guide,/完整层级.*不默认同场/);
  assert.deepEqual(payload.source_ranges.map(v=>Object.keys(v)),[['text']]);
  const body=JSON.stringify(wire.messages);
  assert.doesNotMatch(body,/OTHER_SAVE|PREVIOUS_LOCATION|PRIVATE_DESCRIPTION|PRIVATE_PLAYER|仅在名册出现|citation_ids|story_application_context/);
  for(const txt of ['保留局部设定原句。','按要求生成完整角色卡。','新角色在书铺。'])assert.ok(body.includes(txt),txt);
  const draft=await api('candidates/'+job.result.candidate_ids[0]);
  assert.deepEqual(draft.data.character.temporary.location.path,['西城','东街','书铺']);
  assert.equal((await api('stories/'+first.id)).revision,edited.revision);
  const other=await generate();
  assert.equal(other.status,'ready',other.error?.code);
  assert.equal(calls.length,2);
  assert.ok(!Object.hasOwn(calls[1].payload,'location_reference'));
  assert.doesNotMatch(JSON.stringify(calls[1].wire.messages),/西城|路口/);
});
