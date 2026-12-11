import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryNotificationScopes, memoryNotificationKey, SingleFlightPolls, StatusNotifications } from '../../public/status-notifications.mjs';

test('existing results do not light up; new results stay acknowledged across refresh and reload', () => {
  const state = new StatusNotifications();
  assert.equal(state.observe('book-a', 'characters', ['old-card']).phase, 'idle');
  assert.equal(state.observe('book-a', 'characters', ['old-card', 'new-card']).phase, 'unread');
  state.acknowledge('book-a', 'characters');
  assert.equal(state.observe('book-a', 'characters', ['old-card', 'new-card']).phase, 'idle');
  const restored = new StatusNotifications(JSON.parse(JSON.stringify(state.serialize())));
  assert.equal(restored.observe('book-a', 'characters', ['old-card', 'new-card']).phase, 'idle');
  assert.equal(restored.observe('book-b', 'characters', ['old-card', 'new-card']).phase, 'idle');
});

test('overlapping jobs keep running until all settle; viewing cannot clear a running job', () => {
  const state = new StatusNotifications();
  state.start('story-a', 'synopsis', 'job-1');
  state.start('story-a', 'synopsis', 'job-2');
  state.finish('story-a', 'synopsis', 'job-1');
  assert.equal(state.acknowledge('story-a', 'synopsis').phase, 'running');
  assert.equal(state.finish('story-a', 'synopsis', 'job-2').phase, 'unread');
  assert.equal(state.state('story-b', 'synopsis').phase, 'idle');
  assert.equal(state.acknowledge('story-a', 'synopsis').phase, 'idle');
});

test('failures are distinct, acknowledged once, and cancelled work does not claim a new result', () => {
  const state = new StatusNotifications();
  state.start('story-a', 'memory', 'job-1');
  assert.equal(state.finish('story-a', 'memory', 'job-1', { error: '连接失败' }).phase, 'failed');
  assert.equal(state.state('story-a', 'memory').error, '连接失败');
  state.acknowledge('story-a', 'memory');
  state.start('story-a', 'memory', 'job-2');
  assert.equal(state.finish('story-a', 'memory', 'job-2', { cancelled: true }).phase, 'idle');
});

test('memory notifications are isolated by story workspace, document, and story id', () => {
  const state = new StatusNotifications();
  const storyA = memoryNotificationKey({ workspaceId: 'workspace-a', documentId: 'doc-a', storyId: 'story-a' });
  const sameStoryAfterDocumentSwitch = memoryNotificationKey({ workspaceId: 'workspace-a', documentId: 'doc-b', storyId: 'story-a' });
  const storyB = memoryNotificationKey({ workspaceId: 'workspace-a', documentId: 'doc-a', storyId: 'story-b' });
  const otherWorkspace = memoryNotificationKey({ workspaceId: 'workspace-b', documentId: 'doc-a', storyId: 'story-a' });
  state.start(storyA, 'memory', 'job-a');
  assert.equal(state.state(sameStoryAfterDocumentSwitch, 'memory').phase, 'idle');
  assert.equal(state.state(storyB, 'memory').phase, 'idle');
  assert.equal(state.state(otherWorkspace, 'memory').phase, 'idle');
  assert.equal(state.finish(storyA, 'memory', 'job-a').phase, 'unread');
  const restored = new StatusNotifications(JSON.parse(JSON.stringify(state.serialize())));
  assert.equal(restored.observe(storyA, 'memory', ['job-a']).phase, 'unread');
  assert.equal(restored.observe(storyB, 'memory', ['job-a']).phase, 'idle');
  restored.acknowledge(storyA, 'memory');
  assert.equal(restored.observe(storyA, 'memory', ['job-a']).phase, 'idle');
});

test('a task keeps its frozen memory notification scope after switching workspace', () => {
  const scopes = new MemoryNotificationScopes();
  const taskScope = scopes.scope('story-a', { workspaceId: 'workspace-a', documentId: 'doc-a' });
  assert.equal(scopes.scope('story-a', { workspaceId: 'workspace-b', documentId: 'doc-b' }), taskScope);
  const restored = new MemoryNotificationScopes(scopes.serialize());
  assert.equal(restored.scope('story-a', { workspaceId: 'workspace-c', documentId: 'doc-c' }), taskScope);
});

test('memory job polling admits one in-flight read per story/job and keeps other jobs independent', () => {
  const polls = new SingleFlightPolls();
  const key = 'story-a:job-a';
  assert.equal(polls.enter(key), true);
  assert.equal(polls.enter(key), false);
  assert.equal(polls.enter('story-b:job-b'), true);
  polls.leave(key);
  assert.equal(polls.enter(key), true);
  polls.leave(key);
  polls.leave('story-b:job-b');
  assert.equal(polls.has(key), false);
});

test('a refreshed job can clear a transient read error without clearing a separate unread result', () => {
  const state = new StatusNotifications();
  state.start('story-a', 'memory', 'job-1');
  state.finish('story-a', 'memory', 'job-1');
  state.start('story-a', 'memory', 'job-2');
  state.finish('story-a', 'memory', 'job-2', { error: '任务状态暂时无法核实' });
  assert.equal(state.state('story-a', 'memory').phase, 'failed');
  state.clearFailure('story-a', 'memory');
  assert.equal(state.state('story-a', 'memory').phase, 'unread');
});
