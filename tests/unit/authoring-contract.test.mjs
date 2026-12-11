import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAuthoringEntity, normalizeAuthoringPatch } from '../../shared/domain/authoring-contract.mjs';

test('worldbook entries require a compilable pattern and retain legacy trigger fields', () => {
  assert.deepEqual(normalizeAuthoringEntity('worldbook', {
    name: '来信', pattern: '拆开信|读出信', content: '信件内容。', triggers: ['拆开信'], source_range: { chapter_index: 1 },
  }, { id: 'letter', creating: true }), {
    name: '来信', pattern: '拆开信|读出信', content: '信件内容。', triggers: ['拆开信'], source_range: { chapter_index: 1 }, id: 'letter',
  });
  assert.throws(() => normalizeAuthoringEntity('worldbook', {
    name: '坏正则', pattern: '[', content: '不能保存。',
  }, { id: 'broken', creating: true }), /正则表达式/u);
  assert.throws(() => normalizeAuthoringEntity('worldbook', {
    name: '缺触发', content: '不能静默使用全匹配。',
  }, { id: 'missing-pattern', creating: true }), /pattern/u);
});

test('authoring patches reject identifiers and unsupported fields', () => {
  assert.throws(() => normalizeAuthoringPatch('event', { id: 'changed-id', title: '新标题' }), /不支持的字段/u);
  assert.throws(() => normalizeAuthoringPatch('record', { raw_sql: 'select 1' }), /不支持的字段/u);
});

test('schedules follow the runtime schedule shape and bounded time contract', () => {
  const schedule = normalizeAuthoringEntity('schedule', {
    name: '白日作息', targetCharacterIds: ['aqing'], days: [1, 2, 3],
    timeRange: { start: '08:00', end: '24:00' }, destination: { locationId: 'inn-room' },
  }, { id: 'weekday', creating: true });
  assert.equal(schedule.id, 'weekday');
  assert.deepEqual(schedule.targetCharacterIds, ['aqing']);
  assert.throws(() => normalizeAuthoringEntity('schedule', {
    name: '无效时间', timeRange: { start: '24:00', end: '08:00' },
  }, { id: 'bad-time', creating: true }), /HH:mm/u);
});

test('spatial-link authoring contract requires stable endpoints and rejects unsupported metadata edits', () => {
  assert.deepEqual(normalizeAuthoringEntity('spatial_link', {
    aId: 'room-a', bId: 'room-b', doorState: 'closed', travelMinutes: 5,
  }, { id: 'link-a-b', creating: true }), {
    aId: 'room-a', bId: 'room-b', doorState: 'closed', travelMinutes: 5, id: 'link-a-b',
  });
  assert.throws(() => normalizeAuthoringEntity('spatial_link', { aId: 'room-a' }, { id: 'incomplete', creating: true }), /bId/u);
  assert.throws(() => normalizeAuthoringPatch('spatial_link', { id: 'replacement' }), /不支持的字段/u);
  assert.throws(() => normalizeAuthoringPatch('spatial_link', { revision: 99 }), /不支持的字段/u);
});

test('JSON extension payloads reject prototype and non-finite values', () => {
  const polluted = JSON.parse('{"name":"safe","pattern":"x","content":"y","extra":{"__proto__":{"polluted":true}}}');
  assert.throws(() => normalizeAuthoringEntity('worldbook', polluted, { id: 'safe', creating: true }), /受保护字段/u);
  assert.throws(() => normalizeAuthoringEntity('memory', { text: 'fact', importance: Number.NaN }, { id: 'fact', creating: true }), /非有限数值/u);
});
