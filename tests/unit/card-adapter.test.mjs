import test from "node:test";
import assert from "node:assert/strict";

import {
  convertCard,
  detectCardFormat,
  toCharacterTemplate,
  toFlatCharacter,
  toGroupedCard,
  validateCard,
} from "../../shared/domain/card-adapter.mjs";

const clone = (value) => structuredClone(value);

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const groupedFixture = {
  cardVersion: 2,
  schemaVersion: "rumu-parity-v1",
  id: "character-1",
  fixed: {
    name: "林青",
    gender: "女",
    role: "同伴",
    description: "完整描述",
    background: "背景",
    firstMessage: "你好",
    age: "推定约二十岁",
    appearance: { text: "齐肩发", source: ["chapter-1"] },
    unknownFixedField: { kept: true },
  },
  temporary: {
    location: { locationId: "room-1", path: ["宅邸", "书房"] },
    present: false,
    expression: "微笑",
    pose: { upper: "坐着", lower: "交叠双腿", extraPose: 4 },
    effects: [{ id: "e1", label: "雨湿", durationValue: "离开建筑", spatialScope: { kind: "building", refId: "home" }, extraEffect: 1 }],
    unknownTemporaryField: [1, 2],
  },
  variable: {
    clothing: { top: "白衬衫", other: "徽章", customLayer: "围巾" },
    relationship: { affection: 5, trust: 2, familiarity: 1, customMetric: 9 },
    intimacy: { sexualStatus: "unknown", totalCount: 0, partnerCounts: [], extension: "keep" },
    memories: [{ text: "第一次见面", time: "2031-01-01T00:00:00Z", evidence: "keep" }],
    socialIdentity: "青梅竹马",
    residentLocation: { path: ["宅邸"] },
    unknownVariableField: { alive: true },
  },
  media: { avatar: { ref: "media:avatar", digest: "sha256:abc" }, expressions: { smile: "media:smile" }, futureMediaKey: ["retained"] },
  extra: {
    chuanshu: {
      gender: "女",
      inferred_fields: ["age"],
      inference_rationales: { age: "由年级与经历推定" },
      generation_claims: [{ field: "appearance", evidence: [{ chapterId: "chapter-1", start: 2, end: 9 }] }],
      custom: { preserved: true },
    },
    runtime_state: {
      outfitId: "winter",
      outfitBase: { clothing: { coat: "blue" }, media: { body: "media:body" }, extension: true },
      sceneActivity: { lastSeenAt: "2031-01-01T00:00:00Z", customClock: 2 },
      customRuntime: "keep",
    },
    unknownExtraNamespace: { value: 17 },
  },
  unknownRootExtension: { source: "legacy-v2" },
};

test("grouped → flat → grouped preserves fields, extra, media, gender and runtime extensions", () => {
  const input = clone(groupedFixture);
  const original = clone(input);
  const frozen = deepFreeze(input);

  assert.equal(detectCardFormat(frozen), "grouped");
  assert.equal(validateCard(frozen).valid, true);

  const flatResult = toFlatCharacter(frozen);
  assert.equal(flatResult.success, true);
  assert.equal(flatResult.payload.id, "character-1");
  assert.equal(flatResult.payload.gender, "女");
  assert.deepEqual(flatResult.payload.profile.outfitId, "winter");
  assert.deepEqual(flatResult.payload.profile.outfitBase, groupedFixture.extra.runtime_state.outfitBase);
  assert.deepEqual(flatResult.payload.sceneActivity, groupedFixture.extra.runtime_state.sceneActivity);
  assert.deepEqual(flatResult.payload.media, groupedFixture.media);
  assert.deepEqual(flatResult.payload.extra, groupedFixture.extra);

  const backResult = toGroupedCard(flatResult.payload);
  assert.equal(backResult.success, true);
  assert.deepEqual(backResult.payload, original);
  assert.deepEqual(input, original);
});

