import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeIntimacyEdit } from '../../public/intimacy-editor.mjs';

test('merges edited intimacy fields while preserving extensions at both levels', () => {
  const initial = {
    note: { source: '已有设定' },
    sexualStatus: '原状态',
    totalCount: 8,
    partnerCounts: [
      { name: '甲', count: 3, note: '甲的来源', tags: ['确认'] },
      { name: '乙', count: 5, extra: { source: '乙' } }
    ]
  };
  const edits = {
    sexualStatus: '更新状态',
    totalCount: 4,
    partnerCounts: [
      { name: '甲的新名字', count: 2 },
      { name: '丙', count: 6, custom: true }
    ]
  };

  const merged = mergeIntimacyEdit(initial, edits);

  assert.deepEqual(merged, {
    note: { source: '已有设定' },
    sexualStatus: '更新状态',
    totalCount: 4,
    partnerCounts: [
      { name: '甲的新名字', count: 2, note: '甲的来源', tags: ['确认'] },
      { name: '丙', count: 6, extra: { source: '乙' }, custom: true }
    ]
  });
  assert.deepEqual(initial.partnerCounts[0], { name: '甲', count: 3, note: '甲的来源', tags: ['确认'] });
  assert.deepEqual(edits.partnerCounts[0], { name: '甲的新名字', count: 2 });
  merged.note.source = '修改返回值';
  assert.equal(initial.note.source, '已有设定');
});

test('keeps omitted fields and independently preserves explicit total count', () => {
  const initial = { identity: '已婚', untouched: '扩展' };
  const merged = mergeIntimacyEdit(initial, {
    sexualStatus: '未设定',
    totalCount: 0,
    partnerCounts: []
  });

  assert.deepEqual(merged, {
    identity: '已婚',
    untouched: '扩展',
    sexualStatus: '未设定',
    totalCount: 0,
    partnerCounts: []
  });
  assert.equal(merged.totalCount, 0);
});

test('accepts a JSON string initial value and rejects malformed JSON in Chinese', () => {
  assert.deepEqual(mergeIntimacyEdit('{"unknown":1}', {
    sexualStatus: '状态',
    totalCount: 1,
    partnerCounts: []
  }), {
    unknown: 1,
    sexualStatus: '状态',
    totalCount: 1,
    partnerCounts: []
  });
  assert.throws(() => mergeIntimacyEdit('{bad json}', {
    sexualStatus: '', totalCount: 0, partnerCounts: []
  }), /有效 JSON/u);
  assert.throws(() => mergeIntimacyEdit('[]', {
    sexualStatus: '', totalCount: 0, partnerCounts: []
  }), /JSON 对象/u);
});

test('requires non-negative integer counts and named partner rows', () => {
  const invalidEdits = [
    { sexualStatus: '', totalCount: -1, partnerCounts: [] },
    { sexualStatus: '', totalCount: 1.5, partnerCounts: [] },
    { sexualStatus: '', totalCount: 0, partnerCounts: [{ name: '甲', count: -1 }] },
    { sexualStatus: '', totalCount: 0, partnerCounts: [{ name: '甲', count: 2.5 }] },
    { sexualStatus: '', totalCount: 0, partnerCounts: [{ name: '  ', count: 0 }] },
    { sexualStatus: '', totalCount: 0, partnerCounts: {} }
  ];

  for (const edits of invalidEdits) {
    assert.throws(() => mergeIntimacyEdit({}, edits), Error);
  }
});

test('does not infer counts from identity or partner totals', () => {
  const merged = mergeIntimacyEdit({ identity: '伴侣' }, {
    sexualStatus: '未确认',
    totalCount: 0,
    partnerCounts: [{ name: '对象', count: 9 }]
  });

  assert.equal(merged.totalCount, 0);
  assert.equal(merged.partnerCounts[0].count, 9);
});
