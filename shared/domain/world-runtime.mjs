const LOCATION_KINDS = new Set(["area", "building", "room", "zone", "unknown"]);
const LOCATION_SOURCES = new Set(["manual", "story", "import", "legacy"]);
const LINK_DOOR_STATES = new Set(["open", "closed", "unknown"]);
const EFFECT_DURATIONS = new Set(["scene", "turns", "permanent", "persistent"]);
const EFFECT_KINDS = new Set(["buff", "debuff", "condition"]);
const DEFAULT_SCHEDULE_SLOTS = [
  { name: "深夜作息", start: "00:00", end: "06:00", category: "sleep" },
  { name: "晨间梳洗", start: "06:00", end: "08:00", category: "rest" },
  { name: "上午活动", start: "08:00", end: "12:00", category: "duty" },
  { name: "午休小憩", start: "12:00", end: "14:00", category: "rest" },
  { name: "下午活动", start: "14:00", end: "17:30", category: "duty" },
  { name: "傍晚时光", start: "17:30", end: "21:00", category: "activity" },
  { name: "夜间休息", start: "21:00", end: "24:00", category: "rest" },
];
const RELATIONSHIP_RULES = {
  affection: { min: -100, max: 100, initial: 0 },
  trust: { min: 0, max: 100, initial: 0 },
  familiarity: { min: 0, max: 100, initial: 0 },
  obedience: { min: -100, max: 100, initial: 0, optional: true, deltaLimit: 200 },
};

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function clean(value, max = 2000) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function error(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function generatedId(idFactory, kind, index, source) {
  if (typeof idFactory === "function") {
    const value = clean(idFactory(kind, index, clone(source)), 100);
    if (value) return value;
  }
  return `${kind}-${index + 1}`;
}

function parseClock(value, { allowEndOfDay = true } = {}) {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return null;
  const [hour, minute] = value.split(":").map(Number);
  if (minute > 59 || hour > 24 || (hour === 24 && (!allowEndOfDay || minute !== 0))) return null;
  return hour * 60 + minute;
}

function timeValue(value) {
  if (typeof value === "string" && /^\d{2}:\d{2}$/.test(value)) return value;
  if (typeof value === "string") {
    const timestamp = parseTimestamp(value);
    if (Number.isFinite(timestamp)) {
      const date = new Date(timestamp);
      return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
    }
  }
  return "";
}

// A datetime-local story clock is independent of the host's time zone.
// Explicit offsets in imported ISO values keep their existing meaning.
export function parseTimestamp(value) {
  if (typeof value !== "string") return NaN;
  const localIso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value);
  return Date.parse(localIso ? `${value}Z` : value);
}

function locationPath(value) {
  if (Array.isArray(value)) return value.map((item) => clean(item, 150)).filter(Boolean).slice(0, 16);
  if (typeof value === "string") return value.split(/[>›]/).map((part) => clean(part, 150)).filter(Boolean).slice(0, 16);
  return [];
}

function registryIndex(registry) {
  const byId = new Map();
  const bySceneId = new Map();
  const byPath = new Map();
  const byAlias = new Map();
  for (const item of Array.isArray(registry) ? registry : []) {
    if (!record(item) || !clean(item.id, 100)) continue;
    byId.set(item.id, item);
    if (clean(item.sceneId, 100)) {
      const values = bySceneId.get(item.sceneId) || [];
      values.push(item);
      bySceneId.set(item.sceneId, values);
    }
    const path = locationPath(item.path).join(" > ");
    if (path) {
      const values = byPath.get(path) || [];
      values.push(item);
      byPath.set(path, values);
    }
    for (const alias of Array.isArray(item.aliases) ? item.aliases : []) {
      const key = clean(alias, 150);
      if (!key) continue;
      const values = byAlias.get(key) || [];
      if (!values.includes(item)) values.push(item);
      byAlias.set(key, values);
    }
  }
  return { byId, bySceneId, byPath, byAlias };
}

function resolveLocation(value, registry) {
  const location = record(value) ? value : {};
  const index = registryIndex(registry);
  const explicitId = clean(location.locationId || location.id, 100);
  if (explicitId) {
    return index.byId.has(explicitId)
      ? { id: explicitId, known: true, reason: "id" }
      : { id: null, known: false, reason: "unknown-id", requestedId: explicitId };
  }
  const sceneId = clean(location.sceneId, 100);
  if (sceneId) {
    const matches = index.bySceneId.get(sceneId) || [];
    if (matches.length === 1) return { id: matches[0].id, known: true, reason: "sceneId" };
    if (matches.length > 1) return { id: null, known: false, reason: "ambiguous-sceneId", requestedId: sceneId };
  }
  const path = locationPath(location.path).join(" > ");
  if (path) {
    const matches = index.byPath.get(path) || [];
    if (matches.length === 1) return { id: matches[0].id, known: true, reason: "path" };
    if (matches.length > 1) return { id: null, known: false, reason: "ambiguous-path", requestedId: path };
  }
  const alias = clean(location.alias || location.name || location.label || (locationPath(location.path).length === 1 ? locationPath(location.path)[0] : ""), 150);
  if (alias) {
    const matches = index.byAlias.get(alias) || [];
    if (matches.length === 1) return { id: matches[0].id, known: true, reason: "alias" };
    if (matches.length > 1) return { id: null, known: false, reason: "ambiguous-alias", requestedAlias: alias };
  }
  return { id: null, known: false, reason: path ? "unknown-path" : alias ? "unknown-alias" : "missing-location" };
}

