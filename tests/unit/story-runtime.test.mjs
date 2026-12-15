import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAndApply } from '../../server/services/story-service.mjs';

const registry = [
  { id: 'loc-lab', path: ['Campus', 'Lab'] },
  { id: 'loc-station', path: ['Station', 'Platform'] },
];

function fixture() {
  const character = {
    id: 'char-a',
    fixed: { name: '阿青' },
    temporary: { effects: [{ id: 'scene-old', label: '在实验室内', durationType: 'scene', active: true }] },
    variable: {
      relationship: { affection: 4, trust: 1, familiarity: 8 },
      effects: [{ id: 'turn-old', label: '短暂疲惫', durationType: 'turns', remainingTurns: 2, active: true }],
      memories: [],
    },
    location: { locationId: 'loc-lab', path: ['Campus', 'Lab'] },
  };
  return {
    state: {
      cursor: { chapter_index: 0, active_end: 10 },
      world: {
        characters: [character], messages: [], events: [], turn: 0,
        player: { id: 'player', pose: {} },
        location: { locationId: 'loc-lab', path: ['Campus', 'Lab'] },
        locationRegistry: registry,
        spatialLinks: [],
        useSceneIds: true,
        sceneHistory: [],
        time: '2026-10-20T10:00:00.000Z', elapsed_minutes: 0,
      },
    },
    intent: { turn_id: 'turn-1', window_id: 'window-1', action: '去车站', source_text: '窗边摆着车票。', source_scene: { id: 'source-a', label: '第一章场景 1' }, visible_character_ids: ['char-a'], visible_event_ids: [] },
  };
}

function output(overrides = {}) {
  return {
    narrative: '我们离开校园，走向车站。',
    elapsedMinutes: 5,
    player: { behavior: '步行', pose: { upper: '自然', lower: '站立' } },
    world: { location: { locationId: 'loc-station', path: ['Station', 'Platform'] } },
    characterChanges: [], replies: [],
    spatialChanges: [{ character_id: 'char-a', action: 'move', location: { locationId: 'loc-station', path: ['Station', 'Platform'] } }],
    ...overrides,
  };
}

test('commits structured movement, advances only old effects, and records activity and location history', () => {
  const { state, intent } = fixture();
  const result = validateAndApply(output(), state, intent, 'story-1');
  const character = result.characters[0];
  assert.deepEqual(character.location.path, ['Station', 'Platform']);
  assert.equal(character.temporary.effects.find((effect) => effect.id === 'scene-old').active, false);
  assert.equal(character.variable.effects.find((effect) => effect.id === 'turn-old').remainingTurns, 1);
  assert.equal(result.player.location.locationId, 'loc-station');
  assert.equal(result.sceneHistory.at(-1).location.locationId, 'loc-station');
  assert.equal(result.time, '2026-10-20T10:05:00.000Z');
  assert.deepEqual(state.world.location.path, ['Campus', 'Lab'], 'input snapshot must remain unchanged');
});

test('runtime arrival expands a stable location tree and leaves rule-created entries marked for review', () => {
  const { state, intent } = fixture();
  state.world.character_policy = 'rumu-runtime-v2';
  state.world.locationRegistry = [
    { id: 'campus', name: 'Campus', kind: 'area', source: 'manual' },
    { id: 'lab', parentId: 'campus', name: 'Lab', kind: 'room', source: 'manual' },
  ];
  state.world.location = { locationId: 'lab', path: ['Campus', 'Lab'] };
  state.world.characters[0].location = { locationId: 'lab', path: ['Campus', 'Lab'] };
  const result = validateAndApply(output({
    world: { location: { path: ['Campus', 'Courtyard'] } },
    spatialChanges: [{ character_id: 'char-a', action: 'move', location: { path: ['Campus', 'Courtyard'] } }],
  }), state, intent, 'story-location-arrival');
  const courtyard = result.locationRegistry.find((entry) => entry.name === 'Courtyard');
  assert.ok(courtyard);
  assert.equal(courtyard.parentId, 'campus');
  assert.deepEqual(courtyard.path, ['Campus', 'Courtyard']);
  assert.equal(courtyard.source, 'story');
  assert.equal(courtyard.detailStatus, 'needs_review');
  assert.deepEqual(state.world.locationRegistry.map((entry) => entry.id), ['campus', 'lab'], 'the input snapshot remains unchanged');
});

test('applies bounded relationships and appends new effects without consuming their first turn', () => {
  const { state, intent } = fixture();
  const result = validateAndApply(output({
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
    characterChanges: [{
      id: 'char-a',
      relationshipDelta: { affection: 3, trust: 5, familiarity: -2 },
      temporary: { effects: [{ id: 'new-turn', label: '振作', durationType: 'turns', remainingTurns: 2, active: true }] },
      field_provenance: [{ path: 'temporary.effects', certainty: 'explicit', source_quote: '窗边摆着车票。' }],
    }],
  }), state, intent, 'story-1');
  const character = result.characters[0];
  assert.deepEqual(character.variable.relationship, { affection: 7, trust: 6, familiarity: 6 });
  assert.equal(character.temporary.effects.find((effect) => effect.id === 'new-turn').remainingTurns, 2);
  assert.equal(character.variable.effects.find((effect) => effect.id === 'turn-old').remainingTurns, 1);
});

