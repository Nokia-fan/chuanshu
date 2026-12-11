import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptCandidateToStandardShape } from '../../server/services/character-candidate-adapter.mjs';
import { parseGenerationOutput } from '../../server/services/generation-output.mjs';

test('parseGenerationOutput recognizes character_instances key', () => {
  const raw = JSON.stringify({
    character_instances: [
      {
        name: '花季少女',
        gender: '女',
        age: '16岁',
        appearance: '容貌清丽如花',
        body: '身材娇柔苗条'
      }
    ]
  });
  const parsed = parseGenerationOutput(raw);
  assert.equal(Array.isArray(parsed.candidates), true);
  assert.equal(parsed.candidates[0].name, '花季少女');
});

test('adaptCandidateToStandardShape handles flat instance without character wrapper', () => {
  const flatCandidate = {
    name: '娇小少女',
    gender: '女',
    role: '学生',
    appearance: '面容清秀稚嫩',
    body: '身材纤细娇小',
    background: '普通高二女生',
    citations: ['E1']
  };

  const adapted = adaptCandidateToStandardShape(flatCandidate);
  assert.equal(typeof adapted.character, 'object');
  assert.equal(adapted.character.fixed.name, '娇小少女');
  assert.equal(adapted.character.fixed.gender, '女');
  assert.equal(adapted.character.fixed.role, '学生');
  assert.equal(adapted.character.fixed.appearance, '面容清秀稚嫩');
  assert.equal(adapted.character.fixed.body, '身材纤细娇小');
  assert.equal(adapted.character.fixed.background, '普通高二女生');
  assert.deepEqual(adapted.citations, ['E1']);
});

test('adaptCandidateToStandardShape handles candidate wrapped in character or card', () => {
  const wrapped = {
    card: {
      fixed: {
        name: '柏莎',
        gender: '女',
        role: '女仆',
        appearance: '金发碧眼容貌秀丽',
        body: '身姿挺拔端庄',
        background: '家族忠诚女仆'
      }
    },
    citations: ['E2']
  };

  const adapted = adaptCandidateToStandardShape(wrapped);
  assert.equal(typeof adapted.character, 'object');
  assert.equal(adapted.character.fixed.name, '柏莎');
  assert.equal(adapted.character.fixed.role, '女仆');
  assert.deepEqual(adapted.citations, ['E2']);
});

test('adaptCandidateToStandardShape throws generation_card_invalid when neither card nor recognizable attributes exist', () => {
  assert.throws(() => {
    adaptCandidateToStandardShape({ foo: 'bar', baz: 123 });
  }, (err) => err.code === 'generation_card_invalid');
});
