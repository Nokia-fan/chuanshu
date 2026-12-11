import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeArchiveActionPlan } from '../../server/services/archive-action-plan.mjs';

test('archive assistant can propose a numeric value update by existing path', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '把阿青的自定义关系值调整为 27。',
    actions: [{
      type: 'set_numeric_value', summary: '调整阿青的自定义关系值', scope: 'character', character_id: 'aqing',
      path: ['variable', 'relationship', 'customMetric'], value: 27
    }]
  });
  assert.deepEqual(plan.actions[0], {
    type: 'set_numeric_value', summary: '调整阿青的自定义关系值', scope: 'character', character_id: 'aqing',
    path: ['variable', 'relationship', 'customMetric'], value: 27
  });
});

test('archive assistant can edit one fixed character-card field', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '把阿青的背景改成通用身份描述。',
    actions: [{ type: 'edit_character', summary: '编辑阿青背景', character_id: 'aqing', patch: { fixed: { background: '来自旧城的旅人。' } } }],
  });
  assert.deepEqual(plan.actions[0].patch, { fixed: { background: '来自旧城的旅人。' } });
  assert.throws(() => normalizeArchiveActionPlan({
    reply: '修改背景。',
    actions: [{ type: 'edit_character', summary: '添加来源文字', character_id: 'aqing', patch: { fixed: { background: '推测她来自旧城。' } } }],
  }), /来源说明/u);
});

test('archive assistant can propose removing one character from the current story roster', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '我会先检查存档引用，确认后才移出当前故事。',
    actions: [{ type: 'remove_character', summary: '从当前存档移出阿青', character_id: 'character-aqing' }],
  });
  assert.deepEqual(plan.actions[0], {
    type: 'remove_character', summary: '从当前存档移出阿青', character_id: 'character-aqing',
  });
  assert.throws(() => normalizeArchiveActionPlan({ reply: 'x', actions: [{
    type: 'remove_character', summary: '移出角色', character_id: 'character-aqing', force: true,
  }] }), /不支持的字段/u);
});

test('archive assistant validates fixed character-card field types without field-length or keyword-count caps', () => {
  const base = { type: 'edit_character', summary: '编辑阿青背景', character_id: 'aqing' };
  for (const fixed of [
    { background: 12 },
    { personalityKeywords: [] },
    { personalityKeywords: ['细心', ''] },
    { background: '新的背景。', role: '不允许批量修改' },
  ]) {
    assert.throws(() => normalizeArchiveActionPlan({ reply: '修改角色卡资料', actions: [{ ...base, patch: { fixed } }] }));
  }
  const keywords = normalizeArchiveActionPlan({ reply: '调整关键词', actions: [{
    ...base, patch: { fixed: { personalityKeywords: ['  细心  ', '观察力'] } },
  }] });
  assert.deepEqual(keywords.actions[0].patch.fixed.personalityKeywords, ['细心', '观察力']);

  const longBackground = `通用来历与重要关系。${'稳定身份信息。'.repeat(2500)}`;
  const manyUsefulKeywords = Array.from({ length: 30 }, (_, index) => `有用身份特征${index + 1}${'（长期稳定）'.repeat(20)}`);
  const unboundedProfile = normalizeArchiveActionPlan({ reply: '保留这段有用的通用背景资料。', actions: [{
    ...base, patch: { fixed: { background: longBackground } },
  }] });
  assert.equal(unboundedProfile.actions[0].patch.fixed.background, longBackground);
  const unboundedKeywords = normalizeArchiveActionPlan({ reply: '保留全部有用的身份关键词。', actions: [{
    ...base, patch: { fixed: { identityKeywords: manyUsefulKeywords } },
  }] });
  assert.deepEqual(unboundedKeywords.actions[0].patch.fixed.identityKeywords, manyUsefulKeywords);
});

test('archive assistant rejects unsafe numeric scopes, paths, and values', () => {
  for (const action of [
    { type: 'set_numeric_value', summary: 'x', scope: 'session', path: ['revision'], value: 3 },
    { type: 'set_numeric_value', summary: 'x', scope: 'world', path: ['constructor', 'prototype'], value: 3 },
    { type: 'set_numeric_value', summary: 'x', scope: 'player', path: ['customMetric'], value: Number.NaN }
  ]) assert.throws(() => normalizeArchiveActionPlan({ reply: '修改数值', actions: [action] }));
});

