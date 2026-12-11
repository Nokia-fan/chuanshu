const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const ENTITY_FIELDS = Object.freeze({
  worldbook: new Set(['name', 'pattern', 'content', 'enabled', 'triggers', 'keywords', 'title', 'description', 'source_range', 'unlock_condition', 'extra']),
  skill: new Set(['name', 'description', 'instructions', 'enabled', 'triggers', 'keywords', 'source_range', 'unlock_condition', 'extra']),
  event: new Set(['title', 'name', 'description', 'summary', 'status', 'trigger', 'trigger_type', 'keyword', 'at', 'initialAt', 'afterEventId', 'actionKeywords', 'catalystKeyword', 'catalystMinutes', 'storyAt', 'prerequisite_event_ids', 'requires', 'depends_on', 'character_ids', 'character_id', 'location', 'source_range', 'unlock_condition', 'extra']),
  record: new Set(['title', 'content', 'text', 'summary', 'source', 'kind', 'extra']),
  memory: new Set(['title', 'content', 'text', 'summary', 'importance', 'source', 'extra']),
  schedule: new Set(['name', 'enabled', 'targetCharacterIds', 'targetRoles', 'days', 'timeRange', 'destination', 'expectedBehavior', 'activityTag', 'workdayOnly', 'refreshPolicy', 'extra', 'source']),
  location: new Set(['parentId', 'name', 'aliases', 'rawPath', 'path', 'sceneId', 'description', 'openHours', 'residentCharacterIds', 'dynamicStatus', 'kind', 'detailStatus', 'lockedFields', 'source', 'revision', 'legacyText']),
  spatial_link: new Set(['aId', 'bId', 'doorState', 'allowsSight', 'allowsSound', 'travelMinutes', 'description']),
  message: new Set(['role', 'type', 'character_id', 'speaker_id', 'display_name', 'content', 'timestamp', 'extra']),
  world_profile: new Set(['title', 'background', 'prompt', 'assistant_prompt', 'time', 'timeNote', 'calendar', 'memoryConfig', 'eventJumpState', 'eventStoryState']),
  player_profile: new Set(['name', 'role', 'background', 'behavior', 'pose']),
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inspectJson(value, depth = 0, budget = { nodes: 0 }) {
  budget.nodes += 1;
  if (budget.nodes > 4000) throw new TypeError('作者资料包含过多 JSON 节点。');
  if (depth > 16) throw new TypeError('作者资料 JSON 嵌套不能超过 16 层。');
  if (Array.isArray(value)) {
    for (const item of value) inspectJson(item, depth + 1, budget);
    return;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new TypeError(`作者资料包含受保护字段 ${key}。`);
      inspectJson(item, depth + 1, budget);
    }
    return;
  }
  if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new TypeError('作者资料必须是 JSON 值。');
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('作者资料不能包含非有限数值。');
}

function text(value, path, max, { required = false } = {}) {
  if (typeof value !== 'string') throw new TypeError(`${path} 必须是文本。`);
  const result = value.trim();
  if ((required && !result) || Array.from(result).length > max) throw new TypeError(`${path} 长度无效（最多 ${max} 个 Unicode 码点）。`);
  return result;
}

function validateTextList(value, path, maxItems = 30, maxLength = 160) {
  if (!Array.isArray(value) || value.length > maxItems) throw new TypeError(`${path} 必须是最多 ${maxItems} 项的数组。`);
  return value.map((item, index) => text(item, `${path}[${index}]`, maxLength, { required: true }));
}

function validateTriggerList(value, path) {
  if (typeof value === 'string') return text(value, path, 2000);
  return validateTextList(value, path);
}

function validatePattern(value) {
  const pattern = text(value, 'worldbook.pattern', 200);
  try { new RegExp(pattern, 'iu'); }
  catch { throw new TypeError('worldbook.pattern 不是有效的 JavaScript 正则表达式。'); }
  return pattern;
}

function validateOptionalRecord(value, path) {
  if (value !== undefined && !isRecord(value)) throw new TypeError(`${path} 必须是 JSON 对象。`);
}

function validateEntityFields(entityType, value, { id, creating = false } = {}) {
  if (!isRecord(value)) throw new TypeError(`${entityType} 必须是 JSON 对象。`);
  inspectJson(value);
  const allowed = ENTITY_FIELDS[entityType];
  if (!allowed) throw new TypeError(`不支持的作者资料类型 ${entityType}。`);
  const fields = new Set([...allowed, 'id', ...(entityType === 'event' ? ['event_id'] : [])]);
  if (Object.keys(value).some((key) => !fields.has(key))) throw new TypeError(`${entityType} 包含不支持的字段。`);
  const output = structuredClone(value);
  if (id != null) {
    const key = entityType === 'event' && Object.hasOwn(output, 'event_id') && !Object.hasOwn(output, 'id') ? 'event_id' : 'id';
    if (Object.hasOwn(output, key) && String(output[key]) !== String(id)) throw new TypeError(`${entityType} ID 必须与 entity_id 一致。`);
    output[key] = String(id);
  }
  if (entityType === 'worldbook') {
    if (creating && !Object.hasOwn(output, 'name')) throw new TypeError('worldbook.name 必须提供。');
    if (creating && !Object.hasOwn(output, 'pattern')) throw new TypeError('worldbook.pattern 必须提供。');
    if (creating && !Object.hasOwn(output, 'content')) throw new TypeError('worldbook.content 必须提供。');
    if ('name' in output) output.name = text(output.name, 'worldbook.name', 100, { required: creating });
    if ('title' in output) output.title = text(output.title, 'worldbook.title', 100, { required: creating });
    if ('pattern' in output) output.pattern = validatePattern(output.pattern);
    if ('content' in output) output.content = text(output.content, 'worldbook.content', 4000, { required: creating });
    if ('enabled' in output && typeof output.enabled !== 'boolean') throw new TypeError('worldbook.enabled 必须是布尔值。');
    for (const key of ['triggers', 'keywords']) if (key in output) output[key] = validateTriggerList(output[key], `worldbook.${key}`);
    for (const key of ['source_range', 'unlock_condition', 'extra']) validateOptionalRecord(output[key], `worldbook.${key}`);
  } else if (entityType === 'skill') {
    for (const key of ['name', 'description', 'instructions']) if (key in output) output[key] = text(output[key], `skill.${key}`, key === 'instructions' ? 12000 : 4000, { required: creating && key === 'name' });
    if (creating && !output.description && !output.instructions) throw new TypeError('skill 必须提供 description 或 instructions。');
    if ('enabled' in output && typeof output.enabled !== 'boolean') throw new TypeError('skill.enabled 必须是布尔值。');
    for (const key of ['triggers', 'keywords']) if (key in output) output[key] = validateTriggerList(output[key], `skill.${key}`);
    for (const key of ['source_range', 'unlock_condition', 'extra']) validateOptionalRecord(output[key], `skill.${key}`);
  } else if (entityType === 'event') {
    if ('title' in output) output.title = text(output.title, 'event.title', 150, { required: creating });
    if ('name' in output) output.name = text(output.name, 'event.name', 150, { required: creating });
    for (const key of ['description', 'summary']) if (key in output) output[key] = text(output[key], `event.${key}`, 4000);
    if ('status' in output && !['pending', 'locked', 'available', 'active', 'occurred', 'deviated', 'completed', 'failed', 'skipped', 'fired'].includes(String(output.status))) throw new TypeError('event.status 不受支持。');
    if ('trigger' in output && typeof output.trigger !== 'string' && !isRecord(output.trigger)) throw new TypeError('event.trigger 必须是文本或对象。');
    for (const key of ['prerequisite_event_ids', 'requires', 'depends_on', 'actionKeywords', 'character_ids']) {
      if (key in output && !Array.isArray(output[key]) && !['requires', 'depends_on'].includes(key)) throw new TypeError(`event.${key} 必须是数组。`);
      if (Array.isArray(output[key])) output[key] = validateTextList(output[key], `event.${key}`, 50, 160);
    }
    if ('afterEventId' in output) output.afterEventId = text(output.afterEventId, 'event.afterEventId', 160);
    if ('catalystMinutes' in output && (!Number.isInteger(output.catalystMinutes) || Math.abs(output.catalystMinutes) > 1440)) throw new TypeError('event.catalystMinutes 必须在 -1440 到 1440 之间。');
    for (const key of ['location', 'source_range', 'unlock_condition', 'extra']) validateOptionalRecord(output[key], `event.${key}`);
  } else if (entityType === 'record' || entityType === 'memory') {
    for (const key of ['title', 'content', 'text', 'summary', 'source', 'kind']) if (key in output) output[key] = text(output[key], `${entityType}.${key}`, key === 'content' || key === 'text' || key === 'summary' ? 4000 : 500, { required: creating && ['content', 'text', 'summary'].includes(key) });
    if (creating && !['content', 'text', 'summary'].some((key) => output[key])) throw new TypeError(`${entityType} 必须提供 content、text 或 summary。`);
    if (entityType === 'memory' && 'importance' in output && (!Number.isFinite(Number(output.importance)) || Number(output.importance) < 0 || Number(output.importance) > 100)) throw new TypeError('memory.importance 必须是 0 到 100 之间的数值。');
    validateOptionalRecord(output.extra, `${entityType}.extra`);
  } else if (entityType === 'schedule') {
    if ('name' in output) output.name = text(output.name, 'schedule.name', 100, { required: creating });
    if ('enabled' in output && typeof output.enabled !== 'boolean') throw new TypeError('schedule.enabled 必须是布尔值。');
    for (const key of ['targetCharacterIds', 'targetRoles']) if (key in output) output[key] = validateTextList(output[key], `schedule.${key}`, key === 'targetCharacterIds' ? 100 : 30, 100);
    if ('days' in output && (!Array.isArray(output.days) || output.days.length > 7 || output.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6))) throw new TypeError('schedule.days 必须是 0 到 6 之间的最多 7 个整数。');
    if ('timeRange' in output) {
      validateOptionalRecord(output.timeRange, 'schedule.timeRange');
      if (output.timeRange && (output.timeRange.start != null && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(String(output.timeRange.start))
        || output.timeRange.end != null && !/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/u.test(String(output.timeRange.end)))) throw new TypeError('schedule.timeRange 必须使用有效的 HH:mm 时间。');
    }
    if ('destination' in output) validateOptionalRecord(output.destination, 'schedule.destination');
    for (const key of ['expectedBehavior', 'activityTag']) if (key in output) output[key] = text(output[key], `schedule.${key}`, key === 'expectedBehavior' ? 100 : 40);
    if ('workdayOnly' in output && typeof output.workdayOnly !== 'boolean') throw new TypeError('schedule.workdayOnly 必须是布尔值。');
    if ('refreshPolicy' in output && !['rule', 'model_if_exception', 'always_model'].includes(output.refreshPolicy)) throw new TypeError('schedule.refreshPolicy 无效。');
    validateOptionalRecord(output.extra, 'schedule.extra');
  } else if (entityType === 'location') {
    if ('name' in output) output.name = text(output.name, 'location.name', 100, { required: creating });
    if ('parentId' in output && output.parentId != null) output.parentId = text(output.parentId, 'location.parentId', 100);
    if ('sceneId' in output) output.sceneId = text(output.sceneId, 'location.sceneId', 100);
    for (const key of ['description', 'openHours', 'dynamicStatus', 'legacyText']) if (key in output) output[key] = text(output[key], `location.${key}`, key === 'description' ? 4000 : 400);
    for (const key of ['aliases', 'residentCharacterIds', 'lockedFields']) if (key in output) output[key] = validateTextList(output[key], `location.${key}`, key === 'residentCharacterIds' ? 100 : 20, 160);
    if ('path' in output && !Array.isArray(output.path) && typeof output.path !== 'string') throw new TypeError('location.path 必须是文本或数组。');
    if ('rawPath' in output && !Array.isArray(output.rawPath) && typeof output.rawPath !== 'string') throw new TypeError('location.rawPath 必须是文本或数组。');
    if ('kind' in output && !['area', 'building', 'room', 'zone', 'unknown'].includes(output.kind)) throw new TypeError('location.kind 无效。');
    if ('detailStatus' in output && !['minimal', 'complete', 'needs_review'].includes(output.detailStatus)) throw new TypeError('location.detailStatus 无效。');
    if ('source' in output && !['manual', 'story', 'import', 'legacy'].includes(output.source)) throw new TypeError('location.source 无效。');
    if ('revision' in output && (!Number.isInteger(output.revision) || output.revision < 1)) throw new TypeError('location.revision 必须是正整数。');
  } else if (entityType === 'spatial_link') {
    for (const key of ['aId', 'bId']) {
      if (creating && !Object.hasOwn(output, key)) throw new TypeError(`spatial_link.${key} 必须提供。`);
      if (key in output) output[key] = text(output[key], `spatial_link.${key}`, 100, { required: creating });
    }
    if ('doorState' in output && !['open', 'closed', 'unknown'].includes(output.doorState)) throw new TypeError('spatial_link.doorState 无效。');
    for (const key of ['allowsSight', 'allowsSound']) if (key in output && typeof output[key] !== 'boolean') throw new TypeError(`spatial_link.${key} 必须是布尔值。`);
    if ('travelMinutes' in output && (!Number.isInteger(output.travelMinutes) || output.travelMinutes < 0 || output.travelMinutes > 100000)) throw new TypeError('spatial_link.travelMinutes 无效。');
    if ('description' in output) output.description = text(output.description, 'spatial_link.description', 1000);
  } else if (entityType === 'message') {
    if ('role' in output && !['user', 'assistant', 'system'].includes(String(output.role))) throw new TypeError('message.role 无效。');
    if ('content' in output) output.content = text(output.content, 'message.content', 20000, { required: creating });
    for (const key of ['type', 'character_id', 'speaker_id', 'display_name', 'timestamp']) if (key in output) output[key] = text(output[key], `message.${key}`, key === 'timestamp' ? 80 : 160);
    if (creating && output.role !== 'assistant') throw new TypeError('新建作者消息必须是 assistant 消息。');
    validateOptionalRecord(output.extra, 'message.extra');
  } else if (entityType === 'world_profile') {
    if ('title' in output) output.title = text(output.title, 'world.title', 120, { required: true });
    for (const [key, limit] of Object.entries({ background: 8000, prompt: 12000, assistant_prompt: 12000, time: 120, timeNote: 2000 })) if (key in output) output[key] = text(output[key], `world.${key}`, limit);
    for (const key of ['calendar', 'memoryConfig', 'eventJumpState', 'eventStoryState']) validateOptionalRecord(output[key], `world.${key}`);
  } else if (entityType === 'player_profile') {
    for (const [key, limit] of Object.entries({ name: 120, role: 1000, background: 4000, behavior: 1200 })) if (key in output) output[key] = text(output[key], `player.${key}`, limit);
    if ('pose' in output) validateOptionalRecord(output.pose, 'player.pose');
    if ('pose' in output) inspectJson(output.pose);
  }
  if (Buffer.byteLength(JSON.stringify(output)) > 512 * 1024) throw new TypeError(`${entityType} 超过 512 KiB。`);
  return output;
}

export function normalizeAuthoringEntity(entityType, value, options = {}) {
  return validateEntityFields(entityType, value, { ...options, creating: options.creating === true });
}

export function normalizeAuthoringPatch(entityType, value) {
  if (!isRecord(value)) throw new TypeError(`${entityType}.patch 必须是 JSON 对象。`);
  const allowed = ENTITY_FIELDS[entityType];
  if (!allowed) throw new TypeError(`不支持的作者资料类型 ${entityType}。`);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new TypeError(`${entityType}.patch 包含不支持的字段。`);
  return validateEntityFields(entityType, value);
}

export const AUTHORING_ENTITY_TYPES = Object.freeze(Object.keys(ENTITY_FIELDS));
