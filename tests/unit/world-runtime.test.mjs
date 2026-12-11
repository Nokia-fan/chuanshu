import test from "node:test";
import assert from "node:assert/strict";

import {
  advanceEffects,
  applyEffectLifecycle,
  applyRelationshipDelta,
  evaluatePresenceSchedule,
  expireSceneEffects,
  getCalendarInfo,
  normalizeCalendar,
  normalizeEffects,
  normalizeLocation,
  normalizeLocationRegistry,
  normalizeRelationship,
  normalizeSchedules,
  normalizeSpatialLinks,
  resolveRegisteredLocation,
  sameScene,
  timeRangeContains,
  updateSceneActivity,
  validateLocationRegistry,
  validateSpatialLinks,
} from "../../shared/domain/world-runtime.mjs";

const copy = (value) => structuredClone(value);

test("structured locations preserve extensions, accept injected time, and compare known identities", () => {
  const location = normalizeLocation({
    id: "room-1",
    path: "主城 > 学院 > 图书馆",
    transit: { destinationId: "room-2", transitExtension: true },
    locationExtension: { kept: true },
  }, { now: () => "2034-05-06T07:08:09Z" });

  assert.deepEqual(location.path, ["主城", "学院", "图书馆"]);
  assert.deepEqual(normalizeLocation({ path: "南院 / 图书馆、旧址" }).path, ["南院 / 图书馆、旧址"]);
  assert.equal(location.locationId, "room-1");
  assert.equal(location.transit.startedAt, "2034-05-06T07:08:09Z");
  assert.equal(location.transit.transitExtension, true);
  assert.deepEqual(location.locationExtension, { kept: true });

  const registry = normalizeLocationRegistry([
    { id: "area", name: "主城", kind: "area", locationExtension: "kept" },
    { id: "library", parentId: "area", name: "图书馆", kind: "building" },
    { id: "reading-room", parentId: "library", name: "阅览室", kind: "room" },
  ]);
  assert.deepEqual(registry[2].path, ["主城", "图书馆", "阅览室"]);
  assert.equal(registry[0].locationExtension, "kept");
  assert.equal(sameScene({ locationId: "reading-room" }, { path: ["主城", "图书馆", "阅览室"] }, true, registry), true);
  assert.equal(sameScene({ locationId: "unknown" }, { path: ["主城", "图书馆", "阅览室"] }, true, registry), false);
});

test("registered location aliases resolve only when unique", () => {
  const registry = [
    { id: "north-room", path: ["北院", "教室"], aliases: ["旧教室"] },
    { id: "south-room", path: ["南院", "教室"], aliases: ["旧教室"] },
    { id: "library", path: ["北院", "图书馆"], aliases: ["书库"] },
  ];
  assert.deepEqual(resolveRegisteredLocation({ path: ["书库"] }, registry), { id: "library", known: true, reason: "alias" });
  assert.deepEqual(resolveRegisteredLocation({ alias: "旧教室" }, registry), { id: null, known: false, reason: "ambiguous-alias", requestedAlias: "旧教室" });
});

test("location registry and spatial links report unresolved IDs and hierarchy cycles", () => {
  const invalidRegistry = validateLocationRegistry([
    { id: "a", parentId: "b" },
    { id: "b", parentId: "a" },
  ]);
  assert.equal(invalidRegistry.valid, false);
  assert.ok(invalidRegistry.diagnostics.some((item) => item.code === "LOCATION_CYCLE"));
  assert.throws(
    () => normalizeLocationRegistry([{ id: "room", parentId: "missing", name: "房间" }]),
    { code: "ERR_INVALID_LOCATION_REGISTRY" },
  );
  assert.throws(
    () => normalizeLocationRegistry([{ id: "self", parentId: "self", name: "自环" }]),
    { code: "ERR_INVALID_LOCATION_REGISTRY" },
  );
  assert.throws(
    () => normalizeLocationRegistry([{ id: "duplicate", name: "甲" }, { id: "duplicate", name: "乙" }]),
    { code: "ERR_DUPLICATE_LOCATION_ID" },
  );

  const canonicalTree = normalizeLocationRegistry([
    { id: "root", name: "云州", path: ["旧路径 / 保留原文"] },
    { id: "school", parentId: "root", name: "青山书院", path: ["任意", "旧层级"] },
    { id: "room", parentId: "school", name: "藏书室" },
    "南院 / 图书馆、旧址",
  ]);
  assert.deepEqual(canonicalTree.map((item) => item.path), [
    ["云州"],
    ["云州", "青山书院"],
    ["云州", "青山书院", "藏书室"],
    ["南院 / 图书馆、旧址"],
  ]);
  assert.deepEqual(canonicalTree[0].rawPath, ["旧路径 / 保留原文"]);
  assert.equal(canonicalTree[3].legacyText, "南院 / 图书馆、旧址");
  assert.equal(canonicalTree[3].detailStatus, "needs_review");

  const registry = [{ id: "a" }, { id: "b" }];
  const checked = validateSpatialLinks([{ aId: "a", bId: "missing" }], registry);
  assert.equal(checked.valid, false);
  assert.ok(checked.diagnostics.some((item) => item.code === "UNKNOWN_LOCATION_ID"));
  assert.ok(validateSpatialLinks([{ id: "same", aId: "a", bId: "b" }, { id: "same", aId: "a", bId: "b" }], registry).diagnostics.some((item) => item.code === "DUPLICATE_SPATIAL_LINK_ID"));
  assert.throws(
    () => normalizeSpatialLinks([{ aId: "a", bId: "missing" }], registry),
    { code: "ERR_UNKNOWN_LOCATION_ID" },
  );
  const links = normalizeSpatialLinks([
    { id: "link-1", aId: "a", bId: "b", doorState: "open", customLink: 9 },
    { id: "link-2", aId: "b", bId: "a" },
  ], registry);
  assert.equal(links.length, 1);
  assert.equal(links[0].customLink, 9);
});