test('archive assistant proposes canonical decision cards with JSON state and an enabled default', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '新增一条调查规则。',
    actions: [{
      type: 'append_world_item', summary: '新增调查规则', bucket: 'decisionCards',
      item: { name: '先核实再行动', instructions: '只使用已经确认的线索。', state: { count: 0, seen: ['车票'] } },
    }],
  });
  assert.deepEqual(plan.actions[0].item, {
    name: '先核实再行动', instructions: '只使用已经确认的线索。',
    state: { count: 0, seen: ['车票'] }, enabled: true,
    id: plan.actions[0].item.id,
  });
  assert.match(plan.actions[0].item.id, /^[0-9a-f-]{36}$/u);
  assert.throws(() => normalizeArchiveActionPlan({ reply: 'x', actions: [{
    type: 'append_world_item', summary: '旧结构', bucket: 'decisionCards',
    item: { title: '选择', content: '来自原文的可选方向。', triggers: ['询问'] },
  }] }), /不支持的字段/u);
});

test('archive assistant can propose bounded versioned authoring command batches', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '我先为你准备一条规则卡草案，应用前会显示差异。',
    actions: [{
      type: 'authoring_commands', summary: '新增核实规则', commands: [{
        id: 'create-rule-1', op: 'create', entity_type: 'decision_card', entity_id: 'verify-before-action',
        patch: { name: '先核实再行动', instructions: '只使用已经确认的线索。', state: { checked: false }, enabled: true },
      }],
    }],
  });
  assert.deepEqual(plan.actions[0].commands, [{
    id: 'create-rule-1', op: 'create', entity_type: 'decision_card', entity_id: 'verify-before-action',
    patch: { name: '先核实再行动', instructions: '只使用已经确认的线索。', state: { checked: false }, enabled: true },
  }]);
  for (const commands of [
    [], Array.from({ length: 21 }, (_, index) => ({ id: `c${index}`, op: 'delete', entity_type: 'memory', entity_id: `m${index}` })),
    [{ id: 'same', op: 'delete', entity_type: 'memory', entity_id: 'm1' }, { id: 'same', op: 'delete', entity_type: 'memory', entity_id: 'm2' }],
    [{ id: 'x', op: 'create', entity_type: 'story', entity_id: 's1' }],
  ]) assert.throws(() => normalizeArchiveActionPlan({ reply: 'x', actions: [{ type: 'authoring_commands', summary: 'x', commands }] }));
});

test('archive assistant accepts a single stable-ID decision-card delete command', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '我会先显示将删除的规则卡及其差异。',
    actions: [{ type: 'authoring_commands', summary: '删除旧规则卡', commands: [{ id: 'delete-rule', op: 'delete', entity_type: 'decision_card', entity_id: 'rule-1' }] }],
  });
  assert.deepEqual(plan.actions[0].commands, [{ id: 'delete-rule', op: 'delete', entity_type: 'decision_card', entity_id: 'rule-1' }]);
});

test('archive assistant normalizes character-card generation proposals with bounded defaults', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '我会根据选定章节准备角色卡提案。',
    actions: [{
      type: 'generate_character_cards', summary: '生成角色卡提案', intent: 'add',
      target_names: ['阿青', '阿青', '小满'], selected_chapter_indices: [3, 1, 3, 0],
    }],
  });
  assert.deepEqual(plan.actions[0], {
    type: 'generate_character_cards', summary: '生成角色卡提案', intent: 'add',
    target_names: ['阿青', '小满'], selected_chapter_indices: [3, 1, 0], candidate_limit: 1, input_budget: 12000,
  });
});