export function resolveRegisteredLocation(value, registry = []) {
  return resolveLocation(value, registry);
}

function locationIdentity(value) {
  const location = record(value) ? value : {};
  return clean(location.locationId || location.id, 100) || locationPath(location.path).join(" > ");
}

function sameBuilding(fromLocation, toLocation) {
  const fromPath = locationPath(fromLocation?.path);
  const toPath = locationPath(toLocation?.path);
  if (fromPath.length >= 2 && toPath.length >= 2) {
    return fromPath.slice(0, -1).join(" > ") === toPath.slice(0, -1).join(" > ");
  }
  return Boolean(fromPath[0] && fromPath[0] === toPath[0]);
}

function holidayEntry(value, defaultType = "holiday") {
  if (typeof value === "string") {
    const parts = value.trim().split(/\s+/);
    const date = parts.shift() || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) && !/^\d{2}-\d{2}$/.test(date)) return null;
    return { name: clean(parts.join(" "), 60) || (defaultType === "workday_makeup" ? "补课" : "节日"), date, type: defaultType };
  }
  if (!record(value)) return null;
  const date = clean(value.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) && !/^\d{2}-\d{2}$/.test(date)) return null;
  const type = ["holiday", "workday_makeup", "vacation"].includes(value.type) ? value.type : defaultType;
  return { ...clone(value), name: clean(value.name, 60) || (type === "workday_makeup" ? "补课" : "节日"), date, type };
}

function scheduleDestinationStatus(destination, registry) {
  const location = record(destination) ? destination : {};
  const registryItems = Array.isArray(registry) ? registry : [];
  const explicitId = clean(location.locationId || location.id, 100);
  if (explicitId) {
    const resolved = resolveLocation(location, registryItems);
    return resolved.known ? { valid: true, location } : { valid: false, code: "UNKNOWN_LOCATION_ID", requestedId: explicitId };
  }
  const path = locationPath(location.path);
  if (!path.length) return { valid: false, code: "MISSING_LOCATION" };
  if (!registryItems.length) return { valid: true, location: { ...location, path } };
  const resolved = resolveLocation(location, registryItems);
  if (!resolved.known) return { valid: false, code: resolved.reason === "ambiguous-path" ? "AMBIGUOUS_LOCATION" : "UNKNOWN_LOCATION", requestedId: resolved.requestedId };
  return { valid: true, location: { ...location, locationId: resolved.id, path } };
}

export function normalizeLocation(value = {}, { now } = {}) {
  const source = record(value) ? value : {};
  const legacy = Object.fromEntries(["country", "city", "building", "room"].map((key) => [key, clean(source[key], 150)]));
  const path = (Array.isArray(source.path) || typeof source.path === "string")
    ? locationPath(source.path)
    : Object.values(legacy).filter(Boolean).slice(0, 16);
  const locationId = clean(source.locationId || source.id, 100);
  const output = {
    ...clone(source),
    ...legacy,
    path,
    sceneId: clean(source.sceneId, 150),
  };
  if (locationId) output.locationId = locationId;
  else delete output.locationId;
  if (source.transit && record(source.transit)) {
    const transit = {
      ...clone(source.transit),
      destinationId: clean(source.transit.destinationId, 100),
      destinationText: clean(source.transit.destinationText, 100),
      state: "moving",
    };
    let startedAt = clean(source.transit.startedAt, 60);
    if (!startedAt && typeof now === "function") {
      const current = now();
      startedAt = current instanceof Date ? current.toISOString() : clean(current, 60);
    }
    if (startedAt) transit.startedAt = startedAt;
    else delete transit.startedAt;
    output.transit = transit;
  } else if (Object.hasOwn(source, "transit")) {
    output.transit = clone(source.transit);
  } else {
    delete output.transit;
  }
  if (source.accuracy !== undefined) output.accuracy = ["exact", "coarse", "estimated", "unknown"].includes(source.accuracy) ? source.accuracy : "unknown";
  return output;
}

export function sameScene(a, b, useSceneIds = true, registry = []) {
  const left = normalizeLocation(a);
  const right = normalizeLocation(b);
  const registryHasEntries = Array.isArray(registry) && registry.length > 0;
  const leftId = clean(left.locationId, 100);
  const rightId = clean(right.locationId, 100);
  if (registryHasEntries) {
    const leftResolved = resolveLocation(left, registry);
    const rightResolved = resolveLocation(right, registry);
    if ((left.path.length && !leftResolved.known) || (right.path.length && !rightResolved.known) || (leftId && !leftResolved.known) || (rightId && !rightResolved.known)) return false;
    if (leftResolved.known && rightResolved.known) return leftResolved.id === rightResolved.id;
  }
  if (leftId && rightId) return leftId === rightId;
  if (useSceneIds && left.sceneId && right.sceneId) return left.sceneId === right.sceneId;
  return left.path.length > 0 && JSON.stringify(left.path) === JSON.stringify(right.path);
}