test('physical conditions persist, report recovery and do not let deceased actors speak or walk', () => {
  const {state,intent}=fixture();
  intent.participating_character_ids=['char-a'];
  const play=(world,changes)=>validateAndApply(output({world:{},spatialChanges:[],...changes}),{...state,world},intent,'story-1');
  const effects=world=>Object.fromEntries(world.characters[0].temporary.effects.filter(effect=>effect.condition&&effect.active).map(effect=>[effect.condition,effect.label]));
  const first=play(state.world,{
    player:{conditionChanges:{ill:'感冒'}},
    characterChanges:[{id:'char-a',conditionChanges:{injured:'手臂擦伤',asleep:true,'魔力枯竭':'暂时无法施法'}}]
  });
  assert.deepEqual(effects(first),{injured:'受伤（手臂擦伤）',asleep:'睡眠','魔力枯竭':'魔力枯竭（暂时无法施法）'});
  assert.equal(first.player.effects[0].label,'生病（感冒）');
  const second=play(first,{characterChanges:[{id:'char-a',conditionChanges:{asleep:false,unconscious:true,'魔力枯竭':false}}]});
  assert.deepEqual(effects(second),{injured:'受伤（手臂擦伤）',unconscious:'失去意识'});
  assert.equal(second.messages.filter(m=>m.type==='state_changes').at(-1).state_changes.some(c=>c.item_id==='condition:asleep'&&c.after.active===false),true);
  const third=play(second,{characterChanges:[{id:'char-a',conditionChanges:{unconscious:false,dead:true}}]});
  assert.equal(effects(third).dead,'死亡');
  const fourth=play(third,{replies:[{id:'char-a',text:'模拟错误回答'}],spatialChanges:output().spatialChanges});
  assert.deepEqual(fourth.characters[0].location.path,third.characters[0].location.path);
  assert.equal(fourth.messages.some(message=>message.content==='模拟错误回答'),false);
  assert.equal(effects(fourth).dead,'死亡');
  assert.equal(fourth.player.effects[0].active,true);
  const revived=play(fourth,{player:{conditionChanges:{ill:false}},characterChanges:[{id:'char-a',conditionChanges:{dead:false,injured:false}}],replies:[{id:'char-a',text:'故事明确恢复了意识。'}]});
  assert.deepEqual(effects(revived),{});
  assert.equal(revived.player.effects[0].active,false);
  assert.equal(revived.messages.at(-2).type,'reply');
});

test('obedience supports large signed changes independently of other relationships',()=>{
  const {state,intent}=fixture();
  const play=(world,delta)=>validateAndApply(output({world:{},spatialChanges:[],characterChanges:[{id:'char-a',relationshipDelta:delta}]}),{...state,world},intent,'obedience');
  const first=play(state.world,{obedience:30,trust:30});
  assert.equal(first.characters[0].variable.relationship.obedience,30);
  assert.equal(first.characters[0].variable.relationship.trust,6);
  const second=play(first,{'服从':-48});
  assert.equal(second.characters[0].variable.relationship.obedience,-18);
  assert.equal(play(second,{obedience:150}).characters[0].variable.relationship.obedience,100);
  assert.equal(play(second,{obedience:-150}).characters[0].variable.relationship.obedience,-100);
});

test('preserves stay, makes none keep location, and limits remote participation to established references', () => {
  const { state, intent } = fixture();
  state.world.characters[0].sceneParticipation = { mode: 'local', marker: 'preserved' };
  intent.participating_character_ids = ['char-a'];
  const stayed = validateAndApply(output({
    world: {},
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  }), state, intent, 'story-1');
  assert.deepEqual(stayed.characters[0].sceneParticipation, { mode: 'local', marker: 'preserved' });

  const stopped = validateAndApply(output({
    world: {},
    spatialChanges: [{ character_id: 'char-a', action: 'none' }],
  }), state, intent, 'story-1');
  assert.deepEqual(stopped.characters[0].location, state.world.characters[0].location);
  assert.deepEqual(stopped.characters[0].sceneParticipation, { mode: 'none' });

  const remote=validateAndApply(output({
    world: {},
    spatialChanges: [{ character_id: 'char-a', action: 'remote' }],
  }),state,intent,'story-1');
  assert.deepEqual(remote.characters[0].sceneParticipation,state.world.characters[0].sceneParticipation);
});

test('unknown IDs and unusable movements cannot mutate the roster or prevent narration',()=>{
  const { state, intent } = fixture();
  assert.deepEqual(validateAndApply(output({spatialChanges:[]}),state,intent,'story-1').characters[0].location.path,['Campus','Lab']);
  const applied=validateAndApply(output({characterChanges:[{id:'future',temporary:{behavior:'等待'}}],spatialChanges:[{character_id:'future',action:'move',location:{path:['Station','Platform']}},{character_id:'char-a',action:'move',location:{path:['Unknown']}}]}),state,intent,'story-1');
  assert.equal(applied.characters.length,1);
  assert.equal(applied.turn,1);
  assert.deepEqual(applied.characters[0].location.path,['Campus','Lab']);
  assert.equal(applied.characters[0].temporary.behavior,undefined);
  assert.deepEqual(state.world.characters[0].location.path, ['Campus', 'Lab']);
});

test('commits scene transitions and records the previous scene as completed history', () => {
  const { state, intent } = fixture();
  state.world.scene = { id: 'scene-a', title: '实验室', summary: '等待离开', goal: '前往车站', phase: 'active' };
  const result = validateAndApply(output({
    sceneProgression: { action: 'transition', title: '站台', summary: '列车即将到站', goal: '找到入口', tension: '時間有限' },
  }), state, intent, 'story-1');
  assert.equal(result.scene.title, '站台');
  assert.equal(result.scene.summary, '列车即将到站');
  assert.equal(result.scene.source_scene_id, 'source-a');
  assert.equal(result.roleplaySceneHistory.length, 1);
  assert.equal(result.roleplaySceneHistory[0].title, '实验室');
  assert.equal(result.roleplaySceneHistory[0].completedTurn, 1);
});

