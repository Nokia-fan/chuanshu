const FIXED_FIELDS = [
  "age",
  "mbti",
  "personalityKeywords",
  "identityKeywords",
  "hairColor",
  "appearance",
  "body",
];

const TEMPORARY_FIELDS = [
  "behavior",
  "expression",
  "expressionKey",
  "psychology",
  "pose",
  "holdingItem",
  "effects",
  "scheduleExceptions",
];

const VARIABLE_FIELDS = [
  "hairStyle",
  "clothing",
  "attitude",
  "relationship",
  "intimacy",
  "memories",
  "possibilities",
  "socialIdentity",
  "residentLocation",
];

const ROOT_FIELDS = [
  "id",
  "name",
  "role",
  "description",
  "background",
  "firstMessage",
  "profile",
  "location",
  "present",
  "media",
  "extra",
  "sceneActivity",
  "gender",
];

const META_PREFIX = "__cardAdapterV1";
const META_MARKER = "chuanshu.card-adapter";
const META_VERSION = 1;
const GROUPED_FIELDS = new Set([
  "cardVersion",
  "schemaVersion",
  "id",
  "fixed",
  "temporary",
  "variable",
  "media",
  "extra",
]);
const TEMPLATE_FIELDS = new Set(["id", "kind", "name", "character", "updatedAt"]);
const FLAT_FIELDS = new Set(ROOT_FIELDS);
const FIXED_GROUP_FIELDS = new Set([
  "name",
  "gender",
  "role",
  "description",
  "background",
  "firstMessage",
  ...FIXED_FIELDS,
]);
const TEMPORARY_GROUP_FIELDS = new Set(["location", "present", ...TEMPORARY_FIELDS]);
const VARIABLE_GROUP_FIELDS = new Set(VARIABLE_FIELDS);

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (!isRecord(value)) return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) setOwn(result, key, clone(item));
  return result;
}

function diagnostic(code, path, message, severity = "error") {
  return { code, path, message, severity };
}

function unwrap(payload) {
  if (!isRecord(payload)) return { format: null, card: null, template: null };
  if (payload.kind === "character" && isRecord(payload.character)) {
    return { format: "template", card: payload.character, template: payload };
  }
  if (isRecord(payload.character) && (payload.kind === "character" || payload.characterKind === "character")) {
    return { format: "template", card: payload.character, template: payload };
  }
  if (isRecord(payload.fixed) || isRecord(payload.temporary) || isRecord(payload.variable)) {
    return { format: "grouped", card: payload, template: null };
  }
  if (isRecord(payload.profile) || (typeof payload.name === "string" && ("id" in payload || "extra" in payload))) {
    return { format: "flat", card: payload, template: null };
  }
  return { format: null, card: payload, template: null };
}

function metadataEntry(card) {
  if (!isRecord(card)) return null;
  for (const [key, value] of Object.entries(card)) {
    if (
      key.startsWith(META_PREFIX) &&
      isRecord(value) &&
      value.marker === META_MARKER &&
      value.version === META_VERSION &&
      ["grouped", "flat", "template"].includes(value.originFormat) &&
      ["grouped", "flat"].includes(value.dataFormat) &&
      Object.hasOwn(value, "groupedUnknown") &&
      Object.hasOwn(value, "flatUnknown") &&
      Object.hasOwn(value, "templateShell")
    ) {
      return { key, value };
    }
  }
  return null;
}

function withoutMetadata(card) {
  const result = clone(card);
  const found = metadataEntry(result);
  if (found) delete result[found.key];
  return result;
}

