import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshStoryCharacter } from '../../shared/domain/character-card-refresh.mjs';
import { resolveCharacterView } from '../../shared/domain/character-state-projection.mjs';

const cursor = { chapter_index: 0, active_end: 50, document_revision: 'doc-r1' };

test('refreshes profile data while retaining identity, story bindings, memories and runtime state', () => {
  const existing = {
    id: 'character-stable',
    fixed: { name: '旧名', role: '旧身份' },
    temporary: { behavior: '故事中的当前行为', holdingItem: '手里拿着故事中的信件' },
    variable: {
      clothing: { top: '故事中的外套' },
      relationship: { affection: 7, trust: 4 },
      development: [{ id: 'growth-1', text: '建立信任' }],
      memories: [
        { id: 'memory-1', text: '共同走过山路' },
        { text: '在驿站休息' }
      ]
    },
    location: { sceneId: 'scene-old', label: '北门' },
    present: false,
    sceneParticipation: { mode: 'none', reason: '离场' },
    enabled: false,
    temporaryNpc: { status: 'inactive', marker: 'keep' },
    character_state: { observations: [
      { id: 'legacy-fixed', field: 'fixed.role', value: '旧身份' },
      { id: 'runtime-top-level', field: 'temporary.holdingItem', value: '手里拿着故事中的信件', origin: 'turn', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 25 } }
    ] },
    extra: {
      preserved_extension: { nested: { old: true } },
      chuanshu: {
        preserved_extension: 'keep',
        source_evidence: { src_old: { quote: '旧引文' }, src_same: { quote: '旧版本' } },
        character_state: { observations: [
          { id: 'runtime-behavior', field: 'temporary.behavior', value: '故事中的当前行为', origin: 'turn', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 30 } },
          { id: 'runtime-clothing', field: 'variable.clothing.top', value: '故事中的外套', origin: 'turn', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 30 } },
          { id: 'old-fixed-role', field: 'fixed.role', value: '旧身份', origin: 'user', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 10 } },
          { id: 'old-generated-pose', field: 'temporary.pose.upper', value: '旧推定', origin: 'generation', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 20 } }
        ] }
      },
      legacy: { generation_claims: [{ field: 'fixed.role', marker: 'old' }], preserved_legacy_extension: true }
    }
  };
  const artifact = {
    id: 'artifact-id',
    fixed: { name: '新名', role: '新身份', description: '新卡背景' },
    temporary: { behavior: '卡片初始行为', holdingItem: '卡片里的物品' },
    variable: {
      clothing: { top: '卡片初始上衣' },
      relationship: { affection: 1 },
      development: [
        { id: 'growth-1', text: '卡片里的旧成长' },
        { id: 'growth-2', text: '学会辨认星象' }
      ],
      memories: [
        { id: 'memory-1', text: '卡片里的旧记忆' },
        { id: 'memory-2', text: '在驿站休息' },
        { id: 'memory-3', text: '看见流星' }
      ]
    },
    location: { sceneId: 'artifact-scene', label: '卡片地点' },
    present: true,
    sceneParticipation: { mode: 'local' },
    enabled: true,
    temporaryNpc: { status: 'active' },
    extra: {
      chuanshu: {
        source_evidence: { src_new: { quote: '新引文' }, src_same: { quote: '新版本' } },
        character_state: { version: 1, observations: [
          { id: 'artifact-role', field: 'fixed.role', value: '新身份', origin: 'generation', application_status: 'applied', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 20 } },
          { id: 'artifact-clothing', field: 'variable.clothing.top', value: '卡片初始上衣', origin: 'generation', application_status: 'applied', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 20 }, evidence_refs: ['src_new'] }
        ] }
      },
      legacy: { generation_claims: [{ field: 'fixed.role', marker: 'artifact' }] }
    }
  };
  const beforeExisting = structuredClone(existing);
  const beforeArtifact = structuredClone(artifact);

  const refreshed = refreshStoryCharacter(existing, artifact);

  assert.equal(refreshed.id, 'character-stable');
  assert.deepEqual(refreshed.location, existing.location);
  assert.equal(refreshed.present, false);
  assert.deepEqual(refreshed.sceneParticipation, existing.sceneParticipation);
  assert.equal(refreshed.enabled, false);
  assert.deepEqual(refreshed.temporaryNpc, existing.temporaryNpc);
  assert.deepEqual(refreshed.fixed, artifact.fixed);
  assert.deepEqual(refreshed.variable.relationship, existing.variable.relationship);
  assert.deepEqual(refreshed.variable.development, [existing.variable.development[0], artifact.variable.development[1]]);
  assert.deepEqual(refreshed.variable.memories, [
    existing.variable.memories[0], existing.variable.memories[1], artifact.variable.memories[2]
  ]);
  assert.equal(refreshed.temporary.behavior, existing.temporary.behavior);
  assert.equal(refreshed.temporary.holdingItem, existing.temporary.holdingItem);
  assert.equal(refreshed.variable.clothing.top, existing.variable.clothing.top);
  assert.deepEqual(refreshed.extra.preserved_extension, existing.extra.preserved_extension);
  assert.equal(refreshed.extra.chuanshu.preserved_extension, 'keep');
  assert.deepEqual(refreshed.extra.chuanshu.source_evidence.src_old, { quote: '旧引文' });
  assert.deepEqual(refreshed.extra.chuanshu.source_evidence.src_new, { quote: '新引文' });
  assert.deepEqual(refreshed.extra.chuanshu.source_evidence.src_same, { quote: '新版本' });
  assert.deepEqual(refreshed.extra.legacy.generation_claims, artifact.extra.legacy.generation_claims);
  assert.equal(refreshed.extra.legacy.preserved_legacy_extension, true);
  assert.equal(refreshed.character_state, undefined);

  const observations = refreshed.extra.chuanshu.character_state.observations;
  assert.ok(observations.some((item) => item.id === 'runtime-behavior'));
  assert.ok(observations.some((item) => item.id === 'runtime-top-level'));
  assert.ok(observations.some((item) => item.id === 'artifact-role'));
  assert.ok(!observations.some((item) => item.id === 'old-fixed-role'));
  assert.ok(!observations.some((item) => item.id === 'old-generated-pose'));
  const view = resolveCharacterView(refreshed, cursor, { audience: 'story_reader' });
  assert.equal(view.fixed.role, '新身份');
  assert.equal(view.temporary.behavior, '故事中的当前行为');
  assert.equal(view.variable.clothing.top, '故事中的外套');
  assert.equal(view.provenance_by_path['fixed.role'].origin, 'generation');
  assert.deepEqual(existing, beforeExisting);
  assert.deepEqual(artifact, beforeArtifact);
});