test('creates evidence-bound temporary NPCs and resolves their aliases for replies and movement', () => {
  const { state, intent } = fixture();
  intent.action = '请店员过来帮忙';
  const result = validateAndApply(output({
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }, { character_id: 'npc_counter', action: 'stay' }],
    npcChanges: [{ op: 'create', alias: 'npc_counter', name: '林店员', role: '书店店员', description: '熟悉旧书和票据', evidence: { action_quote: '请店员过来' } }],
    replies: [{ id: 'npc_counter', text: '我来看看这张票。' }],
  }), state, intent, 'story-1');
  const npc = result.characters.find((character) => character.fixed?.name === '林店员');
  assert.ok(npc);
  assert.match(npc.id, /^npc_/u);
  assert.equal(npc.temporaryNpc.status, 'active');
  assert.equal(npc.temporaryNpc.remainingTurns, 5);
  assert.deepEqual(npc.location,result.location);
  const returnToLab=output({world:{location:state.world.location},spatialChanges:[]});
  const departure=validateAndApply(returnToLab,{...state,world:result},{...intent,action:'我回到实验室',visible_character_ids:['char-a',npc.id]},'story-1');
  assert.equal(departure.characters.find(c=>c.id===npc.id).temporaryNpc.remainingTurns,5);
  let departed=departure;
  for(let turn=0;turn<5;turn++){
    departed=validateAndApply(output({world:{},spatialChanges:[]}),{...state,world:departed},
      {...intent,action:'我整理房间',visible_character_ids:['char-a']},'story-1');
  }
  assert.ok(!departed.characters.some(c=>c.id===npc.id));
  const past=departed.messages.find(m=>m.retired_speaker_id===npc.id);
  assert.equal(past.display_name,'林店员');
  assert.equal(past.content,'我来看看这张票。');
  assert.equal(past.speaker_id,undefined);
  assert.equal(npc.temporaryNpc.provenance.action_quote, '请店员过来');
  assert.equal(result.messages.find((message) => message.type === 'reply')?.character_id, npc.id);
  assert.equal(state.world.characters.length, 1, 'the source snapshot must remain immutable');
});

test('omitted and blank replies are ignored and consecutive lines by the same speaker are combined',()=>{
  const { state, intent } = fixture();
  intent.action = '我问阿青，接下来准备怎么做？';
  intent.participating_character_ids = ['char-a'];
  const turn = output({ world: {}, spatialChanges: [{ character_id: 'char-a', action: 'stay' }] });
  assert.equal(validateAndApply(turn,state,intent,'story-1').messages.some(x=>x.type==='reply'),false);

  const omittedUnchangedArrays = { ...turn };
  delete omittedUnchangedArrays.characterChanges;
  delete omittedUnchangedArrays.replies;
  assert.equal(validateAndApply(omittedUnchangedArrays,state,intent,'story-1').messages.some(x=>x.type==='reply'),false);

  const empty=validateAndApply(output({
    world: {},
    replies: [{ id: 'char-a', text: '   ' }],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  }),state,intent,'story-1');
  assert.ok(!empty.messages.some(x=>x.type==='reply'));

  const spoken=validateAndApply(output({
    world: {},
    replies: [{ id: 'char-a', text: '我会先确认现场。' }, { id: 'char-a', text: '随后再行动。' }, {name:'阿青', text:'随后再行动。'}],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  }), state, intent, 'story-1');
  assert.deepEqual(spoken.messages.filter(m=>m.type==='reply').map(m=>m.content),['我会先确认现场。\n随后再行动。']);

  const result = validateAndApply(output({
    world: {},
    replies: [{ id: 'char-a', text: '我会先确认现场。' }],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  }), state, intent, 'story-1');
  assert.equal(result.messages.filter((message) => message.type === 'reply' && message.turn_id === intent.turn_id).length, 1);
  assert.equal(result.messages.find((message) => message.type === 'reply')?.speaker_id, 'char-a');
});

test('does not require a reply when the action only mentions a participating character', () => {
  const { state, intent } = fixture();
  intent.action = '我看向阿青，继续走向车站。';
  intent.participating_character_ids = ['char-a'];
  const result = validateAndApply(output({ world: {}, spatialChanges: [{ character_id: 'char-a', action: 'stay' }] }), state, intent, 'story-1');
  assert.equal(result.messages.filter((message) => message.type === 'reply' && message.turn_id === intent.turn_id).length, 0);
});

test('distinguishes bound player character from addressed target character', () => {
  const { state, intent } = fixture();
  state.world.characters.push({
    id: 'char-player',
    fixed: { name: '张伟' },
    temporary: {},
    variable: { clothing: {} },
    location: { locationId: 'loc-lab', path: ['Campus', 'Lab'] },
  });
  state.world.player.character_id = 'char-player';
  intent.participating_character_ids = ['char-a', 'char-player'];

  // Asking player-bound character does NOT require an NPC reply
  intent.action = '我问张伟，今天感觉如何？';
  const playerTurn = output({
    world: {},
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  });
  const playerResult = validateAndApply(playerTurn, state, intent, 'story-1');
  assert.equal(playerResult.messages.filter((m) => m.type === 'reply').length, 0);

  // An invalid second speaker does not silence the first.
  intent.action = '我问阿青，接下来准备怎么做？';
  const mixed=validateAndApply(output({
    world: {},
    replies: [
      { id: 'char-a', text: '我会先确认现场。' },
      { id: 'char-player', text: '我是玩家扮演的角色，我也来说一句。' },
    ],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  }),state,intent,'story-1');
  assert.deepEqual(mixed.messages.filter(x=>x.type==='reply').map(x=>x.speaker_id),['char-a']);

  // A reply written for the player is still invalid.
  const playerOnly=validateAndApply(output({
    world: {},
    replies: [{ id: 'char-player', text: '我是玩家扮演的角色，我来回答。' }],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  }),state,intent,'story-1');
  assert.ok(!playerOnly.messages.some(x=>x.type==='reply'));

  assert.equal(validateAndApply(output({world:{},replies:[],spatialChanges:[]}),state,intent,'story-1').messages.some(x=>x.type==='reply'),false);

  // Correct target reply succeeds while preserving player identity
  const targetResult = validateAndApply(output({
    world: {},
    replies: [{ id: 'char-a', text: '我会先确认现场。' }],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  }), state, intent, 'story-1');
  assert.equal(targetResult.messages.find((m) => m.type === 'reply')?.speaker_id, 'char-a');
});

test('a false source quote cannot become character evidence or block a valid narrative',()=>{
  const { state, intent } = fixture();
  intent.source_text = '窗边摆着车票。';
  intent.action = '我拿起车票。';
  intent.participating_character_ids = ['char-a'];
  const outOfScopeTurn = output({
    world: {},
    characterChanges: [{
      id: 'char-a',
      variable: { attitude: '警惕' },
      field_provenance: [{
        path: 'variable.attitude',
        certainty: 'explicit',
        source_quote: '这段文字完全不在原文中也不在行动中',
      }],
    }],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
  });
  const result=validateAndApply(outOfScopeTurn,state,intent,'story-1');
  assert.equal(result.characters[0].variable.attitude,undefined);
  assert.equal(result.turn,1);
  assert.equal(state.world.characters[0].variable.attitude, undefined);
  assert.equal(state.world.turn, 0);
});