function createState(originFormat, template, card, dataFormat = originFormat) {
  const state = {
    marker: META_MARKER,
    version: META_VERSION,
    originFormat,
    dataFormat,
    groupedUnknown: null,
    groupedMarkers: null,
    flatUnknown: null,
    flatExtraSnapshot: null,
    templateShell: null,
  };

  if (dataFormat === "grouped") {
    const fixed = isRecord(card.fixed) ? card.fixed : {};
    const temporary = isRecord(card.temporary) ? card.temporary : {};
    const variable = isRecord(card.variable) ? card.variable : {};
    state.groupedMarkers = {
      hasCardVersion: Object.hasOwn(card, "cardVersion"),
      cardVersion: clone(card.cardVersion),
      hasSchemaVersion: Object.hasOwn(card, "schemaVersion"),
      schemaVersion: clone(card.schemaVersion),
    };
    state.groupedUnknown = {
      root: Object.fromEntries(Object.entries(card).filter(([key]) => !GROUPED_FIELDS.has(key))),
      fixed: Object.fromEntries(Object.entries(fixed).filter(([key]) => !FIXED_GROUP_FIELDS.has(key))),
      temporary: Object.fromEntries(Object.entries(temporary).filter(([key]) => !TEMPORARY_GROUP_FIELDS.has(key))),
      variable: Object.fromEntries(Object.entries(variable).filter(([key]) => !VARIABLE_GROUP_FIELDS.has(key))),
    };
  }

  if (dataFormat === "flat") {
    const profile = isRecord(card.profile) ? card.profile : {};
    state.flatExtraSnapshot = {
      hasExtra: Object.hasOwn(card, "extra"),
      extra: clone(card.extra),
    };
    state.flatUnknown = {
      root: Object.fromEntries(Object.entries(card).filter(([key]) => !FLAT_FIELDS.has(key))),
      profile: Object.fromEntries(
        Object.entries(profile).filter(([key]) => ![...FIXED_FIELDS, ...TEMPORARY_FIELDS, ...VARIABLE_FIELDS, "outfitId", "outfitBase"].includes(key)),
      ),
    };
  }

  if (template) {
    state.templateShell = Object.fromEntries(Object.entries(template).filter(([key]) => key !== "character"));
  }

  return state;
}

function ensureState(inputCard, state) {
  const output = withoutMetadata(inputCard);
  let key = META_PREFIX;
  let suffix = 1;
  while (Object.hasOwn(output, key)) key = `${META_PREFIX}_${suffix++}`;
  output[key] = clone(state);
  return output;
}

function getState(card, template, dataFormat) {
  const existing = metadataEntry(card);
  if (existing) return clone(existing.value);
  return createState(template ? "template" : dataFormat, template, card, dataFormat);
}

function idFrom(unwrapped) {
  if (isRecord(unwrapped.card) && unwrapped.card.id !== undefined && unwrapped.card.id !== null && String(unwrapped.card.id).trim() !== "") {
    return String(unwrapped.card.id);
  }
  if (unwrapped.template && unwrapped.template.id !== undefined && unwrapped.template.id !== null && String(unwrapped.template.id).trim() !== "") {
    return String(unwrapped.template.id);
  }
  return "";
}

function makeId(unwrapped, options, diagnostics) {
  const existing = idFrom(unwrapped);
  if (existing) return existing;
  if (typeof options.idFactory === "function") {
    try {
      const generated = options.idFactory({ format: unwrapped.format, payload: clone(unwrapped.card) });
      if (generated !== undefined && generated !== null && String(generated).trim() !== "") return String(generated);
      diagnostics.push(diagnostic("ID_FACTORY_EMPTY", "id", "idFactory 未返回非空 ID"));
      return "";
    } catch (error) {
      diagnostics.push(diagnostic("ID_FACTORY_FAILED", "id", `idFactory 执行失败：${error?.message ?? String(error)}`));
      return "";
    }
  }
  diagnostics.push(diagnostic("MISSING_ID", "id", "角色卡缺少稳定 ID；请提供 ID 或注入 idFactory"));
  return "";
}

function ensurePlainGroups(card, diagnostics) {
  for (const field of ["fixed", "temporary", "variable"]) {
    if (card[field] !== undefined && !isRecord(card[field])) {
      diagnostics.push(diagnostic("INVALID_GROUP", field, `${field} 必须是对象`));
    }
  }
  if (card.profile !== undefined && !isRecord(card.profile)) {
    diagnostics.push(diagnostic("INVALID_PROFILE", "profile", "profile 必须是对象"));
  }
}