export function validateLocationRegistry(registry = []) {
  const diagnostics = [];
  if (!Array.isArray(registry)) return { valid: false, diagnostics: [{ code: "INVALID_REGISTRY", path: "locationRegistry", message: "地点库必须是数组。" }] };
  if (registry.length > 2000) diagnostics.push({ code: "LOCATION_CAPACITY_EXCEEDED", path: "locationRegistry", message: "地点记录数量超过硬上限 2000。" });
  const ids = new Set();
  const sceneIds = new Map();
  for (const [index, item] of registry.entries()) {
    const path = `locationRegistry[${index}]`;
    if (!record(item)) {
      diagnostics.push({ code: "INVALID_LOCATION", path, message: "地点记录必须是对象。" });
      continue;
    }
    const id = clean(item.id, 100);
    if (!id) diagnostics.push({ code: "MISSING_LOCATION_ID", path: `${path}.id`, message: "地点 ID 不能为空。" });
    else if (ids.has(id)) diagnostics.push({ code: "DUPLICATE_LOCATION_ID", path: `${path}.id`, message: `地点 ID 重复：${id}。` });
    else ids.add(id);
    const sceneId = clean(item.sceneId, 100);
    if (sceneId) {
      if (sceneIds.has(sceneId)) diagnostics.push({ code: "DUPLICATE_LOCATION_SCENE_ID", path: `${path}.sceneId`, message: `地点 sceneId 重复：${sceneId}。` });
      else sceneIds.set(sceneId, index);
    }
  }
  const knownIds = new Set(registry.filter(record).map((item) => clean(item.id, 100)).filter(Boolean));
  for (const [index, item] of registry.entries()) {
    if (!record(item)) continue;
    const id = clean(item.id, 100);
    const parentId = clean(item.parentId, 100);
    if (parentId && !knownIds.has(parentId)) diagnostics.push({ code: "UNKNOWN_PARENT_LOCATION", path: `locationRegistry[${index}].parentId`, message: `父地点不存在：${parentId}。` });
    if (parentId && parentId === id) diagnostics.push({ code: "LOCATION_CYCLE", path: `locationRegistry[${index}].parentId`, message: "地点不能以自身为父级。" });
  }
  const parentMap = new Map(registry.filter(record).map((item) => [clean(item.id, 100), clean(item.parentId, 100)]));
  for (const id of parentMap.keys()) {
    const visited = new Set();
    let current = id;
    while (current) {
      if (visited.has(current)) {
        diagnostics.push({ code: "LOCATION_CYCLE", path: "locationRegistry", message: `地点层级存在循环：${current}。` });
        break;
      }
      visited.add(current);
      current = parentMap.get(current) || "";
    }
  }
  const invalidHierarchy = diagnostics.some((item) => [
    "INVALID_LOCATION", "MISSING_LOCATION_ID", "DUPLICATE_LOCATION_ID", "UNKNOWN_PARENT_LOCATION", "LOCATION_CYCLE",
  ].includes(item.code));
  if (!invalidHierarchy) {
    const byId = new Map(registry.filter(record).map((item) => [clean(item.id, 100), item]));
    const names = new Map(registry.filter(record).map((item) => {
      const pathInput = Array.isArray(item.path) || typeof item.path === "string" ? item.path : item.rawPath;
      const rawPath = Array.isArray(pathInput)
        ? locationPath(pathInput)
        : typeof pathInput === "string"
          ? [clean(pathInput, 150)].filter(Boolean)
          : [];
      return [clean(item.id, 100), clean(item.name, 100) || clean(rawPath.at(-1), 100) || "未命名场景"];
    }));
    const paths = new Map();
    for (const [index, item] of registry.entries()) {
      if (!record(item)) continue;
      const id = clean(item.id, 100);
      const segments = [];
      let current = id;
      while (current) {
        const parent = byId.get(current);
        if (!parent) break;
        segments.unshift(names.get(current));
        current = clean(parent.parentId, 100);
      }
      if (!segments.length) continue;
      const pathKey = JSON.stringify(segments);
      if (paths.has(pathKey)) diagnostics.push({ code: "DUPLICATE_LOCATION_PATH", path: `locationRegistry[${index}].path`, message: `规范化后的地点路径重复：${segments.join(" > ")}。` });
      else paths.set(pathKey, index);
    }
  }
  return { valid: diagnostics.length === 0, diagnostics };
}