test('unsupported NPC evidence and regressive event changes leave committed facts alone',()=>{
  const { state, intent } = fixture();
  intent.visible_event_ids = ['event-1'];
  state.world.events = [{ id: 'event-1', status: 'completed', title: '已完成事件' }];
  const withNpc=validateAndApply(output({
    npcChanges: [{ op: 'create', alias: 'npc_new', name: '陌生人', role: '陌生人', description: '', evidence: { action_quote: '未来没有出现的引句' } }],
  }),state,intent,'story-1');
  assert.equal(withNpc.characters.length,1);
  assert.ok(!JSON.stringify(withNpc).includes('未来没有出现'));
  const withEvent=validateAndApply(output({
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
    eventChanges: [{ id: 'event-1', status: 'active' }],
  }),state,intent,'story-1');
  assert.equal(withEvent.events[0].status,'completed');
  assert.equal(withEvent.turn,1);
  assert.equal(state.world.events[0].status, 'completed');
});

test('runtime policy commits branch facts as durable world memories',()=>{
  const {state,intent}=fixture();intent.character_policy='rumu-runtime-v2';intent.source_range={chapter_index:0,end:10};intent.document_revision='source-v1';intent.branch_id='branch-a';
  const world=validateAndApply(output({worldMemoryAdditions:['阿青已被玩家救下，仍然活着。']}),state,intent,'story-1');
  assert.equal(world.memories[0].text,'阿青已被玩家救下，仍然活着。');assert.equal(world.memories[0].origin,'turn');assert.equal(world.memories[0].branch_id,'branch-a');
});
test('runtime periodic refresh preserves unchanged dynamics and clothing',()=>{
  const {state,intent}=fixture();intent.character_policy='rumu-runtime-v2';intent.source_range={chapter_index:0,end:10};intent.branch_id='branch-a';intent.refresh_character_ids=['char-a'];
  state.world.characters[0].variable.clothing={top:'白衬衫',shoes:'黑皮鞋'};
  assert.deepEqual(validateAndApply(output(),state,intent,'story-1').characters[0].variable.clothing,state.world.characters[0].variable.clothing);
  const paths=['temporary.behavior','temporary.expression','temporary.psychology','temporary.pose.upper','temporary.pose.lower','variable.attitude'];
  const change={id:'char-a',temporary:{behavior:'走向车站',expression:'平静',expressionKey:'neutral',psychology:'准备出发',pose:{upper:'手臂放松',lower:'步行'}},variable:{attitude:'愿意同行'},field_provenance:paths.map((path)=>({path,certainty:'inferred',rationale:'根据本轮明确的前往车站行动补足动态。',action_quote:intent.action}))};
  const world=validateAndApply(output({characterChanges:[change]}),state,intent,'story-1');
  assert.equal(world.characters[0].temporary.behavior,'走向车站');assert.deepEqual(world.characters[0].variable.clothing,{top:'白衬衫',shoes:'黑皮鞋'});assert.equal(world.characters[0].extra.chuanshu.last_dynamic_refresh_turn,1);
});

test('dynamic fields in existing stories can omit provenance and receive server-side turn observations',()=>{
  const {state,intent}=fixture();intent.branch_id='branch-a';
  const world=validateAndApply(output({world:{},spatialChanges:[{character_id:'char-a',action:'stay'}],characterChanges:[{
    id:'char-a',temporary:{behavior:'停下脚步',expression:'平静',psychology:'留意周围',pose:{upper:'肩膀放松',lower:'站立'}},variable:{attitude:'愿意交谈'},field_provenance:[{path:'temporary.behavior',certainty:'inferred',rationale:'根据本轮行动更新当前行为。'}]
  }]}),state,intent,'story-1');
  const observations=world.characters[0].extra.chuanshu.character_state.observations;
  for(const path of ['temporary.behavior','temporary.expression','temporary.psychology','temporary.pose.upper','temporary.pose.lower','variable.attitude']){
    const observation=observations.find((item)=>item.field===path);
    assert.equal(observation.certainty,'inferred');
    assert.deepEqual(observation.evidence_refs,[`turn_event:${intent.turn_id}`]);
    assert.equal(observation.branch_id,'branch-a');
  }
});

test('runtime location and clothing auto-infer provenance without failing turn, and legacy mode still requires direct provenance',()=>{
  const {state,intent}=fixture();intent.character_policy='rumu-runtime-v2';
  const runtimeLocApplied=validateAndApply(output({world:{},spatialChanges:[{character_id:'char-a',action:'stay'}],characterChanges:[{
    id:'char-a',temporary:{location:{locationId:'loc-station',path:['Station','Platform']}}
  }]}),state,intent,'story-1');
  const locObs=runtimeLocApplied.characters[0].extra.chuanshu.character_state.observations.find((item)=>item.field==='temporary.location');
  assert.deepEqual(runtimeLocApplied.characters[0].location.path,['Station','Platform']);
  assert.equal(locObs.certainty,'inferred');
  assert.deepEqual(locObs.evidence_refs,[`turn_event:${intent.turn_id}`]);

  const runtimeApplied=validateAndApply(output({world:{},spatialChanges:[{character_id:'char-a',action:'stay'}],characterChanges:[{
    id:'char-a',variable:{clothing:{top:'蓝色外套'}}
  }]}),state,intent,'story-1');
  const clothingObs=runtimeApplied.characters[0].extra.chuanshu.character_state.observations.find((item)=>item.field==='variable.clothing.top');
  assert.equal(clothingObs.certainty,'inferred');
  assert.deepEqual(clothingObs.evidence_refs,[`turn_event:${intent.turn_id}`]);

  const {state:legacyState,intent:legacyIntent}=fixture();legacyIntent.character_policy='source-bound';
  const noMove=validateAndApply(output({world:{},spatialChanges:[{character_id:'char-a',action:'stay'}],characterChanges:[{
    id:'char-a',temporary:{location:{locationId:'loc-station',path:['Station','Platform']}}
  }]}),legacyState,legacyIntent,'story-1');
  assert.deepEqual(noMove.characters[0].location,legacyState.world.characters[0].location);
  const noClothing=validateAndApply(output({world:{},spatialChanges:[{character_id:'char-a',action:'stay'}],characterChanges:[{
    id:'char-a',variable:{clothing:{top:'蓝色外套'}}
  }]}),legacyState,legacyIntent,'story-1');
  assert.deepEqual(noClothing.characters[0].variable.clothing,legacyState.world.characters[0].variable.clothing);
});