test('keeps future artifact provenance future and drops superseded fixed observations', () => {
  const existing = {
    fixed: { name: '林遥', description: '旧资料' },
    extra: {
      chuanshu: { character_state: { observations: [
        { id: 'old-description', field: 'fixed.description', value: '旧资料', origin: 'user', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 10 } }
      ] } },
      legacy: { generation_claims: [{ field: 'fixed.description', marker: 'old' }] }
    }
  };
  const future = { document_revision: 'doc-r1', chapter_index: 0, offset: 90 };
  const artifact = {
    fixed: { name: '林遥', description: '后文才揭示的身份' },
    temporary: {},
    variable: {},
    extra: {
      chuanshu: {
        source_evidence: { src_future: { quote: '后文引文' } },
        character_state: { observations: [
          { id: 'future-description', field: 'fixed.description', value: '后文才揭示的身份', origin: 'generation', application_status: 'applied', known_from: future, evidence_refs: ['src_future'] }
        ] }
      },
      legacy: { generation_claims: [{ field: 'fixed.description', citations: [{ document_revision: 'doc-r1', chapter_index: 0, end: 90 }] }] }
    }
  };

  const refreshed = refreshStoryCharacter(existing, artifact);
  const view = resolveCharacterView(refreshed, cursor, { audience: 'story_reader' });

  assert.equal(view.fixed.description, undefined);
  assert.ok(view.unavailable_paths.some((item) => item.path === 'fixed.description' && item.status === 'future'));
  assert.deepEqual(refreshed.extra.chuanshu.character_state.observations, artifact.extra.chuanshu.character_state.observations);
  assert.deepEqual(refreshed.extra.legacy.generation_claims, artifact.extra.legacy.generation_claims);
});