test("location registry requires unique scene IDs and canonical full paths", () => {
  const unique = normalizeLocationRegistry([
    { id: "north-campus", name: "北校区", sceneId: "campus-north" },
    { id: "south-campus", name: "南校区", sceneId: "campus-south" },
    { id: "north-room", parentId: "north-campus", name: "教室", sceneId: "room-north" },
    { id: "south-room", parentId: "south-campus", name: "教室", sceneId: "room-south" },
  ]);
  assert.deepEqual(unique.map((item) => item.path), [
    ["北校区"], ["南校区"], ["北校区", "教室"], ["南校区", "教室"],
  ]);
  assert.equal(validateLocationRegistry(unique).valid, true);

  const duplicateSceneIds = [
    { id: "room-a", name: "一号教室", sceneId: "shared-scene" },
    { id: "room-b", name: "二号教室", sceneId: "shared-scene" },
  ];
  const sceneIdValidation = validateLocationRegistry(duplicateSceneIds);
  assert.equal(sceneIdValidation.valid, false);
  assert.ok(sceneIdValidation.diagnostics.some((item) => item.code === "DUPLICATE_LOCATION_SCENE_ID" && item.path === "locationRegistry[1].sceneId"));
  assert.throws(() => normalizeLocationRegistry(duplicateSceneIds), { code: "ERR_DUPLICATE_LOCATION_SCENE_ID" });

  const duplicatePaths = [
    { id: "school", name: "学校" },
    { id: "room-a", parentId: "school", name: "教室", path: ["旧路径A"] },
    { id: "room-b", parentId: "school", name: "教室", path: ["旧路径B"] },
  ];
  const pathValidation = validateLocationRegistry(duplicatePaths);
  assert.equal(pathValidation.valid, false);
  assert.ok(pathValidation.diagnostics.some((item) => item.code === "DUPLICATE_LOCATION_PATH" && item.path === "locationRegistry[2].path"));
  assert.throws(() => normalizeLocationRegistry(duplicatePaths), { code: "ERR_DUPLICATE_LOCATION_PATH" });
});

test("relationship metrics are globally bounded and deltas are limited to five per turn", () => {
  const normalized = normalizeRelationship({ affection: 500, trust: -2, familiarity: "bad", customMetric: 17 });
  assert.deepEqual(normalized, { affection: 100, trust: 0, familiarity: 0, customMetric: 17 });
  assert.deepEqual(applyRelationshipDelta({ affection: 98, trust: 2, familiarity: 10 }, { affection: 30, trust: -30, familiarity: 2 }), {
    affection: 100,
    trust: 0,
    familiarity: 12,
  });
});