function fromGrouped(card, id, state, diagnostics) {
  const fixed = isRecord(card.fixed) ? card.fixed : {};
  const temporary = isRecord(card.temporary) ? card.temporary : {};
  const variable = isRecord(card.variable) ? card.variable : {};
  const profile = {};
  for (const key of FIXED_FIELDS) if (Object.hasOwn(fixed, key)) profile[key] = clone(fixed[key]);
  for (const key of TEMPORARY_FIELDS) if (Object.hasOwn(temporary, key)) profile[key] = clone(temporary[key]);
  for (const key of VARIABLE_FIELDS) if (Object.hasOwn(variable, key)) profile[key] = clone(variable[key]);

  const extra = isRecord(card.extra) ? clone(card.extra) : card.extra === undefined ? {} : clone(card.extra);
  let gender = Object.hasOwn(fixed, "gender") ? clone(fixed.gender) : undefined;
  const chuanshu = isRecord(extra) && isRecord(extra.chuanshu) ? extra.chuanshu : null;
  if (gender === undefined && chuanshu && Object.hasOwn(chuanshu, "gender")) gender = clone(chuanshu.gender);
  if (Object.hasOwn(fixed, "gender") && chuanshu && Object.hasOwn(chuanshu, "gender") && !deepEqual(fixed.gender, chuanshu.gender)) {
    diagnostics.push(diagnostic("GENDER_CONFLICT", "extra.chuanshu.gender", "fixed.gender 与 extra.chuanshu.gender 不同；两值均已保留", "warning"));
  }

  const runtime = isRecord(extra) && isRecord(extra.runtime_state) ? extra.runtime_state : {};
  if (Object.hasOwn(runtime, "outfitId")) profile.outfitId = clone(runtime.outfitId);
  if (Object.hasOwn(runtime, "outfitBase")) profile.outfitBase = clone(runtime.outfitBase);
  const sceneActivity = Object.hasOwn(runtime, "sceneActivity") ? clone(runtime.sceneActivity) : undefined;

  const output = {
    id,
    name: Object.hasOwn(fixed, "name") ? clone(fixed.name) : "",
    role: Object.hasOwn(fixed, "role") ? clone(fixed.role) : "",
    description: Object.hasOwn(fixed, "description") ? clone(fixed.description) : "",
    background: Object.hasOwn(fixed, "background") ? clone(fixed.background) : "",
    ...(Object.hasOwn(fixed, "firstMessage") ? { firstMessage: clone(fixed.firstMessage) } : {}),
    profile,
    location: Object.hasOwn(temporary, "location") ? clone(temporary.location) : {},
    present: Object.hasOwn(temporary, "present") ? clone(temporary.present) : true,
    media: Object.hasOwn(card, "media") ? clone(card.media) : {},
    extra,
  };
  if (gender !== undefined) output.gender = gender;
  if (sceneActivity !== undefined) output.sceneActivity = sceneActivity;

  return ensureState(output, state);
}

function toFlat(card, unwrapped, state, id, diagnostics) {
  if (unwrapped.format === "flat") {
    const output = withoutMetadata(card);
    output.id = id;
    if (!isRecord(output.profile)) output.profile = {};
    return ensureState(output, state);
  }
  if (unwrapped.format === "grouped") {
    const output = fromGrouped(card, id, state, diagnostics);
    return output;
  }
  return null;
}

function groupUnknownInto(card, state) {
  const unknown = state.groupedUnknown;
  if (!isRecord(unknown)) return card;
  for (const [key, value] of Object.entries(unknown.root ?? {})) {
    if (!Object.hasOwn(card, key)) setOwn(card, key, clone(value));
  }
  for (const [groupName, allowed] of [["fixed", FIXED_GROUP_FIELDS], ["temporary", TEMPORARY_GROUP_FIELDS], ["variable", VARIABLE_GROUP_FIELDS]]) {
    for (const [key, value] of Object.entries(unknown[groupName] ?? {})) {
      if (!allowed.has(key) && !Object.hasOwn(card[groupName], key)) setOwn(card[groupName], key, clone(value));
    }
  }
  return card;
}

function runtimeExtra(flat, diagnostics) {
  const extra = isRecord(flat.extra) ? clone(flat.extra) : flat.extra === undefined ? {} : clone(flat.extra);
  const profile = isRecord(flat.profile) ? flat.profile : {};
  const runtimeKeys = ["outfitId", "outfitBase"];
  const runtimePresent = runtimeKeys.some((key) => Object.hasOwn(profile, key)) || Object.hasOwn(flat, "sceneActivity");
  if (!runtimePresent) return extra;
  if (!isRecord(extra)) {
    diagnostics.push(diagnostic("EXTRA_NOT_OBJECT", "extra", "extra 不是对象；运行扩展由 adapter metadata 保留", "warning"));
    return extra;
  }
  const runtime = isRecord(extra.runtime_state) ? clone(extra.runtime_state) : {};
  for (const key of runtimeKeys) {
    if (!Object.hasOwn(profile, key)) continue;
    if (Object.hasOwn(runtime, key) && !deepEqual(runtime[key], profile[key])) {
      diagnostics.push(diagnostic("RUNTIME_EXTENSION_CONFLICT", `extra.runtime_state.${key}`, `profile.${key} 与 extra.runtime_state.${key} 不同；profile 值用于 grouped 字段`, "warning"));
    }
    runtime[key] = clone(profile[key]);
  }
  if (Object.hasOwn(flat, "sceneActivity")) {
    if (Object.hasOwn(runtime, "sceneActivity") && !deepEqual(runtime.sceneActivity, flat.sceneActivity)) {
      diagnostics.push(diagnostic("RUNTIME_EXTENSION_CONFLICT", "extra.runtime_state.sceneActivity", "sceneActivity 与 extra.runtime_state.sceneActivity 不同；顶层 sceneActivity 用于 grouped 字段", "warning"));
    }
    runtime.sceneActivity = clone(flat.sceneActivity);
  }
  extra.runtime_state = runtime;
  return extra;
}