test('uses new artifact temporary state when there is no runtime observation to restore', () => {
  const existing = {
    fixed: { name: '林遥' },
    temporary: { pose: { upper: '旧推定姿态' } },
    variable: {},
    character_state: { observations: [
      { id: 'old-top-level-fixed', field: 'fixed.role', value: '旧角色' }
    ] },
    extra: { chuanshu: { character_state: { observations: [
      { id: 'old-generated-pose', field: 'temporary.pose.upper', value: '旧推定姿态', origin: 'generation', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 10 } }
    ] } } }
  };
  const artifact = {
    fixed: { name: '林遥', role: '旅人' },
    temporary: { pose: { upper: '新的初始姿态' } },
    variable: {},
    extra: {
      chuanshu: { character_state: { observations: [
        { id: 'new-generated-pose', field: 'temporary.pose.upper', value: '新的初始姿态', origin: 'generation', application_status: 'applied', known_from: { document_revision: 'doc-r1', chapter_index: 0, offset: 20 } }
      ] } },
      legacy: { generation_claims: [{ field: 'temporary.pose.upper', marker: 'new-artifact' }] }
    }
  };

  const refreshed = refreshStoryCharacter(existing, artifact);
  const view = resolveCharacterView(refreshed, cursor, { audience: 'story_reader' });

  assert.equal(refreshed.temporary.pose.upper, '新的初始姿态');
  assert.equal(view.temporary.pose.upper, '新的初始姿态');
  assert.ok(!refreshed.extra.chuanshu.character_state.observations.some((item) => item.id === 'old-generated-pose'));
  assert.equal(refreshed.character_state, undefined);
});

test('refresh preserves explicit user field locks and accepts same-branch legacy user observations conservatively', () => {
  const existing = {
    fixed: { name: '林遥', role: '用户核定的身份', description: '' },
    temporary: { behavior: '旧行为' },
    variable: {},
    extra: { chuanshu: {
      field_locks: { 'fixed.role': { locked: true, origin: 'user' } },
      character_state: { observations: [
        { id: 'user-description', field: 'fixed.description', value: '', origin: 'user', branch_id: 'branch-a' },
        { id: 'other-branch-description', field: 'fixed.description', value: '别的分支描述', origin: 'user', branch_id: 'branch-b' }
      ] }
    } }
  };
  const artifact = {
    fixed: { name: '林遥', role: '新资料身份', description: '模型补齐的描述' },
    temporary: { behavior: '新初始行为' }, variable: {},
    extra: { chuanshu: { field_locks: { 'fixed.role': { locked: false, origin: 'artifact' } } } }
  };

  const refreshed = refreshStoryCharacter(existing, artifact, { branchId: 'branch-a' });
  assert.equal(refreshed.fixed.role, '用户核定的身份');
  assert.equal(refreshed.fixed.description, '', 'an intentional user-cleared value remains protected');
  assert.equal(refreshed.temporary.behavior, '新初始行为', 'an observation from another branch does not create a lock');
  assert.equal(refreshed.extra.chuanshu.field_locks['fixed.role'].origin, 'user');
  assert.equal(refreshed.extra.chuanshu.field_locks['fixed.description'].migrated_from_observation, 'user-description');

  const refreshedFromOtherBranch = refreshStoryCharacter(existing, artifact, { branchId: 'branch-b' });
  assert.equal(refreshedFromOtherBranch.fixed.role, '用户核定的身份', 'explicit locks remain active across branch navigation');
  assert.equal(refreshedFromOtherBranch.fixed.description, '模型补齐的描述', 'legacy user observations are not migrated from a different branch');
});

