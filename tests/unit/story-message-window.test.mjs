import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STORY_MESSAGE_PAGE_SIZE,
  expandStoryMessageWindow,
  followStoryMessageTurns,
  latestStoryMessageWindow,
  prependLoadedStoryMessagePage,
  reconcileStoryMessageWindow,
  visibleStoryMessageTurns
} from '../../public/story-message-window.mjs';

test('story transcript opens on the latest whole-turn page', () => {
  const turns = Array.from({ length: 47 }, (_, index) => ({ turn_id: `turn-${index + 1}` }));
  const window = latestStoryMessageWindow('story-a', turns.length);

  assert.equal(DEFAULT_STORY_MESSAGE_PAGE_SIZE, 20);
  assert.deepEqual([window.start, window.end, window.unseenCount], [27, 47, 0]);
  assert.deepEqual(visibleStoryMessageTurns(turns, window), turns.slice(-20));
});

test('loading earlier turns expands the visible range without shifting its end', () => {
  const window = latestStoryMessageWindow('story-a', 47);
  const earlier = expandStoryMessageWindow(window, 'story-a', 47);

  assert.deepEqual([earlier.start, earlier.end], [7, 47]);
  assert.deepEqual([expandStoryMessageWindow(earlier, 'story-a', 47).start, 47], [0, 47]);
});

test('new turns preserve the reading range and report unseen content when not following latest', () => {
  const initial = latestStoryMessageWindow('story-a', 47);
  const updated = followStoryMessageTurns(initial, 'story-a', 50, false);

  assert.deepEqual([updated.start, updated.end, updated.unseenCount], [27, 47, 3]);
  assert.deepEqual([reconcileStoryMessageWindow(updated, 'story-a', 51).end, reconcileStoryMessageWindow(updated, 'story-a', 51).unseenCount], [47, 4]);
});

test('following latest advances the range while preserving a larger explicitly expanded page', () => {
  const expanded = expandStoryMessageWindow(latestStoryMessageWindow('story-a', 47), 'story-a', 47);
  const followed = followStoryMessageTurns(expanded, 'story-a', 50, true);

  assert.deepEqual([followed.start, followed.end, followed.pageSize], [10, 50, 20]);
});

test('prepending an older server page expands the range around the existing turns', () => {
  const current = latestStoryMessageWindow('story-a', 20);
  const prepended = prependLoadedStoryMessagePage(current, 'story-a', 20, 40);

  assert.deepEqual([prepended.start, prepended.end, prepended.loadedTurnCount], [0, 40, 40]);
  assert.deepEqual(visibleStoryMessageTurns(Array.from({ length: 40 }, (_, index) => index), prepended), Array.from({ length: 40 }, (_, index) => index));
});