test('legacy story turns attach turn-scoped inference to dynamic fields without provenance',()=>{
  const {state,intent}=fixture();
  const world=validateAndApply(output({world:{},spatialChanges:[{character_id:'char-a',action:'stay'}],characterChanges:[{
    id:'char-a',temporary:{behavior:'停下脚步'}
  }]}),state,intent,'story-1');
  const observation=world.characters[0].extra.chuanshu.character_state.observations.find((item)=>item.field==='temporary.behavior');
  assert.equal(observation.certainty,'inferred');
  assert.deepEqual(observation.evidence_refs,[`turn_event:${intent.turn_id}`]);
});

test('runtime turns accept temporary NPCs with missing or inexact quotes without failing npc_evidence_required', () => {
  const { state, intent } = fixture();
  intent.character_policy = 'rumu-runtime-v2';
  intent.session_id = 'session-runtime-npc';
  const applied = validateAndApply(output({
    npcChanges: [{ op: 'create', alias: 'npc_vendor', name: '茶摊小贩', role: '小贩', description: '路边卖茶的老人', evidence: { action_quote: '未严格匹配原句的台词' } }],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }, { character_id: 'npc_vendor', action: 'stay' }],
  }), state, intent, 'story-1');
  const npc = applied.characters.find((c) => c.fixed?.name === '茶摊小贩');
  assert.ok(npc, 'temporary NPC was created successfully');
  assert.equal(npc.temporaryNpc?.status, 'active');
  assert.ok(npc.temporaryNpc?.provenance?.action_quote || npc.temporaryNpc?.provenance?.source_quote, 'provenance has been populated');
});


import { buildStoryContext } from '../../server/services/story-context.mjs';
test('temporary NPCs reuse an unambiguous name for new details, without duplicating them',()=>{
  const {state,intent}=fixture();
  intent.action='我向值班员问路，他戴着银框眼镜，个子很高。';
  const npcChanges=[{op:'create',alias:'npc_clerk',name:'值班员',expression:'neutral',evidence:{action_quote:'值班员'}},
    {op:'update',name:'值班员',appearance:'银框眼镜',body:'个子很高',evidence:{action_quote:'他戴着银框眼镜，个子很高'}}];
  const world=validateAndApply(output({world:{},spatialChanges:[],npcChanges,characterChanges:[{id:'npc_clerk',temporary:{expression:'neutral'}}]}),state,intent,'story-1');
  const npcs=world.characters.filter(c=>c.temporaryNpc);
  assert.equal(npcs.length,1);
  assert.equal(npcs[0].fixed.appearance,'银框眼镜');
  assert.equal(npcs[0].fixed.body,'个子很高');
  assert.equal(npcs[0].temporary.expression,'神色平静');
});

test('walk-on cast supports sparse updates and pinning, then leaves both prompt and scene on expiry',()=>{
  const {state,intent}=fixture();
  intent.action='请路人指路';
  const run=(npcChanges,fields={})=>{
    intent.visible_character_ids=state.world.characters.filter(c=>c.present!==false).map(c=>c.id);
    state.world=validateAndApply(output({world:{},spatialChanges:[],npcChanges,...fields}),state,intent,'story-1');
  };
  const context=()=>buildStoryContext({world:state.world,cursor:state.cursor,visibleCharacters:state.world.characters}).context;
  run([{op:'create',name:'老王',behavior:'抬手',expression:'微笑',evidence:{action_quote:'请路人'}}]);
  const id=state.world.characters.at(-1).id;
  assert.equal(context().scene_npcs[0].expression,'微笑');
  assert.ok(!context().characters.some(c=>c.id===id));
  intent.source_text='老王高瘦，面容清秀。';
  run([{op:'update',id,appearance:'面容清秀',body:'高瘦',evidence:{source_quote:'老王高瘦'}}]);
  assert.equal(context().scene_npcs[0].body,'高瘦');
  assert.equal(context().scene_npcs[0].behavior,'抬手');
  state.world.characters.at(-1).temporaryNpc.pinned=true;
  for(let i=0;i<6;i++)run([{op:'dismiss',id}]);
  assert.equal(context().characters.find(c=>c.id===id).fixed.appearance,'面容清秀');
  assert.equal(context().scene_npcs,undefined);
  state.world.characters.at(-1).temporaryNpc.pinned=false;
  intent.action='我接着问怎么走。';
  for(let i=0;i<7;i++)run([{op:'dismiss',id}],{replies:[{id,text:'沿这条路就能到。'}],spatialChanges:[{character_id:id,action:'none'}]});
  assert.equal(context().scene_npcs[0].id,id);
  assert.equal(state.world.characters.at(-1).temporaryNpc.remainingTurns,5);
  intent.action='我向前走去。';
  run([],{spatialChanges:[{character_id:id,action:'none'}]});
  assert.equal(state.world.characters.at(-1).temporaryNpc.remainingTurns,5);
  assert.equal(context().scene_npcs,undefined);
  for(let i=0;i<4;i++)run([]);
  assert.equal(state.world.characters.at(-1).temporaryNpc.remainingTurns,1);
  run([]);
  assert.equal(state.world.characters.length,1);
  assert.equal(context().scene_npcs,undefined);
});

import { rememberPlaces, placeContext } from '../../server/services/place-memory.mjs';