test('restores only safe temporary and variable runtime paths', () => {
  const existing = {
    id: 'stable-id',
    profile: '旧 profile',
    temporary: JSON.parse('{"__proto__":{"marker":"旧 proto"},"constructor":{"marker":"旧 constructor"},"prototype":{"marker":"旧 prototype"},"behavior":"故事行为"}'),
    variable: JSON.parse('{"__proto__":{"marker":"旧 proto"},"constructor":{"marker":"旧 constructor"},"prototype":{"marker":"旧 prototype"}}'),
    extra: { guard: { value: '旧 extra' } },
    character_state: { observations: [
      { id: 'root-profile', field: 'profile', value: '旧 profile', origin: 'turn' }
    ] }
  };
  existing.extra.chuanshu = { character_state: { observations: [
    { id: 'root-extra', field: 'extra.guard.value', value: '旧 extra', origin: 'turn' },
    { id: 'proto-temp', field: 'temporary.__proto__.marker', value: '旧 proto', origin: 'turn' },
    { id: 'constructor-temp', field: 'temporary.constructor.marker', value: '旧 constructor', origin: 'turn' },
    { id: 'prototype-temp', field: 'temporary.prototype.marker', value: '旧 prototype', origin: 'turn' },
    { id: 'proto-variable', field: 'variable.__proto__.marker', value: '旧 proto', origin: 'turn' },
    { id: 'constructor-variable', field: 'variable.constructor.marker', value: '旧 constructor', origin: 'turn' },
    { id: 'prototype-variable', field: 'variable.prototype.marker', value: '旧 prototype', origin: 'turn' },
    { id: 'runtime-behavior', field: 'temporary.behavior', value: '故事行为', origin: 'turn' }
  ] } };
  const artifact = {
    id: 'artifact-id',
    profile: '新 profile',
    temporary: JSON.parse('{"__proto__":{"marker":"新 proto"},"constructor":{"marker":"新 constructor"},"prototype":{"marker":"新 prototype"},"behavior":"卡片行为"}'),
    variable: JSON.parse('{"__proto__":{"marker":"新 proto"},"constructor":{"marker":"新 constructor"},"prototype":{"marker":"新 prototype"}}'),
    extra: { guard: { value: '新 extra' } }
  };

  const refreshed = refreshStoryCharacter(existing, artifact);
  const observations = refreshed.extra.chuanshu.character_state.observations;

  assert.equal(refreshed.profile, '新 profile');
  assert.equal(refreshed.extra.guard.value, '新 extra');
  assert.equal(refreshed.temporary.behavior, '故事行为');
  assert.equal(refreshed.temporary.__proto__.marker, '新 proto');
  assert.equal(refreshed.temporary.constructor.marker, '新 constructor');
  assert.equal(refreshed.temporary.prototype.marker, '新 prototype');
  assert.equal(refreshed.variable.__proto__.marker, '新 proto');
  assert.equal(refreshed.variable.constructor.marker, '新 constructor');
  assert.equal(refreshed.variable.prototype.marker, '新 prototype');
  assert.ok(observations.every((item) => item.id === 'runtime-behavior'));
  assert.equal(Object.getPrototypeOf(refreshed.temporary), Object.prototype);
  assert.equal(Object.getPrototypeOf(refreshed.variable), Object.prototype);
});

test('refresh preserves confirmed intimacy counts and partner extensions',()=>{
  const previous={id:'a',fixed:{name:'甲'},variable:{intimacy:{sexualStatus:'已确认',totalCount:9,partnerCounts:[{name:'乙',count:9,custom:'保留'}],customLedger:true}}};
  const incoming={id:'other',fixed:{name:'甲'},variable:{intimacy:{sexualStatus:'',totalCount:0,partnerCounts:[]}}};
  const refreshed=refreshStoryCharacter(previous,incoming);assert.deepEqual(refreshed.variable.intimacy,previous.variable.intimacy);
});

test('refresh preserves story edits and switch state and adds newly supported memories or conditions just once',()=>{
  const old={id:'a',fixed:{name:'阿青'},temporary:{},variable:{memories:[{id:'m',text:'亲自确认的往事'}],possibilities:[{id:'p',condition:'受压',prompt:'手动修订',enabled:true}]}};
  const card=structuredClone(old);
  card.variable.memories[0].text='旧版本';card.variable.memories.push({id:'m2',text:'另一段经历'});
  Object.assign(card.variable.possibilities[0],{prompt:'原版',enabled:false});
  card.variable.possibilities.push({id:'p2',condition:'安心',prompt:'松一口气',enabled:false});
  const fresh=refreshStoryCharacter(refreshStoryCharacter(old,card),card);
  assert.deepEqual(fresh.variable.memories,[old.variable.memories[0],card.variable.memories[1]]);
  assert.deepEqual(fresh.variable.possibilities,[old.variable.possibilities[0],card.variable.possibilities[1]]);
});
