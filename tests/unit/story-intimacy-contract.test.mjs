import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAndApply } from '../../server/services/story-service.mjs';

function fixture({ age = '22岁', appearance = '成熟' } = {}) {
  const character = {
    id: 'char-a',
    fixed: { name: '阿青', age, appearance },
    temporary: {},
    variable: {
      intimacy: { sexualStatus: '已有记录', totalCount: 2, partnerCounts: [{ name: '玩家', count: 2 }] },
      relationship: { affection: 0, trust: 0, familiarity: 0 },
      memories: [],
    },
    location: { path: ['会客室'] },
  };
  const action = '玩家确认本轮发生了一次已完成的亲密事件。';
  return {
    state: {
      cursor: { chapter_index: 0, active_end: 10 },
      world: {
        characters: [character], messages: [], events: [], turn: 0,
        player: { id: 'player', name: '玩家', pose: {} },
        location: { path: ['会客室'] },
        locationRegistry: [], spatialLinks: [], useSceneIds: false,
        sceneHistory: [], time: '2026-10-20T10:00:00.000Z', elapsed_minutes: 0,
      },
    },
    intent: {
      turn_id: 'turn-1', window_id: 'window-1', action,
      source_text: '当前原文明确记载这次亲密事件已经发生。',
      visible_character_ids: ['char-a'], visible_event_ids: [],
      participating_character_ids: ['char-a'],
    },
  };
}

function output(overrides = {}) {
  return {
    narrative: '本轮情节已完成。', elapsedMinutes: 1,
    player: { behavior: '继续行动', pose: { upper: '放松', lower: '站立' } },
    world: {}, characterChanges: [], replies: [],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }],
    ...overrides,
  };
}

function intimacyChange(intent, overrides = {}) {
  return {
    id: 'char-a',
    intimacyDelta: 1,
    field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', action_quote: intent.action }],
    ...overrides,
  };
}

test('a direct intimacy object patch persists only with matching player-action provenance', () => {
  const { state, intent } = fixture();
  const result = validateAndApply(output({
    characterChanges: [{
      id: 'char-a',
      variable: { intimacy: { totalCount: 3, partnerCounts: [{ name: '玩家', count: 3 }] } },
      field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', action_quote: intent.action }],
    }],
  }), state, intent, 'story-intimacy');

  assert.deepEqual(result.characters[0].variable.intimacy, {
    sexualStatus: '已有记录', totalCount: 3, partnerCounts: [{ name: '玩家', count: 3 }],
  });
  assert.equal(result.characters[0].extra.chuanshu.character_state.observations.at(-1).field, 'variable.intimacy');
});

test('intimacyDelta increments the existing total and default player count', () => {
  const { state, intent } = fixture();
  const result = validateAndApply(output({ characterChanges: [intimacyChange(intent)] }), state, intent, 'story-intimacy-delta');

  assert.deepEqual(result.characters[0].variable.intimacy, {
    sexualStatus: '已有记录', totalCount: 3, partnerCounts: [{ name: '玩家', count: 3 }],
  });
  const observation = result.characters[0].extra.chuanshu.character_state.observations.at(-1);
  assert.equal(observation.field, 'variable.intimacy');
  assert.ok(observation.evidence_refs.includes('player_action:turn-1'));
});

test('legacy profile.intimacyDelta is normalized and applied', () => {
  const { state, intent } = fixture();
  const result = validateAndApply(output({
    characterChanges: [{
      id: 'char-a', profile: { intimacyDelta: 1 },
      field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', action_quote: intent.action }],
    }],
  }), state, intent, 'story-intimacy-legacy');

  assert.equal(result.characters[0].variable.intimacy.totalCount, 3);
  assert.deepEqual(result.characters[0].variable.intimacy.partnerCounts, [{ name: '玩家', count: 3 }]);
});

test('a compact delta is attributed only to this turn without inventing an action quote', () => {
  const { state, intent } = fixture();
  const result=validateAndApply(output({
    characterChanges: [{ id: 'char-a', intimacyDelta: 1 }],
  }),state,intent,'story-intimacy-no-provenance');
  assert.equal(result.characters[0].variable.intimacy.totalCount,3);
  assert.deepEqual(result.characters[0].extra.chuanshu.character_state.observations.at(-1).evidence_refs,['turn_event:turn-1']);
  assert.equal(state.world.characters[0].variable.intimacy.totalCount, 2);
});

test('one intimacy delta cannot hide multiple event receipts behind duplicate provenance paths', () => {
  const { state, intent } = fixture();
  state.world.events = [{ id: 'event-a', status: 'active' }, { id: 'event-b', status: 'active' }];
  intent.visible_event_ids = ['event-a', 'event-b'];
  const result=validateAndApply(output({
    characterChanges: [{
      id: 'char-a', intimacyDelta: 1,
      field_provenance: [
        { path: 'variable.intimacy', certainty: 'explicit', event_id: 'event-a' },
        { path: 'variable.intimacy', certainty: 'explicit', event_id: 'event-b' },
      ],
    }],
  }),state,intent,'story-intimacy-duplicate-provenance');
  assert.equal(result.characters[0].variable.intimacy.totalCount,2);
  assert.equal(result.turn,1);
  assert.equal(state.world.characters[0].variable.intimacy.totalCount, 2);
});

