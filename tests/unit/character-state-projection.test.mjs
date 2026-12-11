import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCharacterView } from '../../shared/domain/character-state-projection.mjs';

const cursor = { chapter_index: 0, active_end: 50, document_revision: 'doc-r1' };

function character(extra = {}) {
  return {
    id: 'c1', fixed: { name: '林遥', role: '旅人' }, temporary: { behavior: '等待' },
    variable: { clothing: { top: '浅色衬衫', shoes: '便鞋' }, memories: [
      { id: 'old', text: '已经发生的事', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 10 } },
      { id: 'future', text: '后文经历', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 90 } }
    ] }, present: true, sceneParticipation: { mode: 'local' }, extra
  };
}

test('same chapter offsets control field visibility and preserve field provenance', () => {
  const input = character({ chuanshu: { text_state_version: 2, character_state: { version: 1, observations: [
    { id: 'o0', field: 'temporary.behavior', value: '早期行为', certainty: 'explicit', origin: 'turn', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 10 }, branch_id: 'b1' },
    { id: 'o1', field: 'temporary.behavior', value: '后段行为', certainty: 'explicit', origin: 'turn', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 90 }, branch_id: 'b1' },
    { id: 'o2', field: 'variable.clothing.top', value: '蓝色外套', certainty: 'inferred', origin: 'generation', rationale: '测试推定', evidence_refs: ['C2'], known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 35 } }
  ] } } });
  const view = resolveCharacterView(input, cursor, { audience: 'story_reader', branchId: 'b1' });
  assert.equal(view.temporary.behavior, '早期行为');
  assert.equal(view.variable.clothing.top, '蓝色外套');
  assert.equal(view.provenance_by_path['variable.clothing.top'].certainty, 'inferred');
  assert.ok(view.unavailable_paths.some((item) => item.path === 'temporary.behavior' && item.status === 'future'));
});

test('conflicted generated fields remain hidden even when their proposed citations are current', () => {
  const input = character({
    chuanshu: { text_state_version: 2, character_state: { version: 1, observations: [
      { id: 'conflict-role', field: 'fixed.role', value: '未应用的新身份', certainty: 'explicit', origin: 'generation', application_status: 'conflict', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 10 } },
      { id: 'conflict-clothing', field: 'variable.clothing.top', value: '未应用的新衣装', certainty: 'explicit', origin: 'generation', application_status: 'conflict', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 10 } }
    ] } },
    legacy: { generation_claims: [
      { field: 'fixed.role', citations: [{ document_revision: 'doc-r1', chapter_index: 0, end: 10 }] },
      { field: 'variable.clothing.top', citations: [{ document_revision: 'doc-r1', chapter_index: 0, end: 10 }] }
    ] }
  });
  const view = resolveCharacterView(input, cursor, { audience: 'story_reader' });
  assert.equal(view.fixed.role, undefined);
  assert.equal(view.variable.clothing.top, '');
  assert.ok(view.unavailable_paths.some((item) => item.path === 'fixed.role' && item.status === 'legacy_unverified'));
  assert.ok(view.unavailable_paths.some((item) => item.path === 'variable.clothing.top' && item.status === 'legacy_unverified'));
});

test('legacy whole-array timestamp does not unlock current and future memories together', () => {
  const input = character({ legacy: { runtime_field_updates: {
    'variable.memories': { chapter_index: 0, source_offset: 90, kind: 'turn' }
  } } });
  const view = resolveCharacterView(input, cursor, { audience: 'actor', knownCharacterIds: ['c1'] });
  assert.deepEqual(view.variable.memories.map((item) => item.id), ['old']);
  assert.doesNotMatch(JSON.stringify(view.variable.memories), /后文经历/u);
});

test('item-level memories are filtered by known_from and future actors are excluded', () => {
  const input = character();
  const view = resolveCharacterView(input, cursor, { audience: 'actor', knownCharacterIds: ['c1'] });
  assert.deepEqual(view.variable.memories.map((item) => item.id), ['old']);
  assert.equal(resolveCharacterView(input, cursor, { audience: 'actor', knownCharacterIds: [] }), null);
});

test('legacy clothing string remains unchanged and is never split or coerced', () => {
  const input = character();
  input.variable.clothing = '黑外套，白衬衫，深色裤子';
  const view = resolveCharacterView(input, cursor, { audience: 'author_library' });
  assert.equal(view.variable.clothing, '黑外套，白衬衫，深色裤子');
  assert.doesNotMatch(JSON.stringify(view.variable.clothing), /\[object Object\]/u);
});