export function normalizeLocationRegistry(list = [], { idFactory } = {}) {
  if (!Array.isArray(list)) return [];
  if (list.length > 2000) throw error("ERR_LOCATION_CAPACITY_EXCEEDED", "地点记录数量超过硬上限 2000，拒绝写入。");
  const ids = new Set();
  const cleaned = list.map((input, index) => {
    const legacyText = typeof input === "string" ? input : null;
    const raw = legacyText === null ? input : {
      name: clean(legacyText, 100) || "未命名场景",
      path: [clean(legacyText, 150)].filter(Boolean),
      legacyText,
      source: "legacy",
      detailStatus: "needs_review",
    };
    if (!record(raw)) throw error("ERR_INVALID_LOCATION", `地点记录 ${index} 必须是对象或旧版字符串。`, { index });
    const id = clean(raw.id, 100) || generatedId(idFactory, "location", index, input);
    if (ids.has(id)) throw error("ERR_DUPLICATE_LOCATION_ID", `地点 ID 重复：${id}。`, { id, index });
    ids.add(id);
    const parentId = clean(raw.parentId, 100);
    const pathInput = Array.isArray(raw.path) || typeof raw.path === "string" ? raw.path : raw.rawPath;
    const rawPath = Array.isArray(pathInput)
      ? locationPath(pathInput)
      : typeof pathInput === "string"
        ? [clean(pathInput, 150)].filter(Boolean)
        : [];
    const legacyPathText = typeof pathInput === "string" ? pathInput : null;
    const name = clean(raw.name, 100) || clean(rawPath.at(-1), 100) || "未命名场景";
    const item = {
      ...clone(raw),
      id,
      parentId: parentId || null,
      name,
      aliases: (Array.isArray(raw.aliases) ? raw.aliases : []).map((alias) => clean(alias, 60)).filter(Boolean).slice(0, 20),
      rawPath,
      path: rawPath.length ? rawPath : [name],
      sceneId: clean(raw.sceneId, 100),
      description: clean(raw.description, 4000),
      openHours: clean(raw.openHours, 100),
      residentCharacterIds: (Array.isArray(raw.residentCharacterIds) ? raw.residentCharacterIds : []).map((idValue) => clean(idValue, 100)).filter(Boolean).slice(0, 50),
      dynamicStatus: clean(raw.dynamicStatus, 400),
      kind: LOCATION_KINDS.has(raw.kind) ? raw.kind : "unknown",
      detailStatus: ["minimal", "complete", "needs_review"].includes(raw.detailStatus) ? raw.detailStatus : (raw.description ? "complete" : "minimal"),
      lockedFields: (Array.isArray(raw.lockedFields) ? raw.lockedFields : []).map((field) => clean(field, 40)).filter(Boolean),
      source: LOCATION_SOURCES.has(raw.source) ? raw.source : "legacy",
      revision: Number.isInteger(raw.revision) && raw.revision >= 1 ? raw.revision : 1,
      ...(raw.legacyText == null && legacyPathText !== null ? { legacyText: legacyPathText } : {}),
    };
    return item;
  });
  const validation = validateLocationRegistry(cleaned);
  if (!validation.valid) {
    const duplicateIdentity = validation.diagnostics.find((item) => ["DUPLICATE_LOCATION_SCENE_ID", "DUPLICATE_LOCATION_PATH"].includes(item.code));
    if (duplicateIdentity) throw error(`ERR_${duplicateIdentity.code}`, duplicateIdentity.message, { diagnostics: validation.diagnostics, fieldPath: duplicateIdentity.path });
    throw error("ERR_INVALID_LOCATION_REGISTRY", "地点库存在无效引用或层级循环，拒绝静默归一化。", { diagnostics: validation.diagnostics });
  }
  const byId = new Map(cleaned.map((item) => [item.id, item]));
  return cleaned.map((location) => {
    if (!location.parentId) return { ...location, path: [location.name] };
    const ancestors = [];
    let current = byId.get(location.parentId);
    while (current) {
      ancestors.unshift(current.name);
      current = current.parentId ? byId.get(current.parentId) : null;
    }
    return { ...location, path: [...ancestors, location.name] };
  });
}

export function validateSpatialLinks(list = [], locationRegistry = []) {
  const diagnostics = [];
  if (!Array.isArray(list)) return { valid: false, diagnostics: [{ code: "INVALID_SPATIAL_LINKS", path: "spatialLinks", message: "空间链接必须是数组。" }] };
  if (!Array.isArray(locationRegistry)) return { valid: false, diagnostics: [{ code: "INVALID_REGISTRY", path: "locationRegistry", message: "地点库必须是数组。" }] };
  const ids = new Set(locationRegistry.filter(record).map((item) => clean(item.id, 100)).filter(Boolean));
  const pairs = new Set();
  const linkIds = new Set();
  for (const [index, link] of list.entries()) {
    const path = `spatialLinks[${index}]`;
    if (!record(link)) {
      diagnostics.push({ code: "INVALID_SPATIAL_LINK", path, message: "空间链接必须是对象。" });
      continue;
    }
    const aId = clean(link.aId, 100);
    const bId = clean(link.bId, 100);
    const linkId = clean(link.id, 100);
    if (linkId && linkIds.has(linkId)) diagnostics.push({ code: "DUPLICATE_SPATIAL_LINK_ID", path: `${path}.id`, message: `空间链接 ID 重复：${linkId}。` });
    if (linkId) linkIds.add(linkId);
    if (!aId || !bId) diagnostics.push({ code: "MISSING_SPATIAL_ENDPOINT", path, message: "空间链接两端都必须指定地点 ID。" });
    else if (aId === bId) diagnostics.push({ code: "SELF_SPATIAL_LINK", path, message: "空间链接不能连接同一地点。" });
    else {
      if (!ids.has(aId)) diagnostics.push({ code: "UNKNOWN_LOCATION_ID", path: `${path}.aId`, message: `空间链接端点不存在：${aId}。` });
      if (!ids.has(bId)) diagnostics.push({ code: "UNKNOWN_LOCATION_ID", path: `${path}.bId`, message: `空间链接端点不存在：${bId}。` });
      const key = aId < bId ? `${aId}:${bId}` : `${bId}:${aId}`;
      if (pairs.has(key)) diagnostics.push({ code: "DUPLICATE_SPATIAL_LINK", path, message: "空间链接端点对重复。" });
      pairs.add(key);
    }
  }
  return { valid: diagnostics.length === 0, diagnostics };
}