test("effect lifecycle advances old effects before appending new effects", () => {
  const oldEffects = [
    { id: "turn-last", durationType: "turns", remainingTurns: 1, active: true, oldExtension: "preserved" },
    { id: "scene-room", durationType: "scene", active: true, spatialScope: { kind: "location", refId: "room-a" } },
    { id: "scene-building", durationType: "scene", active: true, spatialScope: { kind: "building" } },
    { id: "permanent", durationType: "permanent", active: true },
  ];
  const nextEffects = applyEffectLifecycle(oldEffects, [
    { id: "new-turn", durationType: "turns", remainingTurns: 1, active: true, newExtension: "preserved" },
  ], {
    fromLoc: { locationId: "room-a", path: ["home", "room-a"] },
    toLoc: { locationId: "room-b", path: ["home", "room-b"] },
  });

  assert.equal(nextEffects[0].active, false);
  assert.equal(nextEffects[0].remainingTurns, 0);
  assert.equal(nextEffects[0].oldExtension, "preserved");
  assert.equal(nextEffects[1].active, false);
  assert.equal(nextEffects[2].active, true);
  assert.equal(nextEffects[3].active, true);
  assert.equal(nextEffects[4].active, true);
  assert.equal(nextEffects[4].remainingTurns, 1);
  assert.equal(nextEffects[4].newExtension, "preserved");

  const activityEffect = { id: "activity", durationType: "scene", active: true, spatialScope: { kind: "activity", activityKey: "study" } };
  assert.equal(expireSceneEffects([activityEffect], { fromLoc: { path: ["home", "room"] }, toLoc: { path: ["home", "hall"] } })[0].active, true);
  assert.equal(expireSceneEffects([activityEffect], { fromLoc: { path: ["home"] }, toLoc: { path: ["home"] }, activityEnded: true })[0].active, false);
  assert.equal(advanceEffects([{ id: "new", durationType: "turns", remainingTurns: 1 }], false)[0].active, false);
  assert.equal(normalizeEffects([{ id: "x", durationType: "permanent", futureField: 6 }])[0].futureField, 6);
});

test("calendar handles workday overrides, UTC dates, schedule slots, and half-open midnight ranges", () => {
  const calendar = normalizeCalendar({
    workdays: [1, 2, 2, 3, 9],
    holidays: ["2024-01-01 New Year", { date: "2024-01-06", name: "补班", type: "workday_makeup" }],
    scheduleSlots: [{ name: "夜班", start: "22:00", end: "02:00", category: "duty", slotExtension: true }],
    calendarExtension: { kept: true },
  });
  assert.deepEqual(calendar.workdays, [1, 2, 3]);
  assert.equal(calendar.calendarExtension.kept, true);
  assert.equal(getCalendarInfo("2024-01-01T23:00:00", calendar).isWorkday, false);
  assert.equal(getCalendarInfo("2024-01-06T01:30:00", calendar).isWorkday, true);
  assert.equal(getCalendarInfo("2024-01-06T01:30:00", calendar).slotName, "夜班");
  assert.equal(timeRangeContains(["22:00", "02:00"], "23:00"), true);
  assert.equal(timeRangeContains(["22:00", "02:00"], "01:59"), true);
  assert.equal(timeRangeContains(["22:00", "02:00"], "02:00"), false);
  assert.equal(timeRangeContains(["08:00", "12:00"], "12:00"), false);
  assert.equal(timeRangeContains(["08:00", "12:00"], "08:00"), true);
});

test("presence schedules respect eligibility and reject unknown destinations", () => {
  const world = {
    time: "2024-01-01T09:30:00Z",
    useSceneIds: true,
    location: { locationId: "room-current", path: ["宅邸", "大厅"] },
    locationRegistry: [
      { id: "room-current", path: ["宅邸", "大厅"] },
      { id: "room-work", path: ["学院", "教室"] },
      { id: "room-away", path: ["公园"] },
    ],
    calendar: { holidays: [{ date: "2024-01-01", type: "holiday" }] },
    schedules: normalizeSchedules([
      { id: "class", targetCharacterIds: ["away"], timeRange: { start: "08:00", end: "12:00" }, destination: { locationId: "room-work", path: ["学院", "教室"] }, expectedBehavior: "上课" },
      { id: "bad", targetCharacterIds: ["unknown-target"], timeRange: { start: "08:00", end: "12:00" }, destination: { locationId: "ghost", path: ["未知处"] } },
    ]),
    characters: [
      { id: "away", name: "离场者", role: "学生", present: true, location: { locationId: "room-away", path: ["公园"] }, profile: {}, sceneActivity: { customActivity: 4 } },
      { id: "onsite", present: true, location: { locationId: "room-current", path: ["宅邸", "大厅"] }, profile: {} },
      { id: "protected", present: true, location: { path: ["别处"] }, profile: {} },
      { id: "locked", present: true, location: { path: ["别处"] }, profile: { scheduleExceptions: [{ lock: true }] } },
      { id: "unknown-target", present: true, location: { path: ["别处"] }, profile: {} },
    ],
  };
  const original = copy(world);
  const result = evaluatePresenceSchedule(world, ["protected"]);
  assert.deepEqual(world, original);
  assert.equal(result.appliedCount, 1);
  assert.equal(result.world.characters[0].location.locationId, "room-work");
  assert.equal(result.world.characters[0].profile.behavior, "上课");
  assert.equal(result.world.characters[0].sceneActivity.customActivity, 4);
  assert.equal(result.world.characters[1].location.locationId, "room-current");
  assert.deepEqual(result.world.characters[2].location, { path: ["别处"] });
  assert.deepEqual(result.world.characters[3].location, { path: ["别处"] });
  assert.ok(result.diagnostics.some((item) => item.code === "UNKNOWN_LOCATION_ID" && item.scheduleId === "bad"));

  const overnight = normalizeSchedules([{ timeRange: ["22:00", "02:00"], destination: { path: ["住处"] } }]);
  assert.equal(overnight[0].timeRange.start, "22:00");
});

