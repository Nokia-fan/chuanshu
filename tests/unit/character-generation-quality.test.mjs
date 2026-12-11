import test from 'node:test';
import assert from 'node:assert/strict';
import { findExplicitCharacterAge } from '../../shared/domain/character-generation-quality.mjs';

function range(text, chapter_index = 0) {
  return { chapter_index, start: 0, text };
}

test('initial age is bound to each named character and parsed as a source fact', () => {
  const source = '🧭林遥今年十八岁，沈禾21岁。';
  const ranges = [range(source)];
  const names = ['林遥', '沈禾'];
  const lin = findExplicitCharacterAge(ranges, '林遥', names);
  const shen = findExplicitCharacterAge(ranges, '沈禾', names);
  assert.equal(lin.value, '18岁');
  assert.equal(lin.quote, '林遥今年十八岁');
  assert.equal(lin.offset, Array.from(source.slice(0, source.indexOf('林遥'))).length);
  assert.equal(shen.value, '21岁');
  assert.equal(shen.quote, '沈禾21岁');
});

test('approximate and yearfang ages retain their correct certainty', () => {
  assert.deepEqual(findExplicitCharacterAge([range('约18岁的林遥首次出场。')], '林遥')?.value, '约18岁');
  assert.deepEqual(findExplicitCharacterAge([range('年方十八岁的林遥首次出场。')], '林遥')?.value, '18岁');
  assert.equal(findExplicitCharacterAge([range('她今年十八岁，陈音随后登场。')], '陈音'), null);
});

test('ages in memories, age differences, another person, and quoted speech are not reassigned', () => {
  const unrelated = [
    '陈音的女儿十八岁。',
    '陈音想起自己五岁时住在河边。',
    '陈音在十年前二十岁。',
    '陈音比妹妹大三岁。',
    '陈音说：“她今年十八岁。”'
  ];
  for (const source of unrelated) assert.equal(findExplicitCharacterAge([range(source)], '陈音'), null, source);
});

test('later age statements do not replace an age at first appearance', () => {
  const ranges = [range('林遥今年18岁，后来她满20岁。')];
  assert.equal(findExplicitCharacterAge(ranges, '林遥')?.value, '18岁');
  assert.equal(findExplicitCharacterAge([range('林遥初次出场。后来林遥今年20岁。')], '林遥'), null);
});