export function normalizeSpatialLinks(list = [], locationRegistry = [], { idFactory } = {}) {
  if (!Array.isArray(list)) return [];
  const validLocationIds = new Set((Array.isArray(locationRegistry) ? locationRegistry : []).filter(record).map((item) => clean(item.id, 100)).filter(Boolean));
  const seen = new Set();
  const seenIds = new Set();
  const normalized = [];
  for (const [index, raw] of list.entries()) {
    if (!record(raw)) throw error("ERR_INVALID_SPATIAL_LINK", `空间链接 ${index} 必须是对象。`, { index });
    const aId = clean(raw.aId, 100);
    const bId = clean(raw.bId, 100);
    if (!aId || !bId) throw error("ERR_MISSING_SPATIAL_ENDPOINT", `空间链接 ${index} 缺少地点端点。`, { index });
    if (aId === bId) throw error("ERR_SELF_SPATIAL_LINK", `空间链接 ${index} 不能连接同一地点。`, { index });
    if (!validLocationIds.has(aId) || !validLocationIds.has(bId)) {
      const missing = [aId, bId].filter((id) => !validLocationIds.has(id));
      throw error("ERR_UNKNOWN_LOCATION_ID", `空间链接 ${index} 引用了未知地点：${missing.join(", ")}。`, { index, locationIds: missing });
    }
    const id = clean(raw.id, 100) || generatedId(idFactory, "spatial-link", index, raw);
    if (seenIds.has(id)) throw error("ERR_DUPLICATE_SPATIAL_LINK_ID", `空间链接 ID 重复：${id}。`, { id, index });
    seenIds.add(id);
    const pair = aId < bId ? `${aId}:${bId}` : `${bId}:${aId}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    normalized.push({
      ...clone(raw),
      id,
      aId,
      bId,
      doorState: LINK_DOOR_STATES.has(raw.doorState) ? raw.doorState : "unknown",
      allowsSight: raw.allowsSight === true,
      allowsSound: raw.allowsSound === true,
      source: LOCATION_SOURCES.has(raw.source) ? raw.source : "story",
      revision: Number.isInteger(raw.revision) && raw.revision >= 1 ? raw.revision : 1,
      lockedFields: (Array.isArray(raw.lockedFields) ? raw.lockedFields : []).map((field) => clean(field, 40)).filter(Boolean),
    });
  }
  return normalized;
}

export function normalizeRelationship(value = {}) {
  const source = record(value) ? value : {};
  const result = clone(source);
  for (const [key, rule] of Object.entries(RELATIONSHIP_RULES)) {
    if (rule.optional && !Object.hasOwn(source, key)) continue;
    const number = (typeof source[key] === "number" || (typeof source[key] === "string" && source[key].trim())) ? Number(source[key]) : NaN;
    result[key] = Number.isFinite(number) ? Math.max(rule.min, Math.min(rule.max, Math.round(number))) : rule.initial;
  }
  return result;
}

export function applyRelationshipDelta(current = {}, delta = {}) {
  const next = normalizeRelationship(current);
  for (const [key, rule] of Object.entries(RELATIONSHIP_RULES)) {
    if (typeof delta?.[key] !== "number" || !Number.isFinite(delta[key])) continue;
    const limit=rule.deltaLimit??5;
    const boundedDelta = Math.max(-limit, Math.min(limit, Math.round(delta[key])));
    next[key] = Math.max(rule.min, Math.min(rule.max, (next[key]??rule.initial) + boundedDelta));
  }
  return next;
}

export function normalizeEffects(value, { idFactory } = {}) {
  if (!Array.isArray(value)) return [];
  return value.filter(record).map((raw, index) => {
    const durationType = EFFECT_DURATIONS.has(raw.durationType) ? raw.durationType : "scene";
    const turns = durationType === "turns" && Number.isFinite(Number(raw.remainingTurns)) ? Math.round(Number(raw.remainingTurns)) : (durationType === "turns" ? 1 : 0);
    const scope = record(raw.spatialScope) ? {
      ...clone(raw.spatialScope),
      kind: ["location", "building", "activity"].includes(raw.spatialScope.kind) ? raw.spatialScope.kind : "building",
      ...(clean(raw.spatialScope.refId, 100) ? { refId: clean(raw.spatialScope.refId, 100) } : {}),
      ...(clean(raw.spatialScope.activityKey, 100) ? { activityKey: clean(raw.spatialScope.activityKey, 100) } : {}),
    } : undefined;
    const normalized = {
      ...clone(raw),
      id: clean(raw.id, 100) || generatedId(idFactory, "effect", index, raw),
      label: clean(raw.label || raw.name, 100) || "未命名状态",
      kind: EFFECT_KINDS.has(raw.kind) ? raw.kind : "condition",
      intensity: clean(raw.intensity, 80),
      impact: clean(raw.impact, 400),
      durationType,
      durationValue: clean(raw.durationValue, 160) || (durationType === "turns" ? "按回合计时" : durationType === "scene" ? "离开角色当前场景时解除" : durationType === "permanent" ? "永久" : "持续至解除"),
      remainingTurns: durationType === "turns" ? Math.max(0, Math.min(999999, turns)) : 0,
      source: clean(raw.source, 400),
      active: raw.active !== false && (durationType !== "turns" || turns > 0),
    };
    if (scope) normalized.spatialScope = scope;
    else delete normalized.spatialScope;
    return normalized;
  });
}

export function advanceEffects(value, sceneChanged = false, options = {}) {
  const settings = typeof sceneChanged === "object" && sceneChanged !== null ? sceneChanged : { sceneChanged, ...options };
  return normalizeEffects(value, settings).map((effect) => {
    if (!effect.active) return effect;
    if (effect.durationType === "scene" && settings.sceneChanged === true) return { ...effect, active: false };
    if (effect.durationType === "turns") {
      const remainingTurns = Math.max(0, effect.remainingTurns - 1);
      return { ...effect, remainingTurns, active: remainingTurns > 0 };
    }
    return effect;
  });
}

export function expireSceneEffects(value, { fromLoc, toLoc, activityEnded = false, idFactory } = {}) {
  const effects = normalizeEffects(value, { idFactory });
  return effects.map((effect) => {
    if (!effect.active || effect.durationType !== "scene") return effect;
    if (!fromLoc || !toLoc) return { ...effect, active: false };
    const scope = effect.spatialScope;
    if (scope?.kind === "activity") return activityEnded ? { ...effect, active: false } : effect;
    if (scope?.kind === "location") {
      const fromId = locationIdentity(fromLoc);
      const toId = locationIdentity(toLoc);
      const target = clean(scope.refId, 100);
      const leftTarget = target ? fromId === target && toId !== target : fromId !== toId;
      return leftTarget ? { ...effect, active: false } : effect;
    }
    return sameBuilding(fromLoc, toLoc) ? effect : { ...effect, active: false };
  });
}

export function applyEffectLifecycle(previousEffects, newEffects = [], options = {}) {
  const { fromLoc, toLoc, activityEnded = false, sceneChanged, idFactory } = options;
  let oldEffects;
  if (fromLoc || toLoc) {
    oldEffects = expireSceneEffects(previousEffects, { fromLoc, toLoc, activityEnded, idFactory });
    oldEffects = advanceEffects(oldEffects, false, { idFactory });
  } else {
    oldEffects = advanceEffects(previousEffects, sceneChanged === true, { idFactory });
  }
  const addedEffects = normalizeEffects(newEffects, { idFactory });
  return [...oldEffects, ...addedEffects];
}

const conditionLabels = Object.freeze({injured:'受伤',ill:'生病',asleep:'睡眠',unconscious:'失去意识',dead:'死亡'});

export function applyConditionChanges(effects, changes) {
  if (!record(changes)) return effects;
  const byId = new Map((Array.isArray(effects)?effects:[]).filter(record).map(effect => [effect.id,effect]));
  for (const [name, value] of Object.entries(changes).slice(0,24)) {
    const key = clean(name.normalize('NFC'), 80);
    if (!key || ['__proto__','constructor','prototype'].includes(key)) continue;
    const label = Object.hasOwn(conditionLabels,key)?conditionLabels[key]:key;
    const id = `condition:${key}`;
    const detail = clean(value, 80);
    if (value === false) {
      const previous = byId.get(id);
      if (previous?.active) byId.set(id,{...previous,active:false});
    } else if (value === true || detail) {
      const previous = byId.get(id);
      if (value === true && previous?.active) continue;
      const [effect] = normalizeEffects([{id,label:detail && detail !== label ? `${label}（${detail}）` : label,
        kind:'condition',condition:key,durationType:key==='dead'?'permanent':'persistent',active:true}]);
      byId.set(id,effect);
    }
  }
  return [...byId.values()];
}

export function isIncapacitated(character) {
  return [character?.effects,character?.temporary?.effects,character?.variable?.effects].some(effects =>
    Array.isArray(effects) && effects.some(effect => effect?.active !== false && (
      ['asleep','unconscious','dead'].includes(effect?.condition) ||
      ['死亡','已死亡','昏迷','失去意识','睡眠','熟睡'].includes(effect?.label)
    )));
}

export function normalizeCalendar(input = {}) {
  const source = record(input) ? input : {};
  const rawWorkdays = Array.isArray(source.workdays) && source.workdays.length ? source.workdays : [1, 2, 3, 4, 5];
  const workdays = [...new Set(rawWorkdays.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))];
  const parsed = [
    ...(Array.isArray(source.holidays) ? source.holidays.map((item) => holidayEntry(item, "holiday")) : []),
    ...(Array.isArray(source.makeupWorkdays) ? source.makeupWorkdays.map((item) => holidayEntry(item, "workday_makeup")) : []),
  ].filter(Boolean);
  const holidayMap = new Map();
  for (const holiday of parsed) holidayMap.set(holiday.date, holiday);
  const scheduleSlots = Array.isArray(source.scheduleSlots) && source.scheduleSlots.length
    ? source.scheduleSlots.slice(0, 24).filter(record).map((slot, index) => {
      const name = clean(slot.name, 40);
      const start = clean(slot.start, 5);
      const end = clean(slot.end, 5);
      if (!name || parseClock(start) === null || parseClock(end) === null || start === "24:00") {
        throw error("ERR_INVALID_CALENDAR_SLOT", `日历时段 ${index} 的名称或时间范围无效。`, { index });
      }
      return { ...clone(slot), name, start, end, category: ["duty", "rest", "activity", "sleep"].includes(slot.category) ? slot.category : "activity" };
    })
    : clone(DEFAULT_SCHEDULE_SLOTS);
  return {
    ...clone(source),
    enabled: source.enabled !== false,
    locale: clean(source.locale, 30) || "zh-CN",
    workdays,
    holidays: [...holidayMap.values()].slice(0, 200),
    scheduleSlots,
  };
}

export function getCalendarInfo(timeString, calendarInput = {}) {
  const calendar = normalizeCalendar(calendarInput);
  const timestamp = parseTimestamp(timeString);
  if (!Number.isFinite(timestamp)) return { valid: false, year: 0, month: 0, date: 0, dayOfWeek: 0, dayName: "", clock: "", timeSlot: "未知时段", slotCategory: "activity", isWorkday: false, holidayName: "", tag: "故事时间未定" };
  const date = new Date(timestamp);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const dayOfWeek = date.getUTCDay();
  const dayNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const clock = `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  const ymd = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const md = ymd.slice(5);
  const holiday = calendar.holidays.find((item) => item.date === ymd || item.date === md);
  let isWorkday = calendar.workdays.includes(dayOfWeek);
  if (holiday?.type === "holiday" || holiday?.type === "vacation") isWorkday = false;
  else if (holiday?.type === "workday_makeup") isWorkday = true;
  const slot = calendar.scheduleSlots.find((item) => timeRangeContains({ start: item.start, end: item.end }, clock));
  const slotName = slot?.name || (clock >= "21:00" || clock < "06:00" ? "夜间休息" : "日间活动");
  const slotCategory = slot?.category || "activity";
  const status = holiday?.name ? `${holiday.name}${isWorkday ? "(补)" : "(休)"}` : (isWorkday ? "活动日" : "休息日");
  return { valid: true, year, month, date: day, dayOfWeek, dayName: dayNames[dayOfWeek], dayOfWeekText: dayNames[dayOfWeek], clock, ymd, timeSlot: slotName, slotName, slotCategory, isWorkday, holidayName: holiday?.name || "", tag: `${year}年${month}月${day}日 · ${dayNames[dayOfWeek]} · ${slotName} · ${status}` };
}

export function timeRangeContains(range, time) {
  const source = Array.isArray(range) ? { start: range[0], end: range[1] } : (record(range) ? range : {});
  const start = clean(source.start, 5);
  const end = clean(source.end, 5);
  const current = timeValue(time);
  const startMinute = parseClock(start);
  const endMinute = parseClock(end);
  const currentMinute = parseClock(current, { allowEndOfDay: false });
  if (startMinute === null || endMinute === null || currentMinute === null || start === "24:00") return false;
  return startMinute <= endMinute
    ? currentMinute >= startMinute && currentMinute < endMinute
    : currentMinute >= startMinute || currentMinute < endMinute;
}

export function normalizeSchedules(list = [], { idFactory } = {}) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 50).filter(record).map((raw, index) => {
    const rawRange = raw.timeRange;
    const start = clean(Array.isArray(rawRange) ? rawRange[0] : rawRange?.start, 5) || "08:00";
    const end = clean(Array.isArray(rawRange) ? rawRange[1] : rawRange?.end, 5) || "17:00";
    if (parseClock(start) === null || parseClock(end) === null || start === "24:00") {
      throw error("ERR_INVALID_SCHEDULE_TIME_RANGE", `日程 ${index} 的时间范围无效。`, { index });
    }
    return {
      ...clone(raw),
      id: clean(raw.id, 100) || generatedId(idFactory, "schedule", index, raw),
      name: clean(raw.name, 100) || "常规作息日程",
      enabled: raw.enabled !== false,
      targetCharacterIds: (Array.isArray(raw.targetCharacterIds) ? raw.targetCharacterIds : []).map((id) => clean(id, 100)).filter(Boolean),
      targetRoles: (Array.isArray(raw.targetRoles) ? raw.targetRoles : []).map((role) => clean(role, 60)).filter(Boolean),
      days: (Array.isArray(raw.days) ? raw.days : []).map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6),
      timeRange: { ...(record(rawRange) ? clone(rawRange) : {}), start, end },
      destination: normalizeLocation(record(raw.destination) ? raw.destination : {}),
      expectedBehavior: clean(raw.expectedBehavior, 100) || "按日程行动中",
      activityTag: clean(raw.activityTag, 40) || "日常",
      workdayOnly: raw.workdayOnly === true,
      refreshPolicy: ["rule", "model_if_exception", "always_model"].includes(raw.refreshPolicy) ? raw.refreshPolicy : "rule",
    };
  });
}