test('archive assistant normalizes a complete inline character-card proposal with server-resolved citation IDs', () => {
  const character = {
    cardVersion: 2, schemaVersion: 'rumu-parity-v1', id: 'model-chosen-id',
    fixed: { name: '林遥', role: '旅人', appearance: '眉眼清秀。' },
    temporary: { behavior: '等待互动' },
    variable: { relationship: { affection: 0, trust: 0, familiarity: 0 } },
  };
  const plan = normalizeArchiveActionPlan({
    reply: '角色卡已准备好，查看来源后可以导入。',
    actions: [{
      type: 'import_character_card', summary: '新增林遥角色卡', character,
      citations: [{ id: 'E1' }],
      field_evidence: [{ field: 'fixed.name', citation_ids: ['E1'] }],
      inferred_fields: [{ field: 'fixed.appearance', rationale: '按人物设定补全稳定外观。', citation_ids: ['E1'] }],
    }],
  });
  assert.equal(plan.actions[0].type, 'import_character_card');
  assert.deepEqual(plan.actions[0].citations, [{ id: 'E1' }]);
  assert.equal(plan.actions[0].character.id, 'model-chosen-id');
  assert.deepEqual(plan.actions[0].inferred_fields[0], {
    field: 'fixed.appearance', rationale: '按人物设定补全稳定外观。', citation_ids: ['E1'],
  });
  assert.throws(() => normalizeArchiveActionPlan({ reply: 'x', actions: [{
    type: 'import_character_card', summary: '新增角色', character,
    citations: [{ id: 'E1', start: 0, end: 3 }],
    field_evidence: [{ field: 'fixed.name', citation_ids: ['E1'] }],
  }] }), /不能自行提供原文坐标/u);
  assert.throws(() => normalizeArchiveActionPlan({ reply: 'x', actions: [{
    type: 'import_character_card', summary: '新增角色', character,
    citations: [{ id: 'E1' }],
    inferred_fields: [{ field: 'fixed.name', rationale: '猜测姓名。', citation_ids: ['E1'] }],
  }] }), /不允许创作推定/u);
});

test('archive assistant validates refresh targets and explicit character-card generation bounds', () => {
  const plan = normalizeArchiveActionPlan({
    reply: '准备刷新阿青的角色卡。',
    actions: [{
      type: 'generate_character_cards', summary: '刷新角色卡', intent: 'refresh',
      target_names: ['阿青'], target_character_id: 'character-1', selected_chapter_indices: [],
      candidate_limit: 5, input_budget: 100000,
    }],
  });
  assert.deepEqual(plan.actions[0], {
    type: 'generate_character_cards', summary: '刷新角色卡', intent: 'refresh',
    target_names: ['阿青'], target_character_id: 'character-1', selected_chapter_indices: [],
    candidate_limit: 5, input_budget: 100000,
  });
});

test('archive assistant rejects malformed character-card generation proposals', () => {
  const base = {
    type: 'generate_character_cards', summary: '生成角色卡', intent: 'add', target_names: ['阿青'],
  };
  for (const action of [
    { ...base, intent: 'delete' },
    { ...base, target_names: [] },
    { ...base, target_names: Array.from({ length: 6 }, (_, index) => `角色${index}`) },
    { ...base, target_names: ['   '] },
    { ...base, target_names: ['a'.repeat(121)] },
    { ...base, target_names: [1] },
    { ...base, intent: 'refresh' },
    { ...base, intent: 'refresh', target_character_id: 'c1', target_names: ['阿青', '小满'] },
    { ...base, target_character_id: 'c1' },
    { ...base, selected_chapter_indices: Array.from({ length: 25 }, (_, index) => index) },
    { ...base, selected_chapter_indices: [-1] },
    { ...base, selected_chapter_indices: [Number.MAX_SAFE_INTEGER + 1] },
    { ...base, selected_chapter_indices: [1.5] },
    { ...base, candidate_limit: 0 },
    { ...base, candidate_limit: 1.5 },
    { ...base, input_budget: 100001 },
    { ...base, input_budget: 0 },
    { ...base, unexpected: true },
  ]) assert.throws(() => normalizeArchiveActionPlan({ reply: 'x', actions: [action] }));
});

test('archive assistant does not allow character entities in generic authoring commands', () => {
  assert.throws(() => normalizeArchiveActionPlan({ reply: 'x', actions: [{
    type: 'authoring_commands', summary: '生成角色卡', commands: [{
      id: 'create-character', op: 'create', entity_type: 'character', entity_id: 'character-1',
    }],
  }] }), /不受支持/u);
});
