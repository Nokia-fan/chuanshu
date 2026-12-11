import test from 'node:test';
import assert from 'node:assert/strict';
import { projectStoryTurns } from '../../shared/domain/story-turn-projection.mjs';

test('groups explicit turns and preserves speaker snapshots without resolving current names', () => {
  const turns = projectStoryTurns([
    { id: 'action-1', type: 'action', content: '去车站', turn_id: 'turn-1' },
    { id: 'reply-1', type: 'reply', content: '我陪你。', turn_id: 'turn-1', speaker_id: 'char-a', display_name: '阿青' },
    { id: 'state-1', type: 'state_change', content: '位置更新', turn_id: 'turn-1', speaker_id: 'char-a', display_name: '阿青' },
    { id: 'narrative-1', type: 'narrative', content: '两人走向车站。', turn_id: 'turn-1' },
  ]);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].action.id, 'action-1');
  assert.equal(turns[0].narrative.id, 'narrative-1');
  assert.equal(turns[0].replies[0].speaker_id, 'char-a');
  assert.equal(turns[0].replies[0].display_name, '阿青');
  assert.equal(turns[0].state_changes[0].display_name, '阿青');
  assert.equal(turns[0].legacy, false);
});

test('projects clothing lock notices as ordered turn snapshots and ignores unsupported notices', () => {
  const messages = [
    { id: 'action-notice', type: 'action', content: '更换外套', turn_id: 'turn-notice' },
    { id: 'notice-first', type: 'notice', notice_type: 'clothing_locked', content: '外套已锁定。', timestamp: 'time-1', turn_id: 'turn-notice' },
    { id: 'notice-unsupported', type: 'notice', notice_type: 'unhandled', content: '不投影', turn_id: 'turn-notice' },
    { id: 'notice-second', type: 'notice', notice_type: 'clothing_locked', content: '鞋子已锁定。', timestamp: 'time-2', turn_id: 'turn-notice' },
  ];
  const before = structuredClone(messages);
  const turns = projectStoryTurns(messages);

  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].notices, [messages[1], messages[3]]);
  assert.deepEqual(turns[0].state_changes, []);
  assert.deepEqual(messages, before);
});

test('keeps unrelated legacy messages separate and projects inline narrative usage once', () => {
  const messages = [
    { id: 'old-action', type: 'action', content: '先问路', timestamp: 'same-time' },
    { id: 'old-narrative', type: 'narrative', content: '问到了车站方向。', timestamp: 'same-time', model: 'synthetic-model', usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } },
    { id: 'old-reply', type: 'reply', content: '谢谢。', timestamp: 'same-time', speaker_id: 'char-a', display_name: '阿青' },
  ];
  const before = structuredClone(messages);
  const turns = projectStoryTurns(messages);

  assert.equal(turns.length, 3);
  assert.deepEqual(turns.map((turn) => turn.turn_id), [null, null, null]);
  assert.equal(turns[0].action.id, 'old-action');
  assert.equal(turns[1].narrative.usage, undefined);
  assert.equal(turns[1].usage.length, 1);
  assert.equal(turns[1].usage[0].source, 'legacy_narrative');
  assert.deepEqual(turns[1].usage[0].usage, { input_tokens: 8, output_tokens: 3, total_tokens: 11 });
  assert.equal(turns[2].replies[0].display_name, '阿青');
  assert.deepEqual(messages, before);
});

test('joins usage by receipt attempt ids and explicit associations, deduplicating attempts', () => {
  const turns = projectStoryTurns([
    { id: 'action-a', type: 'action', turn_id: 'turn-a', content: '开始' },
    { id: 'receipt-a', type: 'turn_receipt', turn_id: 'turn-a', call_info: { attempt_ids: ['attempt-1', 'attempt-2'] } },
    { id: 'narrative-a', type: 'narrative', turn_id: 'turn-a', content: '完成。', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
    { id: 'legacy-narrative', type: 'narrative', content: '旧记录。', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
  ], [
    { id: 'usage-1', attempt_id: 'attempt-1', purpose: 'story_turn', provider: 'synthetic', model: 'm1', usage_json: JSON.stringify({ input_tokens: 10, output_tokens: 2, total_tokens: 12 }) },
    { id: 'usage-1-duplicate', attempt_id: 'attempt-1', purpose: 'story_turn', usage_json: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
    { id: 'usage-2', attempt_id: 'attempt-2', purpose: 'story_turn', usage_json: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } },
    { id: 'usage-ignored', attempt_id: 'unrelated-attempt', usage_json: { input_tokens: 99 } },
    { id: 'usage-legacy', message_id: 'legacy-narrative', usage_json: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
  ]);

  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].usage.map((item) => item.attempt_id), ['attempt-1', 'attempt-2']);
  assert.deepEqual(turns[0].usage.map((item) => item.source), ['usage_record', 'usage_record']);
  assert.equal(turns[1].usage.length, 1);
  assert.equal(turns[1].usage[0].attempt_id, null);
  assert.equal(turns[1].usage[0].source, 'usage_record');
  assert.equal(turns[0].audit_entries.length, 0);
});

test('associates explicit turn usage and reports old generic edits without field diffs', () => {
  const turns = projectStoryTurns([
    { id: 'action-b', type: 'action', turn_id: 'turn-b', content: '继续' },
    { id: 'edit-old', type: 'edit', turn_id: 'turn-b', content: '已保存 character 状态编辑。' },
    { id: 'edit-new', type: 'edit', turn_id: 'turn-b', content: '更新关系。', diff: { before: 2, after: 3 } },
    { id: 'navigation', type: 'navigation', content: '已恢复检查点。' },
    { id: 'action-receipt', type: 'assistant_action_receipt', turn_id: 'turn-b', content: '助手建议已应用。', speaker_id: 'char-a', display_name: '阿青' },
  ], [
    { id: 'usage-turn', turn_id: 'turn-b', attempt_id: 'explicit-attempt', usage_json: { total_tokens: 5 } },
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0].usage[0].attempt_id, 'explicit-attempt');
  assert.deepEqual(turns[0].audit_entries.map((entry) => entry.type), ['edit', 'edit', 'assistant_action_receipt']);
  assert.equal(turns[0].audit_entries[0].field_diff, null);
  assert.equal(turns[0].audit_entries[0].field_diff_available, false);
  assert.deepEqual(turns[0].audit_entries[1].field_diff, { before: 2, after: 3 });
  assert.equal(turns[0].audit_entries[1].field_diff_available, true);
  assert.equal(turns[0].audit_entries[2].display_name, '阿青');
  assert.equal(turns[1].audit_entries[0].type, 'navigation');
});