test('visited places expire on committed turns only, with distinct paths, pin, disable and resume',()=>{
  const {state,intent}=fixture();
  state.world.character_policy='rumu-runtime-v2';
  state.world.locationRegistry=[{id:'campus',name:'Campus',source:'manual'},{id:'loc-lab',parentId:'campus',name:'Lab',source:'manual'}];
  function step(path,description){
    state.world=validateAndApply(output({world:path?{location:{path,description}}:{},spatialChanges:[]}),state,intent,'places');
    return state.world.placeMemory.entries;
  }
  const first=step(['Campus','Hall'],'蓝色长椅。').find(x=>x.path.at(-1)==='Hall');
  assert.equal(first.description,'蓝色长椅。');
  assert.doesNotMatch(JSON.stringify([state.world.location,state.world.player.location,state.world.sceneHistory]),/蓝色长椅/);
  assert.equal(state.world.placeMemory.retentionTurns,10);
  rememberPlaces(state.world,{patch:{retentionTurns:2,id:first.id,favorite:true}});
  const second=step(['City','Hall'],'玻璃门。').find(x=>x.path[0]==='City');
  assert.notEqual(first.id,second.id);
  assert.equal(step().find(x=>x.id===first.id).favorite,true);
  assert.equal(placeContext(state.world).filter(x=>x.description==='蓝色长椅。').length,1);
  rememberPlaces(state.world,{patch:{enabled:false}});
  assert.ok(!JSON.stringify(placeContext(state.world)).includes('玻璃门'));
  step(['City','Park']);
  assert.equal(step().find(x=>x.id===second.id).awayTurns,0);
  assert.ok(!state.world.placeMemory.entries.some(x=>x.path.at(-1)==='Park'));
  rememberPlaces(state.world,{patch:{enabled:true}});
  assert.equal(step(['Campus','Hall']).find(x=>x.id===first.id).description,'蓝色长椅。');
  assert.ok(!step().some(x=>x.id===second.id));
  assert.ok(!state.world.locationRegistry.some(x=>x.id===second.locationId));
  assert.ok(state.world.locationRegistry.some(x=>x.id==='loc-lab'));
  rememberPlaces(state.world,{patch:{id:first.id,favorite:false}});
  assert.equal(step(['Campus','Lab']).find(x=>x.id===first.id).awayTurns,1);
  assert.equal(step(['Campus','Hall']).find(x=>x.id===first.id).awayTurns,0);
  step(['Campus','Lab']);
  assert.ok(!step().some(x=>x.id===first.id));
});

test('expired visits leave referenced locations intact and omit memory metadata from context',()=>{
  const {state,intent}=fixture();
  state.world.character_policy='rumu-runtime-v2';
  state.world.locationRegistry=[];
  state.world.placeMemory={enabled:true,retentionTurns:1,entries:[]};
  const location={path:['临时展厅'],description:'落地窗。'};
  state.world=validateAndApply(output({world:{location},spatialChanges:[{character_id:'char-a',action:'move',location}]}),state,intent,'places');
  assert.doesNotMatch(JSON.stringify(placeContext(state.world)),/awayTurns|lastVisitedTurn|favorite/);
  const next=validateAndApply(output({world:{location:{path:['另一展厅']}},spatialChanges:[]}),state,intent,'places');
  assert.equal(next.placeMemory.entries.length,1);
  assert.ok(next.locationRegistry.some(x=>x.name==='临时展厅'));
  assert.doesNotMatch(JSON.stringify(placeContext(next)),/落地窗/);
});

test('relationships change independently through conversation, betrayal and uneventful turns',()=>{
  const {state,intent}=fixture();
  state.world.character_policy='rumu-runtime-v2';
  const play=(action,change)=>{
    intent.action=action;
    intent.turn_id='rel-'+state.world.turn;
    state.world=validateAndApply(output({narrative:action,world:{},spatialChanges:[],characterChanges:change?[{character_id:'char-a',...change}]:[]}),state,intent,'rel');
    return state.world.characters[0].variable.relationship;
  };
  assert.deepEqual(play('我们交换了各自的工作经历。',{variable:{relationshipDelta:{familiarity:'+1'}}}),{affection:4,trust:1,familiarity:9});
  assert.deepEqual(play('我依约把他托付的车票还给他。',{variable:{relationship:{trust:1,affection:'6'}},relationshipDelta:{trust:3}}),{affection:6,trust:4,familiarity:9});
  assert.deepEqual(play('他发现我把他的隐私告诉了别人。',{relationship_delta:{好感度:'-2',信任:-3,熟悉度:1},variable:{relationship:{trust:4}}}),{affection:4,trust:1,familiarity:10});
  assert.deepEqual(play('我们点头寒暄。'),{affection:4,trust:1,familiarity:10});
  assert.deepEqual(play('等车。',{relationshipDelta:{trust:null,affection:'',familiarity:false}}),{affection:4,trust:1,familiarity:10});
  const updates=state.world.messages.flatMap(m=>m.state_changes||[]).filter(c=>c.path==='variable.relationship');
  assert.equal(updates.length,3);
  assert.equal(updates.at(-1).before.trust,4);
  assert.equal(updates.at(-1).after.trust,1);
});

test('relationship patches preserve manual field locks, metric bounds and custom scores',()=>{
  const {state,intent}=fixture();
  const c=state.world.characters[0];
  c.variable.relationship.extraScore=17;
  c.extra={chuanshu:{field_locks:{'variable.relationship.affection':{locked:true}}}};
  const changes=[{id:'char-a',relationshipDelta:{trust:-3,affection:4,familiarity:99},variable:{relationship:{affection:53}}}];
  const result=validateAndApply(output({characterChanges:changes}),state,intent,'rel');
  assert.deepEqual(result.characters[0].variable.relationship,{affection:4,trust:0,familiarity:13,extraScore:17});
});

