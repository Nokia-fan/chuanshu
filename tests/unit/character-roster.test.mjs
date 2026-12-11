import test from 'node:test';
import assert from 'node:assert/strict';
import { characterClothingSummary, characterParticipationLabel, matchStoryRosterCharacter, sortCharacterRoster } from '../../public/character-roster.mjs';
import { inspectCharacterClothing } from '../../shared/domain/character-state-schema.mjs';

test('keeps roster order independent from legacy main-character metadata', () => {
  const rows = [
    { view: { story_role: 'supporting', id: 'a' } },
    { view: { story_role: 'main', id: 'b' } },
    { view: { story_role: 'main', id: 'c' } },
  ];
  assert.deepEqual(sortCharacterRoster(rows).map((row) => row.view.id), ['a', 'b', 'c']);
});

test('recognizes roster identity by stable ID and guards same-name duplicates', () => {
  const characters = [
    { id: 'chenfeng', fixed: { name: '陈风' } },
    { id: 'student-a', fixed: { name: '同名角色' } },
    { id: 'student-b', fixed: { name: '同名角色' } },
  ];
  assert.deepEqual(matchStoryRosterCharacter(characters, { id: 'chenfeng', fixed: { name: '另一个名字' } }), { kind: 'same-id', count: 1, characterId: 'chenfeng' });
  assert.deepEqual(matchStoryRosterCharacter(characters, { id: 'generated-chenfeng', fixed: { name: '陈风' } }), { kind: 'same-name', count: 1, characterId: 'chenfeng' });
  assert.deepEqual(matchStoryRosterCharacter(characters, { id: 'other', fixed: { name: '同名角色' } }), { kind: 'ambiguous-name', count: 2 });
  assert.deepEqual(matchStoryRosterCharacter(characters, { id: 'new', fixed: { name: '新角色' } }), { kind: 'none', count: 0 });
});

test('labels enabled, disabled, future, and remote participation separately', () => {
  assert.equal(characterParticipationLabel({ present: false }, { known: true }).key, 'disabled');
  assert.equal(characterParticipationLabel({ present: true }, { known: false }).key, 'future');
  assert.equal(characterParticipationLabel({ present: true, sceneParticipation: { mode: 'none' } }, { known: true }).key, 'not-participating');
  assert.equal(characterParticipationLabel({ present: true, sceneParticipation: { mode: 'remote', remote: { kind: 'message', origin: 'user', reference_id: 'r1', established_revision: 'rev1' } } }).key, 'remote');
  assert.equal(characterParticipationLabel({ present: true, sceneParticipation: { mode: 'remote' } }).key, 'unverified');
});

test('summarizes layer clothing and legacy prose without coercion or guessing', () => {
  assert.equal(characterClothingSummary(inspectCharacterClothing({ top: '衬衫', shoes: '便鞋' })).text, '上装：衬衫 · 鞋：便鞋');
  assert.equal(characterClothingSummary(inspectCharacterClothing({ top: '衬衫' }), { 'variable.clothing.top': { certainty: 'inferred' } }).text, '上装：衬衫（推定）');
  assert.equal(characterClothingSummary(inspectCharacterClothing('旧衣着文本，未拆层')).text, '旧版衣着描述：旧衣着文本，未拆层');
});