test("flat → grouped → flat preserves unknown profile/root fields and all extension data", () => {
  const input = {
    id: "flat-7",
    name: "周宁",
    gender: "不明",
    role: "调查者",
    description: "介绍",
    background: "设定",
    firstMessage: "开始",
    profile: {
      age: "未知但已推定",
      expressionKey: "relieved",
      effects: [{ id: "fx", durationType: "turns", remainingTurns: 2, customEffect: true }],
      outfitId: "casual",
      outfitBase: { clothing: { top: "shirt" }, unknown: 1 },
      evidenceBundle: { inferred_fields: ["age"], inference_rationales: { age: "文本线索" } },
      futureProfileField: { kept: true },
    },
    location: { path: ["车站"] },
    present: true,
    sceneActivity: { lastActionAt: "2032-04-05T06:07:08Z", futureRuntimeField: "keep" },
    media: { portraits: ["media:1"], futureMediaField: { kept: true } },
    extra: { chuanshu: { gender: "女", inferred_fields: ["height"] }, runtime_state: { other: "kept" }, futureExtra: [5] },
    futureRootField: { kept: true },
  };
  const original = clone(input);
  deepFreeze(input);

  assert.equal(validateCard(input).valid, true);
  const grouped = toGroupedCard(input);
  assert.equal(grouped.success, true);
  assert.equal(grouped.payload.fixed.gender, "不明");
  assert.deepEqual(grouped.payload.temporary.effects, input.profile.effects);
  assert.equal(grouped.payload.temporary.expressionKey, "relieved");
  assert.deepEqual(grouped.payload.extra.chuanshu, input.extra.chuanshu);
  assert.deepEqual(grouped.payload.extra.runtime_state.outfitId, "casual");
  assert.deepEqual(grouped.payload.extra.runtime_state.sceneActivity, input.sceneActivity);

  const flat = toFlatCharacter(grouped.payload);
  assert.equal(flat.success, true);
  assert.deepEqual(flat.payload, original);
});

test("template shell and nested card round trip without losing outer extensions", () => {
  const template = {
    id: "template-2",
    kind: "character",
    name: "青",
    updatedAt: "2033-01-02T03:04:05Z",
    customTemplateMetadata: { owner: "local", pinned: true },
    character: clone(groupedFixture),
  };
  const original = clone(template);
  deepFreeze(template);

  assert.equal(detectCardFormat(template), "template");
  const flat = toFlatCharacter(template);
  assert.equal(flat.success, true);
  assert.equal(flat.payload.id, "character-1");
  const returned = toCharacterTemplate(flat.payload);
  assert.equal(returned.success, true);
  assert.deepEqual(returned.payload, original);
});

test("missing IDs are diagnosed without generating random IDs; injected factory is supported", () => {
  const missing = { cardVersion: 2, fixed: { name: "无编号" }, temporary: {}, variable: {}, extra: {} };
  const noFactory = toFlatCharacter(missing);
  assert.equal(noFactory.success, false);
  assert.equal(noFactory.payload, null);
  assert.ok(noFactory.diagnostics.some((item) => item.code === "MISSING_ID"));

  const injected = toFlatCharacter(missing, { idFactory: () => "assigned-9" });
  assert.equal(injected.success, true);
  assert.equal(injected.payload.id, "assigned-9");
});

test("legacy cardVersion 2 without the new schema marker remains distinguishable", () => {
  const legacy = clone(groupedFixture);
  delete legacy.schemaVersion;
  const original = clone(legacy);
  deepFreeze(legacy);

  const flat = toFlatCharacter(legacy);
  assert.equal(flat.success, true);
  assert.ok(flat.diagnostics.some((item) => item.code === "SCHEMA_MARKER_UNRECOGNIZED"));
  const grouped = toGroupedCard(flat.payload);
  assert.equal(grouped.success, true);
  assert.deepEqual(grouped.payload, original);
});

test("legacy single-text clothing remains intact through flat and grouped adapters", () => {
  const legacy = clone(groupedFixture);
  legacy.variable.clothing = "旧卡中的整段衣着描述";
  const original = clone(legacy);

  const flat = toFlatCharacter(legacy);
  assert.equal(flat.success, true);
  assert.equal(flat.payload.profile.clothing, original.variable.clothing);

  const grouped = toGroupedCard(flat.payload);
  assert.equal(grouped.success, true);
  assert.equal(grouped.payload.variable.clothing, original.variable.clothing);
  assert.deepEqual(grouped.payload, original);
});

test("invalid shapes and unknown targets return diagnostics", () => {
  assert.equal(validateCard(null).valid, false);
  assert.equal(toFlatCharacter({ id: "x", fixed: "not-an-object" }).success, false);
  assert.equal(convertCard(groupedFixture, "world").success, false);
});