test("presence schedules read grouped roleplay-card fields for role, residence, and temporary exceptions", () => {
  const world = {
    time: "2024-01-01T09:30:00Z", useSceneIds: true,
    location: { locationId: "room-current", path: ["宅邸", "大厅"] },
    locationRegistry: [
      { id: "room-current", path: ["宅邸", "大厅"] },
      { id: "room-work", path: ["学院", "教室"] },
      { id: "room-home", path: ["住宅", "卧室"] },
      { id: "room-away", path: ["公园"] },
    ],
    calendar: { holidays: [{ date: "2024-01-01", type: "holiday" }] },
    schedules: normalizeSchedules([{ id: "class", targetRoles: ["学生"], timeRange: ["08:00", "12:00"], destination: { locationId: "room-work", path: ["学院", "教室"] }, expectedBehavior: "上课" }]),
    characters: [
      { id: "grouped-student", fixed: { name: "阿青", role: "学生" }, variable: {}, temporary: {}, location: { locationId: "room-away", path: ["公园"] }, present: true },
      { id: "home-at-rest", fixed: { name: "小林", role: "邻居" }, variable: { residentLocation: { locationId: "room-home", path: ["住宅", "卧室"] } }, temporary: {}, location: { locationId: "room-away", path: ["公园"] }, present: true },
      { id: "exception", fixed: { name: "小周", role: "学生" }, variable: {}, temporary: { scheduleExceptions: [{ lock: true }] }, location: { locationId: "room-away", path: ["公园"] }, present: true },
    ],
  };
  const result = evaluatePresenceSchedule(world);
  assert.equal(result.world.characters[0].location.locationId, "room-work");
  assert.equal(result.world.characters[0].temporary.behavior, "上课");
  assert.equal(result.world.characters[1].location.locationId, "room-home");
  assert.equal(result.world.characters[2].location.locationId, "room-away");
});

test("scene activity marks leaving, staying away, and returning without losing extensions", () => {
  const before = {
    time: "2035-02-03T10:00:00Z",
    location: { path: ["学院", "教室"] },
    characters: [
      { id: "leaving", present: true, location: { path: ["学院", "教室"] }, profile: { behavior: "听课" }, sceneActivity: { customClock: 3 } },
      { id: "returning", present: true, location: { path: ["宿舍"] }, profile: {}, sceneActivity: { awaySince: "2035-02-03T09:00:00Z", customFlag: true } },
    ],
  };
  const after = {
    ...copy(before),
    time: "2035-02-03T10:05:00Z",
    location: { path: ["学院", "走廊"] },
    characters: [
      { ...copy(before.characters[0]), location: { path: ["宿舍"] }, sceneActivity: { newExtension: true } },
      { ...copy(before.characters[1]), location: { path: ["学院", "走廊"] }, sceneActivity: { nextExtension: true } },
    ],
  };
  const original = copy(after);
  const updated = updateSceneActivity(before, after, { characterChanges: [] });
  assert.deepEqual(after, original);
  assert.equal(updated.characters[0].sceneActivity.awaySince, after.time);
  assert.equal(updated.characters[0].sceneActivity.lastActionAt, after.time);
  assert.equal(updated.characters[0].sceneActivity.customClock, 3);
  assert.equal(updated.characters[0].sceneActivity.newExtension, true);
  assert.equal(updated.characters[1].sceneActivity.lastSeenAt, after.time);
  assert.equal(Object.hasOwn(updated.characters[1].sceneActivity, "awaySince"), false);
  assert.equal(updated.characters[1].sceneActivity.customFlag, true);
  assert.equal(updated.characters[1].sceneActivity.nextExtension, true);
});
