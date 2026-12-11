const COLLECTION_TYPES = Object.freeze({
  worldbook: 'worldbook',
  skills: 'skill',
  events: 'event',
  records: 'record',
  memories: 'memory',
  schedules: 'schedule',
  messages: 'message',
  decisionCards: 'decision_card',
});

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

function same(left, right) {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

function entries(value) {
  if (Array.isArray(value)) return value.map((item, index) => ({ id: String(item?.id || item?.event_id || index), value: item }));
  if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => ({ id: String(item?.id || item?.event_id || key), value: item }));
  if (value == null) return [];
  throw new TypeError('资料集合必须是数组或对象。');
}

function nextId(entityType) {
  return `${entityType}_${crypto.randomUUID()}`;
}

function itemPatch(value, entityType) {
  if (typeof value === 'string' && ['record', 'memory'].includes(entityType)) return { text: value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('每条作者资料必须是对象。');
  return structuredClone(value);
}

function diffCollection(entityType, oldValue, newValue, idFactory) {
  const before = entries(oldValue);
  const after = entries(newValue).map(({ id, value }) => {
    const item = itemPatch(value, entityType);
    const stableId = item.id != null ? String(item.id) : item.event_id != null ? String(item.event_id) : id;
    if (/^\d+$/u.test(stableId) && !before.some((entry) => entry.id === stableId)) item.id = idFactory(entityType);
    return { id: item.id != null ? String(item.id) : item.event_id != null ? String(item.event_id) : stableId, value: item };
  });
  const desiredIds = new Set();
  for (const entry of after) {
    if (!entry.id || desiredIds.has(entry.id)) throw new TypeError(`${entityType} 存在空或重复 ID。`);
    desiredIds.add(entry.id);
  }
  const oldById = new Map(before.map((entry) => [entry.id, entry.value]));
  const commands = [];
  for (const entry of after) {
    if (!oldById.has(entry.id)) {
      commands.push({ id: crypto.randomUUID(), op: 'create', entity_type: entityType, entity_id: entry.id, patch: entry.value });
      continue;
    }
    const current = oldById.get(entry.id);
    if (same(current, entry.value)) continue;
    const patch = {};
    const oldRecord = current && typeof current === 'object' && !Array.isArray(current) ? current : { text: String(current ?? '') };
    for (const [key, value] of Object.entries(entry.value)) if (key !== 'id' && key !== 'event_id' && !same(oldRecord[key], value)) patch[key] = value;
    if (Object.keys(patch).length) {
      if (entityType === 'decision_card' && patch.enabled !== undefined && Object.keys(patch).length === 1) {
        commands.push({ id: crypto.randomUUID(), op: 'enable', entity_type: entityType, entity_id: entry.id, patch });
      } else commands.push({ id: crypto.randomUUID(), op: 'update', entity_type: entityType, entity_id: entry.id, patch });
    }
  }

  const pendingDeletes = new Set(before.filter((entry) => !desiredIds.has(entry.id)).map((entry) => entry.id));
  while (pendingDeletes.size) {
    let candidate = [...pendingDeletes][0];
    if (entityType === 'event') {
      const unreferenced = [...pendingDeletes].find((id) => ![...pendingDeletes].some((other) => other !== id && eventPrerequisites(oldById.get(other)).includes(id)));
      if (unreferenced) candidate = unreferenced;
    }
    pendingDeletes.delete(candidate);
    commands.push({ id: crypto.randomUUID(), op: 'delete', entity_type: entityType, entity_id: candidate });
  }
  return commands;
}

function eventPrerequisites(event) {
  const raw = event?.prerequisite_event_ids ?? event?.requires ?? event?.depends_on ?? (event?.afterEventId ? [event.afterEventId] : []);
  return (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean);
}

export function buildAuthoringCommands(currentWorld, desired, { idFactory = nextId } = {}) {
  if (!currentWorld || typeof currentWorld !== 'object' || Array.isArray(currentWorld) || !desired || typeof desired !== 'object' || Array.isArray(desired)) {
    throw new TypeError('故事世界与目标资料都必须是 JSON 对象。');
  }
  const profileFields = ['background', 'prompt', 'time', 'timeNote', 'calendar', 'eventJumpState', 'eventStoryState', 'memoryConfig'];
  const allowed = new Set([...Object.keys(COLLECTION_TYPES), ...profileFields, 'playerProfile']);
  if (Object.keys(desired).some((key) => !allowed.has(key))) throw new TypeError('存在不支持的作者资料分区。');
  const commands = [];
  const profilePatch = {};
  for (const key of profileFields) {
    if (Object.hasOwn(desired, key) && !same(currentWorld[key] ?? null, desired[key])) profilePatch[key] = structuredClone(desired[key]);
  }
  if (Object.keys(profilePatch).length) commands.push({ id: crypto.randomUUID(), op: 'update', entity_type: 'world_profile', entity_id: 'world', patch: profilePatch });
  if (Object.hasOwn(desired, 'playerProfile') && (!desired.playerProfile || typeof desired.playerProfile !== 'object' || Array.isArray(desired.playerProfile))) {
    throw new TypeError('playerProfile 必须是 JSON 对象。');
  }
  if (Object.hasOwn(desired, 'playerProfile')) {
    const playerPatch = {};
    for (const key of Object.keys(desired.playerProfile)) {
      if (!same(currentWorld.player?.[key] ?? null, desired.playerProfile[key])) playerPatch[key] = structuredClone(desired.playerProfile[key]);
    }
    if (Object.keys(playerPatch).length) commands.push({ id: crypto.randomUUID(), op: 'update', entity_type: 'player_profile', entity_id: 'player', patch: playerPatch });
  }

  for (const [key, entityType] of Object.entries(COLLECTION_TYPES)) {
    if (!Object.hasOwn(desired, key)) continue;
    commands.push(...diffCollection(entityType, currentWorld[key], desired[key], idFactory));
  }
  return commands;
}

export function formatAuthoringPreview(changes, { maxBytes = 64 * 1024, revision } = {}) {
  if (!Array.isArray(changes)) throw new TypeError('作者资料预览必须是变更数组。');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('预览长度必须是正数字节数。');
  const encoder = new TextEncoder();
  const lines = [`本次将修改 ${changes.length} 项作者资料：`];
  if (revision != null) lines.push(`基于故事修订 ${revision}。`);
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    const before = change.before == null ? '（不存在）' : JSON.stringify(change.before, null, 2);
    const after = change.after == null ? '（删除）' : JSON.stringify(change.after, null, 2);
    const block = [
      `${index + 1}. ${change.entity_type} · ${change.entity_id}`,
      `修改前：${before}`,
      `修改后：${after}`,
    ].join('\n');
    const candidate = `${lines.join('\n')}\n\n${block}`;
    if (encoder.encode(candidate).byteLength > maxBytes) {
      return {
        complete: false,
        omitted: changes.length - index,
        text: `${lines.join('\n')}\n\n预览超过 ${maxBytes} 字节，剩余 ${changes.length - index} 项未显示。请减少本批变更后再保存。`,
      };
    }
    lines.push('', block);
  }
  return { complete: true, omitted: 0, text: lines.join('\n') };
}