function toGrouped(flat, state, diagnostics) {
  const profile = isRecord(flat.profile) ? flat.profile : {};
  const fixed = {
    name: Object.hasOwn(flat, "name") ? clone(flat.name) : "",
    role: Object.hasOwn(flat, "role") ? clone(flat.role) : "",
    description: Object.hasOwn(flat, "description") ? clone(flat.description) : "",
    background: Object.hasOwn(flat, "background") ? clone(flat.background) : "",
    ...(Object.hasOwn(flat, "firstMessage") ? { firstMessage: clone(flat.firstMessage) } : {}),
  };
  if (Object.hasOwn(flat, "gender")) fixed.gender = clone(flat.gender);
  else if (isRecord(flat.extra) && isRecord(flat.extra.chuanshu) && Object.hasOwn(flat.extra.chuanshu, "gender")) {
    fixed.gender = clone(flat.extra.chuanshu.gender);
  }
  for (const key of FIXED_FIELDS) if (Object.hasOwn(profile, key)) fixed[key] = clone(profile[key]);

  const temporary = {
    location: Object.hasOwn(flat, "location") ? clone(flat.location) : {},
    present: Object.hasOwn(flat, "present") ? clone(flat.present) : true,
  };
  for (const key of TEMPORARY_FIELDS) if (Object.hasOwn(profile, key)) temporary[key] = clone(profile[key]);
  const variable = {};
  for (const key of VARIABLE_FIELDS) if (Object.hasOwn(profile, key)) variable[key] = clone(profile[key]);

  const output = {
    cardVersion: state.groupedMarkers?.hasCardVersion
      ? clone(state.groupedMarkers.cardVersion)
      : Object.hasOwn(flat, "cardVersion") ? clone(flat.cardVersion) : 2,
    schemaVersion: state.groupedMarkers?.hasSchemaVersion
      ? clone(state.groupedMarkers.schemaVersion)
      : Object.hasOwn(flat, "schemaVersion") ? clone(flat.schemaVersion) : "rumu-parity-v1",
    id: clone(flat.id),
    fixed,
    temporary,
    variable,
    media: Object.hasOwn(flat, "media") ? clone(flat.media) : {},
    extra: runtimeExtra(flat, diagnostics),
  };
  if (state.groupedUnknown) groupUnknownInto(output, state);

  if (state.flatUnknown) {
    for (const [key, value] of Object.entries(state.flatUnknown.root ?? {})) {
      if (!Object.hasOwn(output, key)) {
        diagnostics.push(diagnostic("PRESERVED_FLAT_EXTENSION", key, "flat 扩展通过 adapter metadata 保留", "warning"));
      }
    }
  }
  return ensureState(output, state);
}

function deepEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => deepEqual(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && deepEqual(left[key], right[key]));
}

function restoreFlatUnknown(flat, state) {
  const unknown = state.flatUnknown;
  if (!isRecord(unknown)) return flat;
  for (const [key, value] of Object.entries(unknown.root ?? {})) if (!Object.hasOwn(flat, key)) setOwn(flat, key, clone(value));
  if (!isRecord(flat.profile)) flat.profile = {};
  for (const [key, value] of Object.entries(unknown.profile ?? {})) if (!Object.hasOwn(flat.profile, key)) setOwn(flat.profile, key, clone(value));
  return flat;
}

