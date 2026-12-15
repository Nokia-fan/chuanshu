import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStoryContext } from '../../server/services/story-context.mjs';
import { resolvePossibilityToggles, applyPossibilityToggles } from '../../server/services/character-details.mjs';
import { applyIntimacyCount, intimacyForPlay } from '../../shared/domain/intimacy-turn-state.mjs';

test('explicit zero and the next partner are consistent without mutating past cards',()=>{
  const before={totalCount:0,partnerCounts:[{name:'旧对象',count:7}],sexualStatus:'有过经历'};
  const first=applyIntimacyCount(before,'卓然');
  assert.deepEqual(first,{totalCount:1,partnerCounts:[{name:'卓然',count:1}],sexualStatus:'有过经历'});
  assert.deepEqual(before.partnerCounts,[{name:'旧对象',count:7}]);
  assert.equal(before.totalCount,0);
  const manual={totalCount:7,partnerCounts:[],sexualStatus:'和前任交往时的经历'};
  assert.equal(applyIntimacyCount(manual,'卓然').sexualStatus,manual.sexualStatus);
  assert.deepEqual(intimacyForPlay({sexualStatus:'没有详述'}),{sexualStatus:'没有详述'});
});

for (const runtime of [true,false]) test('runtime and source-bound views agree on lifetime counts '+runtime,()=>{
  const chars=[
    {id:'one',fixed:{name:'甲'},variable:{intimacy:{totalCount:2,sexualStatus:'尚未建立相关记录',partnerCounts:[]}}},
    {id:'two',fixed:{name:'乙'},variable:{intimacy:{totalCount:0,sexualStatus:'有过经历',partnerCounts:[{name:'旧对象',count:8}]}}}
  ];
  const world={characters:chars,character_policy:runtime?'rumu-runtime-v2':'source_bound'};
  const original=structuredClone(world);
  const {context}=buildStoryContext({world,visibleCharacters:chars,cursor:{chapter_index:0,active_end:100}});
  assert.deepEqual(context.characters.map(x=>x.variable.intimacy.sexualStatus),['有过经历','未经历']);
  assert.deepEqual(context.characters[1].variable.intimacy.partnerCounts,[]);
  assert.deepEqual(world,original);
});

test('the same condition on multiple cards resolves only within its frozen turn and allowed characters',()=>{
  const chars=['one','two','hidden'].map(id=>({id,fixed:{name:id},variable:{
    possibilities:[{id:'same',condition:'听到钟声',enabled:false,prompt:'RESET_'+id}]}}));
  const world={characters:chars};
  const built=buildStoryContext({world,visibleCharacters:chars.slice(0,2),cursor:{chapter_index:0,active_end:100},numberPossibilities:true});
  assert.deepEqual(built.context.possibilities.map(x=>x.n),[1,2,3]);
  assert.ok(!built.serialized.includes('RESET_'));
  assert.ok(built.context.possibilities[2].character_id.startsWith('unseen_'));
  const allowed=new Set(['one','two']);
  const toggles=resolvePossibilityToggles([0,2,'2',{n:2},{n:1,character_id:'two'},{n:1,id:'different'},null,1.1,'x','01',3,4,{},true],built.possibilityRefs);
  world.characters.reverse();
  applyPossibilityToggles(world,toggles,allowed,'t1');
  applyPossibilityToggles(world,toggles,allowed,'t1');
  assert.deepEqual(world.characters.map(c=>c.variable.possibilities[0].enabled),[false,true,false]);
  const off=resolvePossibilityToggles([{character_id:'two',id:'same'}],built.possibilityRefs);
  applyPossibilityToggles(world,off,allowed,'t2');
  assert.ok(world.characters.every(c=>!c.variable.possibilities[0].enabled));
});
