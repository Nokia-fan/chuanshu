import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCharacterObservation, applyCharacterStatePatch } from '../../shared/domain/character-state-patch.mjs';
import { resolveCharacterView } from '../../shared/domain/character-state-projection.mjs';

const knownFrom = { document_revision: 'r1', chapter_index: 0, offset: 40, turn_id: 't1' };

test('applies clothing layer patches without losing other layers or unknown extensions', () => {
  const character = { fixed: { name: '林遥' }, temporary: {}, variable: { clothing: { top: '衬衫', shoes: '便鞋', custom: '扩展' } }, extra: { retained: true } };
  const result = applyCharacterStatePatch(character, { variable: { clothing: { top: '蓝色外套' } } }, { knownFrom, branchId: 'b1' });
  assert.equal(result.valid, true);
  assert.deepEqual(character.variable.clothing, { top: '蓝色外套', shoes: '便鞋', custom: '扩展' });
  assert.equal(character.extra.retained, true);
  const view = resolveCharacterView(character, { chapter_index: 0, active_end: 40, document_revision: 'r1' }, { branchId: 'b1' });
  assert.equal(view.variable.clothing.top, '蓝色外套');
  assert.equal(view.variable.clothing.shoes, '便鞋');
});

test('writes provenance on individual pose leaves instead of the parent pose object', () => {
  const character = { fixed: { name: '林遥' }, temporary: { pose: { upper: '', lower: '' } }, variable: {} };
  const result = applyCharacterStatePatch(character, { temporary: { pose: { upper: '握着车票' } } }, {
    knownFrom, branchId: 'b1', origin: 'user', certainty: 'user',
    fieldProvenance: { 'temporary.pose.upper': { certainty: 'inferred', origin: 'generation', rationale: '原文明确描述手握车票。', evidence_refs: ['src_test'] } }
  });
  assert.equal(result.valid, true);
  assert.equal(character.temporary.pose.upper, '握着车票');
  const observation = character.extra.chuanshu.character_state.observations[0];
  assert.equal(observation.field, 'temporary.pose.upper');
  assert.equal(observation.certainty, 'inferred');
  assert.equal(observation.origin, 'generation');
  assert.deepEqual(observation.evidence_refs, ['src_test']);
});

test('rejects unbounded or unsupported clothing patches before changing state', () => {
  const character = { variable: { clothing: { top: '原值' } } };
  const result = applyCharacterStatePatch(character, { variable: { clothing: { costumePath: '/asset', top: 'x'.repeat(401) } } }, { knownFrom });
  assert.equal(result.valid, false);
  assert.equal(character.variable.clothing.top, '原值');
});

test('writes versioned observations while preserving existing extra and old legacy metadata', () => {
  const character = { extra: { retained: { x: 1 }, legacy: { generation_claims: [{ field: 'fixed.role' }] } }, fixed: { name: '林遥' }, temporary: {}, variable: {} };
  const result = applyCharacterStatePatch(character, { temporary: { behavior: '等待朋友' } }, { knownFrom, branchId: 'b1', observedRevisionId: 'rev-2', origin: 'user', certainty: 'user' });
  assert.equal(result.valid, true);
  assert.deepEqual(character.extra.retained, { x: 1 });
  assert.equal(character.extra.legacy.generation_claims.length, 1);
  assert.equal(character.extra.chuanshu.text_state_version, 2);
  assert.deepEqual(character.extra.chuanshu.character_state.observations[0].known_from, knownFrom);
  assert.equal(character.extra.chuanshu.character_state.observations[0].observed_revision_id, 'rev-2');
});

test('new memory items have stable IDs and item-level observations', () => {
  const character = { variable: { memories: [] } };
  const result = applyCharacterStatePatch(character, { variable: { memories: ['刚刚发生的事'] } }, { knownFrom, idFactory: () => 'memory-1' });
  assert.equal(result.valid, true);
  assert.deepEqual(character.variable.memories[0], { id: 'memory-1', text: '刚刚发生的事', known_from: knownFrom });
  assert.equal(character.extra.chuanshu.character_state.observations[0].item_id, 'memory-1');
});

test('retains explicit tombstone observations for removed array entries', () => {
  const character = { fixed: { name: '林遥' }, variable: { memories: [{ id: 'm1', text: '旧记忆', known_from: knownFrom }] }, extra: {} };
  appendCharacterObservation(character, { id: 'o2', field: 'variable.memories', item_id: 'm1', value: null, known_from: { ...knownFrom, offset: 50 }, certainty: 'user', origin: 'user' });
  const view = resolveCharacterView(character, { chapter_index: 0, active_end: 50, document_revision: 'r1' });
  assert.deepEqual(view.variable.memories || [], []);
});