export function activeScheduleException(character, now) {
  const exceptions = Array.isArray(character.profile?.scheduleExceptions) ? character.profile.scheduleExceptions
    : Array.isArray(character.temporary?.scheduleExceptions) ? character.temporary.scheduleExceptions : [];
  return exceptions.find((item) => item?.lock === true || (item?.expiresAt && parseTimestamp(item.expiresAt) > parseTimestamp(now))) || null;
}

function scheduleMatchesCharacter(schedule, character) {
  const matchesId = schedule.targetCharacterIds.includes(character.id);
  const matchesRole = schedule.targetRoles.some((role) => String(character.fixed?.role || character.role || "").includes(role));
  const all = !schedule.targetCharacterIds.length && !schedule.targetRoles.length;
  return { matched: matchesId || matchesRole || all, matchesId };
}

export function evaluatePresenceSchedule(world, protectedSpatialIds = []) {
  if (!record(world)) return { world, appliedCount: 0, changes: [], diagnostics: [{ code: "INVALID_WORLD", message: "世界状态必须是对象。" }] };
  const nextWorld = clone(world);
  const changes = [];
  const diagnostics = [];
  if (!Array.isArray(world.characters) || !world.characters.length) return { world: nextWorld, appliedCount: 0, changes, diagnostics };
  const calendarInfo = getCalendarInfo(world.time, world.calendar);
  if (!calendarInfo.valid) {
    diagnostics.push({ code: "INVALID_WORLD_TIME", message: "世界时间无效，未应用日程。" });
    return { world: nextWorld, appliedCount: 0, changes, diagnostics };
  }
  const protectedIds = new Set(Array.isArray(protectedSpatialIds) ? protectedSpatialIds : []);
  const registry = Array.isArray(world.locationRegistry) ? world.locationRegistry : [];
  const schedules = normalizeSchedules(world.schedules).filter((schedule) => schedule.enabled);
  const now = world.time;
  for (const character of nextWorld.characters) {
    if (!record(character) || character.present === false || isIncapacitated(character) || protectedIds.has(character.id)) continue;
    if (sameScene(character.location, world.location, world.useSceneIds !== false, registry)) continue;
    if (activeScheduleException(character, now)) continue;
    let matched = null;
    for (const schedule of schedules) {
      if (schedule.days.length && !schedule.days.includes(calendarInfo.dayOfWeek)) continue;
      if (schedule.workdayOnly && !calendarInfo.isWorkday) continue;
      if (!timeRangeContains(schedule.timeRange, calendarInfo.clock)) continue;
      const result = scheduleMatchesCharacter(schedule, character);
      if (!result.matched) continue;
      const destination = scheduleDestinationStatus(schedule.destination, registry);
      if (!destination.valid) {
        diagnostics.push({ code: destination.code, scheduleId: schedule.id, characterId: character.id, requestedId: destination.requestedId, message: "日程目的地未知或无效，已跳过该移动。" });
        continue;
      }
      matched = { schedule, destination: destination.location, behavior: schedule.expectedBehavior };
      if (result.matchesId) break;
    }
    if (!matched) {
      const resident = character.profile?.residentLocation ?? character.variable?.residentLocation;
      if (resident && (calendarInfo.slotCategory === "sleep" || !calendarInfo.isWorkday)) {
        const destination = scheduleDestinationStatus(resident, registry);
        if (destination.valid) matched = { destination: destination.location, behavior: "在居所休憩中" };
        else diagnostics.push({ code: destination.code, characterId: character.id, requestedId: destination.requestedId, message: "常住地点未知或无效，未自动移动。" });
      }
    }
    if (!matched?.destination?.path?.length) continue;
    if (sameScene(character.location, matched.destination, world.useSceneIds !== false, registry)) continue;
    const fromPath = locationPath(character.location?.path).join(" > ");
    const toPath = locationPath(matched.destination.path).join(" > ");
    character.location = clone(matched.destination);
    if (record(character.profile)) {
      if (matched.behavior) character.profile.behavior = matched.behavior;
    } else {
      character.temporary = record(character.temporary) ? character.temporary : {};
      if (matched.behavior) character.temporary.behavior = matched.behavior;
    }
    character.sceneActivity = record(character.sceneActivity) ? character.sceneActivity : {};
    character.sceneActivity.lastActionAt = now;
    changes.push({ characterId: character.id, characterName: character.fixed?.name || character.name || character.id, from: fromPath, to: toPath, behavior: matched.behavior || "" });
  }
  return { world: nextWorld, appliedCount: changes.length, changes, diagnostics };
}

