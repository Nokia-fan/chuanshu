import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAuthoringCommands, formatAuthoringPreview } from '../../public/archive-editor.mjs';

test('archive editor emits stable typed create, update, delete, and profile commands', () => {
  const commands = buildAuthoringCommands({
    worldbook: [{ id: 'old-book', name: '旧名', pattern: 'a', content: '旧内容', enabled: true }],
    records: [{ id: 'old-record', title: '保留', content: '之前' }],
  }, {
    worldbook: [{ id: 'old-book', name: '新名', pattern: 'a', content: '旧内容', enabled: false }, { name: '新书', pattern: 'b', content: '正文' }],
    records: [],
    memoryConfig: { max_items: 20 },
  }, { idFactory: (type) => `${type}-generated` });

  assert.deepEqual(commands.map(({ entity_type, op, entity_id }) => [entity_type, op, entity_id]), [
    ['world_profile', 'update', 'world'],
    ['worldbook', 'update', 'old-book'],
    ['worldbook', 'create', 'worldbook-generated'],
    ['record', 'delete', 'old-record'],
  ]);
  assert.deepEqual(commands[1].patch, { name: '新名', enabled: false });
});

test('archive editor orders dependent event deletes before their prerequisite', () => {
  const commands = buildAuthoringCommands({
    events: {
      parent: { id: 'parent', title: '父事件' },
      child: { id: 'child', title: '子事件', prerequisite_event_ids: ['parent'] },
    },
  }, { events: [] });
  assert.deepEqual(commands.map((command) => command.entity_id), ['child', 'parent']);
});

test('archive editor writes changed world and unbound player text through typed profile commands', () => {
  const commands = buildAuthoringCommands({ background: '旧世界背景', player: { name: '玩家', role: '学生', location: 'room-1' } }, {
    background: '新世界背景', playerProfile: { name: '林澈', role: '学生' },
  });
  assert.deepEqual(commands.map(({ entity_type, entity_id, patch }) => [entity_type, entity_id, patch]), [
    ['world_profile', 'world', { background: '新世界背景' }],
    ['player_profile', 'player', { name: '林澈' }],
  ]);
});

test('archive editor rejects duplicate IDs and unsupported authoring partitions', () => {
  assert.throws(() => buildAuthoringCommands({}, { records: [{ id: 'same' }, { id: 'same' }] }), /重复 ID/u);
  assert.throws(() => buildAuthoringCommands({}, { characters: [] }), /不支持/u);
});

test('authoring preview shows complete before and after values for approval', () => {
  const preview = formatAuthoringPreview([{
    entity_type: 'record', entity_id: 'record-1',
    before: { content: '旧纪事' }, after: { content: '新纪事' },
  }], { revision: 5 });
  assert.equal(preview.complete, true);
  assert.match(preview.text, /基于故事修订 5/u);
  assert.match(preview.text, /修改前：\{\n  "content": "旧纪事"\n\}/u);
  assert.match(preview.text, /修改后：\{\n  "content": "新纪事"\n\}/u);
});

test('authoring preview refuses to apply a batch whose full diff cannot fit', () => {
  const preview = formatAuthoringPreview([{
    entity_type: 'record', entity_id: 'record-1', before: null, after: { content: '中'.repeat(25) },
  }], { maxBytes: 120, revision: 5 });
  assert.equal(preview.complete, false);
  assert.equal(preview.omitted, 1);
  assert.match(preview.text, /请减少本批变更/u);
});