test('player moves use player.location, a player spatial row, or an explicit transition, then survive another turn',()=>{
  const location={path:['Station','Platform'],description:'两排候车椅。'};
  for(const patch of [
    {player:{location}},
    {spatialChanges:[{character_id:'player',action:'move',location}]},
    {sceneProgression:{action:'transition',title:'站台',location}},
    {player:{location:{...location,locationId:'loc-lab'}}}
  ]){
    const {state,intent}=fixture();
    state.world.character_policy='rumu-runtime-v2';
    const world=validateAndApply(output({world:{},spatialChanges:[],...patch}),state,intent,'move');
    assert.deepEqual(world.location.path,location.path);
    assert.deepEqual(world.player.location,world.location);
    assert.deepEqual(world.sceneHistory.at(-1).location.path,location.path);
    assert.equal(world.placeMemory.entries.find(x=>x.awayTurns===0).description,location.description);
    const after=validateAndApply(output({world:{},spatialChanges:[],narrative:'等车。'}),{...state,world},intent,'move');
    assert.deepEqual(after.player.location.path,location.path);
    assert.deepEqual(after.location.path,location.path);
    assert.equal(after.sceneHistory.length,1);
  }
});

test('party travel moves the player and arrivals, independent departures and explicit stays leave the player behind',()=>{
  for(const kind of ['withPlayer','narrated','npc-only','stay','separate destinations']){
    const {state,intent}=fixture();
    state.world.character_policy='rumu-runtime-v2';
    state.world.characters.push({...structuredClone(state.world.characters[0]),id:'char-b',fixed:{name:'小乙'}});
    intent.visible_character_ids.push('char-b');
    intent.action=kind==='npc-only'?'我留在原地，让阿青去候车室。':'我和阿青一起去候车室。';
    const location={path:['北站','候车室'],description:'门边有一张木凳。'};
    const spatialChanges=[{character_id:'char-a',action:'move',location,withPlayer:kind==='withPlayer'}];
    if(kind==='stay')spatialChanges.push({character_id:'player',action:'stay'});
    if(kind==='separate destinations')spatialChanges.push({character_id:'char-b',action:'move',location:{path:['大街']}});
    const world=validateAndApply(output({world:{},spatialChanges,narrative:kind==='withPlayer'?'车快来了。':'我们一起走进候车室。'}),state,intent,'move');
    assert.deepEqual(world.characters[0].location.path,location.path);
    const followed=kind==='withPlayer'||kind==='narrated';
    assert.deepEqual(world.location.path,followed?location.path:state.world.location.path,kind);
    assert.deepEqual(world.player.location.path,world.location.path);
    assert.equal(world.characters[0].sceneParticipation.mode,followed?'local':'none');
    if(followed)assert.equal(world.placeMemory.entries.find(x=>x.awayTurns===0).description,location.description);
  }
});

test('bound player movement updates world, player and both character positions before synchronizing companions',()=>{
  const {state,intent}=fixture();
  state.world.character_policy='rumu-runtime-v2';
  state.world.player.character_id='char-a';
  state.world.characters.push({...structuredClone(state.world.characters[0]),id:'char-b',fixed:{name:'小乙'}});
  intent.participating_character_ids=['char-b'];
  const location={path:['北站','站台']};
  const spatialChanges=['char-a','char-b'].map(character_id=>({character_id,action:'move',location}));
  const world=validateAndApply(output({world:{},spatialChanges}),state,intent,'move');
  for(const value of [world.location,world.player.location,...world.characters.flatMap(c=>[c.location,c.temporary.location])])
    assert.deepEqual(value.path,location.path);
  assert.ok(world.characters.every(c=>c.sceneParticipation.mode==='local'));
});

test('split roleplay rows combine independent fields without doubling relationship, memory or spatial updates',()=>{
  const {state,intent}=fixture();
  const world=validateAndApply(output({
    characterChanges:[
      {id:'char-a',temporary:{behavior:'翻开笔记',pose:{upper:'抬头'}},relationshipDelta:{affection:2},memoryAdditions:['得到车票']},
      {id:'阿青',temporary:{expression:'微笑',pose:{lower:'站立'}},relationshipDelta:{affection:2,trust:1},memoryAdditions:[{text:'得到车票'},'约好归还']},
      {id:'char-a',temporary:{behavior:'合上笔记'},variable:{attitude:'感谢'}},
      {id:'future',relationshipDelta:{affection:5}}
    ],
    spatialChanges:[
      {character_id:'char-a',action:'stay'},
      {character_id:'阿青',action:'move',location:{locationId:'loc-station',path:['Station','Platform']}},
      {character_id:'char-a',action:'move'}
    ]
  }),state,intent,'story-1');
  const c=world.characters[0];
  assert.equal(world.characters.length,1);
  assert.equal(c.temporary.behavior,'合上笔记');
  assert.equal(c.temporary.expression,'微笑');
  assert.equal(c.temporary.pose.upper,'抬头');
  assert.equal(c.temporary.pose.lower,'站立');
  assert.deepEqual(c.variable.relationship,{affection:6,trust:2,familiarity:8});
  assert.deepEqual(c.variable.memories.map(m=>m.text),['得到车票','约好归还']);
  assert.equal(c.location.locationId,'loc-station');
  assert.equal(world.turn,1);
});
test('dialogue alternates in authored order and a non-arriving character cannot reply twice from elsewhere',()=>{
  const {state,intent}=fixture();
  state.world.characters.push({...structuredClone(state.world.characters[0]),id:'b',fixed:{name:'乙'}});
  intent.visible_character_ids.push('b');
  const replies=[{id:'char-a',text:'你来吗？'},{id:'b',text:'马上。'},{character_id:'char-a',text:'好。'}];
  const spoken=intent=>validateAndApply(output({world:{},replies,spatialChanges:[]}),state,intent,'story').messages.filter(x=>x.type==='reply').map(x=>x.content);
  assert.deepEqual(spoken(intent),['你来吗？','马上。','好。']);
  state.world.characters[0].location={locationId:'loc-station',path:['Station','Platform']};
  assert.deepEqual(spoken({...intent,arrival_character_ids:['char-a'],participating_character_ids:['b']}),['马上。']);
});