function restoreFlatExtra(flat, state) {
  const snapshot = state.flatExtraSnapshot;
  if (!snapshot) return flat;
  const currentExtra = isRecord(flat.extra) ? clone(flat.extra) : flat.extra;
  const originalExtra = isRecord(snapshot.extra) ? clone(snapshot.extra) : snapshot.extra;
  if (!isRecord(currentExtra) || !isRecord(originalExtra)) {
    if (snapshot.hasExtra) flat.extra = clone(originalExtra);
    else delete flat.extra;
    return flat;
  }

  const runtime = isRecord(currentExtra.runtime_state) ? clone(currentExtra.runtime_state) : null;
  const originalRuntime = isRecord(originalExtra.runtime_state) ? originalExtra.runtime_state : {};
  if (runtime) {
    for (const key of ["outfitId", "outfitBase", "sceneActivity"]) {
      const mappedValue = key === "sceneActivity" ? flat.sceneActivity : flat.profile?.[key];
      if (!Object.hasOwn(originalRuntime, key) && Object.hasOwn(runtime, key) && deepEqual(runtime[key], mappedValue)) {
        delete runtime[key];
      } else if (Object.hasOwn(originalRuntime, key) && deepEqual(runtime[key], mappedValue) && !deepEqual(originalRuntime[key], mappedValue)) {
        runtime[key] = clone(originalRuntime[key]);
      }
    }
    if (Object.keys(runtime).length === 0 && !Object.hasOwn(originalExtra, "runtime_state")) delete currentExtra.runtime_state;
    else currentExtra.runtime_state = runtime;
  }
  flat.extra = currentExtra;
  return flat;
}

function restoreGroupedUnknown(grouped, state) {
  groupUnknownInto(grouped, state);
  if (state.groupedMarkers) {
    if (state.groupedMarkers.hasCardVersion) grouped.cardVersion = clone(state.groupedMarkers.cardVersion);
    else delete grouped.cardVersion;
    if (state.groupedMarkers.hasSchemaVersion) grouped.schemaVersion = clone(state.groupedMarkers.schemaVersion);
    else delete grouped.schemaVersion;
  }
  return grouped;
}

function buildTemplate(card, state, diagnostics) {
  const shell = isRecord(state.templateShell) ? clone(state.templateShell) : {};
  let inner = withoutMetadata(card);
  const found = metadataEntry(card);
  if (state.originFormat === "template") {
    if (state.dataFormat === "grouped") inner = restoreGroupedUnknown(inner, state);
    if (state.dataFormat === "flat") inner = restoreFlatUnknown(inner, state);
  } else if (found) {
    const retained = ensureState(inner, state);
    inner = retained;
  }
  if (state.originFormat !== "template" || shell.id === undefined) shell.id = card.id;
  shell.kind = "character";
  if (state.originFormat !== "template" || shell.name === undefined) shell.name = card.name;
  if (inner.id === undefined || inner.id === "") inner.id = card.id;
  shell.character = inner;
  if (shell.id === undefined) diagnostics.push(diagnostic("MISSING_TEMPLATE_ID", "id", "模板外壳缺少 ID"));
  return shell;
}

/** Return the recognized shell name: grouped, flat, template, or unknown. */
export function detectCardFormat(payload) {
  return unwrap(payload).format ?? "unknown";
}

/** Validate a card shell and return structured diagnostics without changing it. */
export function validateCard(payload) {
  const unwrapped = unwrap(payload);
  const diagnostics = [];
  if (!isRecord(payload)) {
    diagnostics.push(diagnostic("INVALID_CARD", "$", "角色卡必须是 JSON 对象"));
    return { valid: false, format: "unknown", diagnostics };
  }
  if (!unwrapped.format || !isRecord(unwrapped.card)) {
    diagnostics.push(diagnostic("UNKNOWN_FORMAT", "$", "无法识别 grouped、flat 或 template 角色卡"));
    return { valid: false, format: "unknown", diagnostics };
  }
  ensurePlainGroups(unwrapped.card, diagnostics);
  if (unwrapped.format === "template" && unwrapped.template.kind !== "character") {
    diagnostics.push(diagnostic("INVALID_TEMPLATE_KIND", "kind", "模板 kind 必须为 character"));
  }
  if (!idFrom(unwrapped)) diagnostics.push(diagnostic("MISSING_ID", "id", "角色卡缺少稳定 ID；请提供 ID 或注入 idFactory"));
  if (unwrapped.format === "grouped" && unwrapped.card.cardVersion === 2 && unwrapped.card.schemaVersion !== "rumu-parity-v1") {
    diagnostics.push(diagnostic("SCHEMA_MARKER_UNRECOGNIZED", "schemaVersion", "cardVersion 为 2，但 schemaVersion 缺失或不属于 rumu-parity-v1", "warning"));
  }
  const valid = !diagnostics.some((item) => item.severity === "error");
  return { valid, format: unwrapped.format, diagnostics };
}

