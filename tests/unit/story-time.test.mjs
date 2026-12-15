import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceWorldTime, snapshotStoryTime, storyMessageTimeLabel } from '../../shared/domain/story-time.mjs';

test('story time snapshots keep calendar labels after later world changes', () => {
  const world = { time: '2026-10-28T09:30:00.000Z', elapsed_minutes: 5, calendar: { holidays: [{ date: '10-28', name: '创作日', type: 'holiday' }] } };
  const snapshot = snapshotStoryTime(world);
  world.time = '2026-10-29T09:30:00.000Z';
  world.calendar.holidays[0].name = '修改后';
  assert.match(storyMessageTimeLabel({ story_time: snapshot }), /2026年10月28日.*09:30.*创作日.*累计 5 分钟/u);
});

test('custom story clocks and legacy messages are shown without invented dates', () => {
  assert.equal(storyMessageTimeLabel({ story_time: snapshotStoryTime({ time: '第三天傍晚', elapsed_minutes: 90 }) }), '故事时间：第三天傍晚 · 累计 90 分钟');
  assert.equal(storyMessageTimeLabel({ timestamp: '2026-10-28T09:30:00Z' }), '故事时间未记录');
  assert.equal(storyMessageTimeLabel({ story_time: snapshotStoryTime({ elapsed_minutes: 77 }) }), '故事时间：累计 77 分钟');
  assert.match(storyMessageTimeLabel({ story_time: snapshotStoryTime({ initialTime: '2026-10-28T18:00:00.000Z', elapsed_minutes: 77 }) }), /2026年10月28日.*19:17.*累计 77 分钟/u);
});

test('zone-free story dates use the story clock on every host, including midnight', () => {
  assert.equal(advanceWorldTime('2026-12-14T18:35',1),'2026-12-14T18:36:00.000Z');
  assert.equal(advanceWorldTime('2026-12-31T23:59:30',1),'2027-01-01T00:00:30.000Z');
  assert.equal(advanceWorldTime('2026-12-14T18:35:00+08:00',1),'2026-12-14T10:36:00.000Z');
  assert.equal(advanceWorldTime('故事当晚',15),'故事当晚');
  assert.match(snapshotStoryTime({initialTime:'2026-12-14T18:35',elapsed_minutes:1}).label,/18:36/u);
});