test('a narrative quote is recorded as turn evidence only', () => {
  const { state, intent } = fixture();
  intent.character_policy = 'rumu-runtime-v2';
  const result=validateAndApply(output({
    narrative: '叙事写着事件发生了。',
    characterChanges: [{
      id: 'char-a', intimacyDelta: 1,
      field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', turn_quote: '叙事写着事件发生了。' }],
    }],
  }),state,intent,'story-intimacy-narrative-only');
  assert.equal(result.characters[0].variable.intimacy.totalCount,3);
  assert.deepEqual(result.characters[0].extra.chuanshu.character_state.observations.at(-1).evidence_refs,['turn_event:turn-1']);
  assert.equal(state.world.characters[0].variable.intimacy.totalCount, 2);
});

test('profile text no longer acts as a semantic filter for a structural counter patch', () => {
  for (const options of [{ age: '17岁' }, { age: '' }, { age: '22岁', appearance: '少年外表' }]) {
    const { state, intent } = fixture(options);
    const result=validateAndApply(output({characterChanges:[intimacyChange(intent)]}),state,intent,'story-intimacy-metadata');
    assert.equal(result.characters[0].variable.intimacy.totalCount,3);
    assert.equal(state.world.characters[0].variable.intimacy.totalCount, 2);
  }
});

test('a repeated same-turn receipt does not add another count', () => {
  const { state, intent } = fixture();
  const first = validateAndApply(output({ characterChanges: [intimacyChange(intent)] }), state, intent, 'story-intimacy-same-turn-first');
  intent.action = '再次确认同一回合的事件。';
  const repeated = validateAndApply(output({ characterChanges: [intimacyChange(intent)] }), { ...state, world: first }, intent, 'story-intimacy-same-turn-repeat');

  assert.equal(repeated.characters[0].variable.intimacy.totalCount, 3);
  assert.deepEqual(repeated.characters[0].variable.intimacy.partnerCounts, [{ name: '玩家', count: 3 }]);
});

test('a source quote already counted on an earlier turn is deduplicated', () => {
  const { state, intent } = fixture();
  const sourceChange = intimacyChange(intent, {
    field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', source_quote: intent.source_text }],
  });
  const first = validateAndApply(output({ characterChanges: [sourceChange] }), state, intent, 'story-intimacy-source-first');
  intent.turn_id = 'turn-2';
  intent.window_id = 'window-2';
  const repeatedChange = intimacyChange(intent, {
    field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', source_quote: intent.source_text }],
  });
  const repeated = validateAndApply(output({ characterChanges: [repeatedChange] }), { ...state, world: first }, intent, 'story-intimacy-source-repeat');

  assert.equal(repeated.characters[0].variable.intimacy.totalCount, 3);
});

test('an already counted event ID is deduplicated across turns', () => {
  const { state, intent } = fixture();
  state.world.events = [{ id: 'event-intimacy', status: 'active' }];
  intent.visible_event_ids = ['event-intimacy'];
  const eventChange = intimacyChange(intent, {
    field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', event_id: 'event-intimacy' }],
  });
  const first = validateAndApply(output({ characterChanges: [eventChange] }), state, intent, 'story-intimacy-event-first');
  intent.turn_id = 'turn-2';
  const repeatedChange = intimacyChange(intent, {
    field_provenance: [{ path: 'variable.intimacy', certainty: 'explicit', event_id: 'event-intimacy' }],
  });
  const repeated = validateAndApply(output({ characterChanges: [repeatedChange] }), { ...state, world: first }, intent, 'story-intimacy-event-repeat');

  assert.equal(repeated.characters[0].variable.intimacy.totalCount, 3);
});

test('an explicit participating partner is counted by their display name', () => {
  const { state, intent } = fixture();
  state.world.characters.push({ id: 'char-b', fixed: { name: '小夏', age: '24岁', appearance: '成年' }, variable: {} });
  intent.visible_character_ids.push('char-b');
  intent.participating_character_ids.push('char-b');
  const result = validateAndApply(output({
    characterChanges: [intimacyChange(intent, { intimacyPartnerId: 'char-b' })],
    spatialChanges: [{ character_id: 'char-a', action: 'stay' }, { character_id: 'char-b', action: 'stay' }],
  }), state, intent, 'story-intimacy-partner');

  assert.deepEqual(result.characters[0].variable.intimacy.partnerCounts, [
    { name: '玩家', count: 2 }, { name: '小夏', count: 1 },
  ]);
});

test('a bound player is recorded under the bound character name', () => {
  const { state, intent } = fixture();
  state.world.characters.push({ id: 'player-char', fixed: { name: '林晗', age: '25岁', appearance: '成年' }, variable: {} });
  state.world.player.character_id = 'player-char';
  const result = validateAndApply(output({ characterChanges: [intimacyChange(intent)] }), state, intent, 'story-intimacy-bound-player');

  assert.deepEqual(result.characters[0].variable.intimacy.partnerCounts, [
    { name: '玩家', count: 2 }, { name: '林晗', count: 1 },
  ]);
});

test('a nonparticipating or self partner ID is rejected', () => {
  const { state, intent } = fixture();
  state.world.characters.push({ id: 'char-b', fixed: { name: '小夏', age: '24岁', appearance: '成年' }, variable: {} });
  const unknown=validateAndApply(output({
    characterChanges: [intimacyChange(intent, { intimacyPartnerId: 'char-b' })],
  }),state,intent,'story-intimacy-nonparticipant');
  assert.equal(unknown.characters[0].variable.intimacy.totalCount,2);
  const self=validateAndApply(output({
    characterChanges: [intimacyChange(intent, { intimacyPartnerId: 'char-a' })],
  }),state,intent,'story-intimacy-self');
  assert.equal(self.characters[0].variable.intimacy.totalCount,2);
});