test('walk-ons keep sparse clothes and poses, distinguish explicit removal from unknown and respect locks',()=>{
  const {state,intent}=fixture();
  state.world.character_policy='rumu-runtime-v2';
  intent.action='我在实验室请值班员换好鞋袜再进门。';
  const run=(npcChanges,characterChanges=[])=>{
    intent.visible_character_ids=state.world.characters.map(c=>c.id);
    intent.turn_id='wear-'+state.world.turn;
    state.world=validateAndApply(output({world:{},spatialChanges:[],npcChanges,characterChanges}),state,intent,'walk-on-wardrobe');
  };
  const view=()=>buildStoryContext({world:state.world,cursor:state.cursor,visibleCharacters:state.world.characters}).context;
  const evidence={action_quote:'值班员'};
  run([{op:'create',name:'值班员',alias:'npc_clerk',pose:{lower:'坐在矮凳上'},clothing:{socks:'过踝棉袜',shoes:'皮鞋'},evidence}]);
  const id=state.world.characters.at(-1).id;
  assert.deepEqual(view().scene_npcs[0].clothing,{socks:'过踝棉袜',shoes:'皮鞋'});
  assert.deepEqual(view().scene_npcs[0].pose,{lower:'坐在矮凳上'});
  run([{op:'update',id,clothing:{socks:'无',shoes:null},pose:{lower:'站起'},evidence}]);
  assert.deepEqual(state.world.characters.at(-1).variable.clothing,{socks:'',shoes:''});
  assert.deepEqual(view().scene_npcs[0].clothing,{socks:'无',shoes:'无'});
  assert.equal(view().scene_npcs[0].pose.lower,'站起');
  run([]);
  assert.deepEqual(view().scene_npcs[0].clothing,{socks:'无',shoes:'无'});
  const actor=state.world.characters.at(-1);
  ((actor.extra??={}).chuanshu??={}).field_locks={'variable.clothing.shoes':{locked:true,origin:'user'}};
  run([{op:'update',id,variable:{clothing:{shoes:'布鞋',socks:'过踝棉袜'}},evidence}]);
  assert.deepEqual(view().scene_npcs[0].clothing,{socks:'过踝棉袜',shoes:'无'});
  run([],[{id,variable:{clothing:{socks:null}}}]);
  assert.deepEqual(view().scene_npcs[0].clothing,{socks:'无',shoes:'无'});
  state.world.characters.at(-1).temporaryNpc.pinned=true;
  const pinned=view().characters.find(c=>c.id===id);
  assert.equal(pinned.temporaryNpc,true);
  assert.deepEqual(pinned.variable.clothing,{socks:'无',shoes:'无'});
});

test('only the outgoing view marks removed items for player and roster without altering legacy text',()=>{
  const {state}=fixture(),world=state.world,actor=world.characters[0];
  world.character_policy='rumu-runtime-v2';
  world.player.clothing={outerwear:'',shoes:'帆布鞋'};
  actor.variable.clothing={other:null,socks:'',top:'无袖衫'};
  const view=()=>buildStoryContext({world,cursor:state.cursor,visibleCharacters:world.characters}).context;
  assert.deepEqual(view().player.clothing,{outerwear:'无',shoes:'帆布鞋'});
  assert.deepEqual(view().characters[0].variable.clothing,{other:'无',socks:'无',top:'无袖衫'});
  assert.equal(actor.variable.clothing.socks,'');
  assert.equal(world.player.clothing.outerwear,'');
  actor.variable.clothing='白衬衫配西裤';
  assert.equal(view().characters[0].variable.clothing,'白衬衫配西裤');
});

test('旧表情兼容、中文优先，清空值与锁定保留，临时角色适用同一规则',async()=>{
  const {describeExpression}=await import('../../shared/domain/character-profile-contract.mjs');
  const {activeCharacterForPrompt}=await import('../../server/services/story-context.mjs');
  const examples={varied:'神色几经变化',hungry:'面露饥色',sigh:'轻轻叹了口气',happy:'眉眼带笑',worried:'眉间透着担忧',
    angry:'面露怒色',neutral:'神色平静',surprised:'面露惊讶',sad:'神色黯然'};
  for(const [tag,zh] of Object.entries(examples)){
    const temporary=Object.freeze({expression:tag,expressionKey:tag});
    assert.equal(describeExpression({expression:' ['+tag.toUpperCase()+'] '}),zh);
    assert.equal(describeExpression({expressionKey:tag}),zh);
    assert.deepEqual(activeCharacterForPrompt({temporary}).temporary,{expression:zh});
    assert.equal(temporary.expression,tag);
    const {state,intent}=fixture();
    const result=validateAndApply(output({characterChanges:[{id:'char-a',temporary}]}),state,intent,'story-1');
    assert.equal(result.characters[0].temporary.expression,zh);
  }
  assert.equal(describeExpression({expression:'',expressionKey:'neutral'}),'');
  assert.equal(describeExpression({expression:'happy',expressionKey:'笑得眯起了眼睛'}),'笑得眯起了眼睛');
  assert.equal(describeExpression({expression:'[happy] 笑得眯起了眼睛',expressionKey:'sad'}),'笑得眯起了眼睛');
  assert.equal(describeExpression({expression:'盯着 VIP 的标志，眉头微皱',expressionKey:'happy'}),'盯着 VIP 的标志，眉头微皱');
  for(const [patch,locked,expected] of [
    [{expression:'happy'},false,'眉眼带笑'],
    [{temporary:{expressionKey:'sigh'}},false,'轻轻叹了口气'],
    [{temporary:{expression:'happy'}},true,'正眯眼看车票'],
    [{temporary:{expression:'obscure_mood'}},false,'正眯眼看车票'],
    [{temporary:{expression:''}},false,'']
  ]){
    const {state,intent}=fixture();
    state.world.characters[0].temporary.expression='正眯眼看车票';
    if(locked)state.world.characters[0].extra={chuanshu:{field_locks:{'temporary.expression':{locked:true,origin:'user'}}}};
    const result=validateAndApply(output({characterChanges:[{id:'char-a',...patch}]}),state,intent,'story-1');
    assert.equal(result.characters[0].temporary.expression,expected);
  }
  const {state,intent}=fixture();
  intent.action='我向值班员问路。';
  const npcChanges=[{op:'create',alias:'npc_clerk',name:'值班员',expression:'hungry',evidence:{action_quote:'值班员'}}];
  const world=validateAndApply(output({world:{},spatialChanges:[],npcChanges}),state,intent,'story-1');
  const npc=world.characters.find(c=>c.temporaryNpc);
  assert.equal(npc.temporary.expression,'面露饥色');
});
