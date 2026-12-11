import test from 'node:test';
import assert from 'node:assert/strict';
import { storyTurnOutputBudget } from '../../server/services/story-service.mjs';

test('roleplay output defaults omit a limit for every response detail and refresh count', () => {
  assert.equal(storyTurnOutputBudget({ responseDetail: 'concise' }), 0);
  assert.equal(storyTurnOutputBudget({ responseDetail: 'standard' }), 0);
  assert.equal(storyTurnOutputBudget({ responseDetail: 'detailed' }), 0);
  assert.equal(storyTurnOutputBudget({ responseDetail: 'unknown' }), 0);
  assert.equal(storyTurnOutputBudget({ responseDetail: 'concise', refreshCount: 2 }), 0);
  assert.equal(storyTurnOutputBudget({ responseDetail: 'detailed', refreshCount: 20 }), 0);
});

test('roleplay output budget honors a positive explicit per-story maximum', () => {
  assert.equal(storyTurnOutputBudget({ responseDetail: 'concise', maxOutputTokens: 2500 }), 2500);
  assert.equal(storyTurnOutputBudget({ responseDetail: 'concise', maxOutputTokens: 2500, refreshCount: 1 }), 2500);
  assert.equal(storyTurnOutputBudget({ responseDetail: 'standard', maxOutputTokens: 9000, refreshCount: 3 }), 9000);
});