export function convertCard(payload, targetFormat, options = {}) {
  options ??= {};
  const diagnostics = [];
  if (!["grouped", "flat", "template"].includes(targetFormat)) {
    return { success: false, format: targetFormat, payload: null, diagnostics: [diagnostic("UNKNOWN_TARGET", "targetFormat", "目标格式必须是 grouped、flat 或 template")] };
  }
  if (!isRecord(payload)) {
    return { success: false, format: "unknown", payload: null, diagnostics: [diagnostic("INVALID_CARD", "$", "角色卡必须是 JSON 对象")] };
  }
  const unwrapped = unwrap(payload);
  if (!unwrapped.format || !isRecord(unwrapped.card)) {
    return { success: false, format: "unknown", payload: null, diagnostics: [diagnostic("UNKNOWN_FORMAT", "$", "无法识别 grouped、flat 或 template 角色卡")] };
  }
  ensurePlainGroups(unwrapped.card, diagnostics);
  if (unwrapped.format === "template" && unwrapped.template.kind !== "character") {
    diagnostics.push(diagnostic("INVALID_TEMPLATE_KIND", "kind", "模板 kind 必须为 character"));
  }
  if (diagnostics.some((item) => item.severity === "error")) {
    return { success: false, format: unwrapped.format, payload: null, diagnostics };
  }

  const cardUnwrapped = unwrapped.format === "template" ? unwrap(unwrapped.card) : unwrapped;
  const state = getState(cardUnwrapped.card, unwrapped.template, cardUnwrapped.format);
  const cardFormat = cardUnwrapped.format;
  if (!cardFormat || cardFormat === "unknown" || cardUnwrapped.format === "template") {
    return { success: false, format: unwrapped.format, payload: null, diagnostics: [diagnostic("INVALID_TEMPLATE_CARD", "character", "模板中的 character 必须是 grouped 或 flat 角色卡")] };
  }

  const id = makeId({ ...cardUnwrapped, template: unwrapped.template }, options, diagnostics);
  if (!id) return { success: false, format: unwrapped.format, payload: null, diagnostics };
  if (cardUnwrapped.format === "grouped" && cardUnwrapped.card.cardVersion === 2 && cardUnwrapped.card.schemaVersion !== "rumu-parity-v1") {
    diagnostics.push(diagnostic("SCHEMA_MARKER_UNRECOGNIZED", "schemaVersion", "保留原 schemaVersion；不会仅凭 cardVersion: 2 覆盖旧卡", "warning"));
  }

  if (targetFormat === unwrapped.format && idFrom({ ...cardUnwrapped, template: unwrapped.template })) {
    return { success: true, format: targetFormat, payload: clone(payload), diagnostics };
  }

  let flat = toFlat(cardUnwrapped.card, cardUnwrapped, state, id, diagnostics);
  if (!flat) return { success: false, format: unwrapped.format, payload: null, diagnostics };

  let converted;
  if (targetFormat === "flat") {
    converted = flat;
  } else if (targetFormat === "grouped") {
    converted = toGrouped(flat, state, diagnostics);
  } else {
    const templateCard = state.originFormat === "template" && state.dataFormat === "grouped"
      ? toGrouped(flat, state, diagnostics)
      : flat;
    converted = buildTemplate(templateCard, state, diagnostics);
  }

  const originFormat = state.originFormat;
  if (targetFormat === originFormat && originFormat !== "template") {
    if (targetFormat === "flat") converted = restoreFlatExtra(restoreFlatUnknown(withoutMetadata(converted), state), state);
    if (targetFormat === "grouped") converted = restoreGroupedUnknown(withoutMetadata(converted), state);
  }
  const valid = diagnostics.every((item) => item.severity !== "error");
  return { success: valid, format: targetFormat, payload: clone(converted), diagnostics };
}

/** Convert a grouped, flat, or template card to the flat runtime shape. */
export function toFlatCharacter(payload, options = {}) {
  return convertCard(payload, "flat", options);
}

/** Convert a grouped, flat, or template card to the grouped persistence shape. */
export function toGroupedCard(payload, options = {}) {
  return convertCard(payload, "grouped", options);
}

/** Convert a grouped, flat, or template card to a character template shell. */
export function toCharacterTemplate(payload, options = {}) {
  return convertCard(payload, "template", options);
}
