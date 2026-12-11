import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionCardPatch, normalizeDecisionCard, validateDecisionTemplate } from '../../shared/domain/decision-card-contract.mjs';

const template = (overrides = {}) => ({
  name: '查明车票来历',
  instructions: '优先依据已经出现的线索推进调查，不把未确认内容写成事实。',
  state: { attempts: 0, clues: ['旧车票', { seen: false }] },
  ...overrides,
});

test('decision template trims text, clones nested JSON state, and card normalization supplies stable defaults', () => {
  const source = template({ name: '  查明车票来历  ', instructions: '  依线索调查。  ' });
  const normalized = normalizeDecisionCard(source, { idFactory: () => 'rule-1' });
  assert.deepEqual(normalized, {
    name: '查明车票来历', instructions: '依线索调查。',
    state: { attempts: 0, clues: ['旧车票', { seen: false }] }, id: 'rule-1', enabled: true,
  });
  normalized.state.clues[1].seen = true;
  assert.equal(source.state.clues[1].seen, false);
});

test('decision state rejects null roots, prototype keys, unsupported values, and excessive nesting', () => {
  assert.throws(() => validateDecisionTemplate(template({ state: null })), /JSON object/u);
  assert.throws(() => validateDecisionTemplate(template({ state: JSON.parse('{"safe":{"constructor":{}}}') })), /forbidden key/u);
  assert.throws(() => validateDecisionTemplate(template({ state: { bad: Number.NaN } })), /non-finite/u);
  let nested = {};
  for (let index = 0; index < 13; index += 1) nested = { child: nested };
  assert.throws(() => validateDecisionTemplate(template({ state: nested })), /nesting/u);
});

test('decision card length limits count Unicode code points and patch rejects identity changes', () => {
  assert.throws(() => validateDecisionTemplate(template({ name: '😀'.repeat(101) })), /100 Unicode/u);
  assert.throws(() => validateDecisionTemplate(template({ instructions: '说'.repeat(12001) })), /12000 Unicode/u);
  const current = normalizeDecisionCard(template(), { idFactory: () => 'stable-id' });
  assert.equal(decisionCardPatch(current, { enabled: false }).enabled, false);
  assert.throws(() => decisionCardPatch(current, { id: 'other-id' }), /unsupported fields/u);
});