export function updateSceneActivity(before, world, result = {}) {
  const nextWorld = clone(world);
  if (!record(before) || !record(nextWorld) || !Array.isArray(nextWorld.characters)) return nextWorld;
  const time = typeof nextWorld.time === "string" ? nextWorld.time : "";
  const previousCharacters = new Map((Array.isArray(before.characters) ? before.characters : []).filter(record).map((character) => [character.id, character]));
  const patches = new Map((Array.isArray(result.characterChanges) ? result.characterChanges : []).filter(record).map((change) => [change.id, change]));
  for (const character of nextWorld.characters) {
    if (!record(character)) continue;
    const old = previousCharacters.get(character.id);
    const wasPresent = Boolean(old && old.present !== false && sameScene(old.location, before.location, before.useSceneIds !== false, before.locationRegistry));
    const isPresent = character.present !== false && sameScene(character.location, nextWorld.location, nextWorld.useSceneIds !== false, nextWorld.locationRegistry);
    const activity = { ...(record(old?.sceneActivity) ? clone(old.sceneActivity) : {}), ...(record(character.sceneActivity) ? clone(character.sceneActivity) : {}) };
    if (wasPresent && !isPresent) {
      activity.awaySince = time;
      activity.lastActionAt = time;
    } else if (!isPresent && old && ((character.profile?.behavior ?? character.temporary?.behavior) !== (old.profile?.behavior ?? old.temporary?.behavior) || !sameScene(character.location, old.location, nextWorld.useSceneIds !== false, nextWorld.locationRegistry))) {
      activity.lastActionAt = time;
    } else if (!isPresent && !old && !activity.awaySince) {
      activity.awaySince = time;
    }
    if (isPresent) {
      activity.lastSeenAt = time;
      delete activity.awaySince;
      if (!wasPresent && old?.sceneActivity?.awaySince && parseTimestamp(time) > parseTimestamp(old.sceneActivity.awaySince)) {
        activity.lastActionAt = time;
      }
    }
    character.sceneActivity = activity;
    const patch = patches.get(character.id);
    if (patch && !isPresent && (patch.location || patch.profile)) activity.lastActionAt = time;
  }
  return nextWorld;
}

export const relationshipRules = clone(RELATIONSHIP_RULES);
