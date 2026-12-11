import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTurnState } from '../../shared/domain/story-turn-state.mjs';

test('moves a valid temporary.variable object into the top-level variable group', () => {
  const output = {
    characterChanges: [{
      id: 'char-a',
      temporary: { behavior: '查看车票', variable: { attitude: '谨慎', relationship: { affection: 2 } } }
    }]
  };
  const before = structuredClone(output);
  const normalized = normalizeTurnState(output);

  assert.deepEqual(normalized.characterChanges[0], {
    id: 'char-a',
    temporary: { behavior: '查看车票' },
    variable: { attitude: '谨慎', relationship: { affection: 2 } }
  });
  assert.deepEqual(output, before, 'the model response remains unchanged');
});

test('merges an equal nested variable value without replacing the outer value', () => {
  const normalized = normalizeTurnState({
    characterChanges: [{
      variable: { attitude: '谨慎', relationship: { affection: 2, trust: 1 } },
      temporary: { variable: { attitude: '谨慎', relationship: { trust: 1, affection: 2 }, hairStyle: '短发' } }
    }]
  });

  assert.deepEqual(normalized.characterChanges[0], {
    variable: { attitude: '谨慎', relationship: { affection: 2, trust: 1 }, hairStyle: '短发' },
    temporary: {}
  });
});

test('preserves conflicting, malformed, and unknown nested variables for downstream validation', () => {
  const output = {
    characterChanges: [
      {
        variable: { attitude: '谨慎' },
        temporary: { variable: { attitude: '冷淡', relationship: { affection: 2 } } }
      },
      { temporary: { variable: ['attitude', 'relationship'] } },
      { temporary: { variable: { attitude: '谨慎', inventedField: '保留' } } },
      { variable: null, temporary: { variable: { attitude: '谨慎' } } }
    ]
  };
  const before = structuredClone(output);
  const normalized = normalizeTurnState(output);

  assert.deepEqual(normalized.characterChanges[0], before.characterChanges[0], 'conflicting keys keep the entire nested object');
  assert.deepEqual(normalized.characterChanges[1], before.characterChanges[1], 'arrays are not adapted');
  assert.deepEqual(normalized.characterChanges[2], before.characterChanges[2], 'unknown keys are not dropped');
  assert.deepEqual(normalized.characterChanges[3], before.characterChanges[3], 'an invalid outer variable type is not replaced');
  assert.deepEqual(output, before, 'the source model response remains unchanged');
});
