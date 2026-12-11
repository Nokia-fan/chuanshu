import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { decisionCardPatch, normalizeDecisionCard } from '../../shared/domain/decision-card-contract.mjs';
import { AUTHORING_ENTITY_TYPES, normalizeAuthoringEntity, normalizeAuthoringPatch } from '../../shared/domain/authoring-contract.mjs';
import { normalizeSpatialLinks, validateSpatialLinks } from '../../shared/domain/world-runtime.mjs';
import { HttpError } from '../http/errors.mjs';
import {
  assertLocationLocksPreserved,
  normalizeStoryLocationRegistry,
  prepareLocationRegistryUpdate,
  validateLocationLockedFields,
} from './location-registry-authoring.mjs';

const GENERIC_COLLECTIONS = Object.freeze({
  worldbook: 'worldbook', skill: 'skills', event: 'events', record: 'records', memory: 'memories', schedule: 'schedules', spatial_link: 'spatialLinks', message: 'messages',
});
const SUPPORTED_TYPES = new Set(['decision_card', ...AUTHORING_ENTITY_TYPES.filter((type) => GENERIC_COLLECTIONS[type] || ['world_profile', 'player_profile', 'location'].includes(type))]);
function genericEntries(world, entityType) {
  const property = GENERIC_COLLECTIONS[entityType];
  const value = world[property];
  if (value == null) return { property, format: 'array', entries: [] };
  if (Array.isArray(value)) return { property, format: 'array', entries: value.map((item, index) => ({ key: String(item?.id || item?.event_id || index), value: item, index })) };
  if (value && typeof value === 'object') return { property, format: 'object', entries: Object.entries(value).map(([key, item]) => ({ key, value: item })) };
  throw new HttpError(409, 'authoring_collection_invalid', `${property} 当前不是可安全编辑的数组或对象集合。`);
}

function encodeGenericEntries(collection, entries) {
  if (collection.format === 'object') return Object.fromEntries(entries.map(({ key, value }) => [key, value]));
  return entries.map(({ value }) => value);
}

function genericEntityId(entityType, entry) {
  return String(entry.value?.id || (entityType === 'event' ? entry.value?.event_id : '') || entry.key);
}

function eventReferences(events) {
  const entries = Array.isArray(events) ? events.map((event, index) => [String(event?.id || event?.event_id || index), event])
    : Object.entries(events || {}).map(([key, event]) => [String(event?.id || event?.event_id || key), event]);
  const ids = new Set(entries.map(([id]) => id));
  const graph = new Map();
  for (const [id, event] of entries) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new HttpError(422, 'authoring_event_invalid', `事件 ${id} 必须是对象。`);
    const raw = event.prerequisite_event_ids ?? event.requires ?? event.depends_on ?? (event.afterEventId ? [event.afterEventId] : []);
    const refs = (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean);
    if (refs.some((ref) => !ids.has(ref))) throw new HttpError(422, 'authoring_event_reference_missing', `事件 ${id} 引用了不存在的前置事件。`, { event_id: id, references: refs.filter((ref) => !ids.has(ref)) });
    if (refs.includes(id)) throw new HttpError(422, 'authoring_event_cycle', `事件 ${id} 不能以前置方式引用自身。`, { event_id: id });
    graph.set(id, refs);
  }
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) throw new HttpError(422, 'authoring_event_cycle', '事件前置关系存在循环。', { event_id: id });
    if (visited.has(id)) return;
    visiting.add(id);
    for (const parent of graph.get(id) || []) visit(parent);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of graph.keys()) visit(id);
}

function validateSpatialLinkCollection(world) {
  const validation = validateSpatialLinks(world.spatialLinks ?? [], world.locationRegistry || []);
  if (!validation.valid) throw new HttpError(422, 'spatial_links_invalid', '空间链接无效，作者命令未提交。', { diagnostics: validation.diagnostics });
}

function applyLocationCommand(world, command, { allowRestore = false } = {}) {
  const { entity_id: entityId, op } = command;
  const current = normalizeStoryLocationRegistry(world.locationRegistry ?? []);
  current.forEach(validateLocationLockedFields);
  const index = current.findIndex((location) => String(location.id) === entityId);
  const before = index < 0 ? null : structuredClone(current[index]);
  let next;

  if (op === 'restore') {
    if (!allowRestore || !command.patch || typeof command.patch !== 'object' || Array.isArray(command.patch)
      || String(command.patch.id || '') !== entityId) {
      throw new HttpError(400, 'authoring_restore_invalid', '仅服务端生成的撤销操作可以恢复完整地点条目。');
    }
    const restored = normalizeAuthoringEntity('location', command.patch, { id: entityId });
    validateLocationLockedFields(restored);
    next = [...current];
    if (index < 0) next.push(restored);
    else next[index] = restored;
  } else if (op === 'create') {
    if (index >= 0) throw new HttpError(409, 'authoring_entity_id_conflict', `地点 ${entityId} 已存在。`, { entity_type: 'location', entity_id: entityId });
    if (current.length >= 2000) throw new HttpError(409, 'authoring_collection_limit', '地点库已达到 2000 条记录的上限。');
    const location = normalizeAuthoringEntity('location', command.patch || {}, { id: entityId, creating: true });
    validateLocationLockedFields(location);
    next = [...current, location];
  } else {
    if (index < 0) throw new HttpError(404, 'authoring_entity_not_found', `地点 ${entityId} 不存在。`, { entity_type: 'location', entity_id: entityId });
    if (!before?.id) throw new HttpError(409, 'authoring_delete_unstable_id', '只有带稳定 ID 的地点才能安全修改、删除并撤销。', { entity_type: 'location', entity_id: entityId });
    next = [...current];
    if (op === 'delete') {
      if (command.patch && Object.keys(command.patch).length) throw new HttpError(400, 'authoring_delete_patch_invalid', '删除地点命令不能包含 patch。');
      next.splice(index, 1);
    } else if (op === 'update') {
      const patch = normalizeAuthoringPatch('location', command.patch || {});
      if (Object.hasOwn(patch, 'lockedFields')) validateLocationLockedFields({ ...before, ...patch, id: entityId });
      next[index] = normalizeAuthoringEntity('location', { ...before, ...structuredClone(patch) }, { id: entityId });
    } else {
      throw new HttpError(400, 'authoring_location_op_invalid', '地点只支持 create、update 或 delete。');
    }
  }

  const registry = prepareLocationRegistryUpdate(world, next, { previousRegistry: current });
  registry.forEach(validateLocationLockedFields);
  if (!(op === 'restore' && allowRestore)) assertLocationLocksPreserved(current, registry, entityId);
  return {
    before,
    after: structuredClone(registry.find((location) => String(location.id) === entityId) || null),
  };
}

function applySpatialLinkCommand(world, command, { allowRestore = false } = {}) {
  if (world.spatialLinks != null && !Array.isArray(world.spatialLinks)) {
    throw new HttpError(409, 'authoring_collection_invalid', 'spatialLinks 当前不是可安全编辑的数组集合。');
  }
  const links = Array.isArray(world.spatialLinks) ? structuredClone(world.spatialLinks) : [];
  const entityId = String(command.entity_id);
  const index = links.findIndex((link, linkIndex) => String(link?.id || linkIndex) === entityId);
  const current = index < 0 ? null : links[index];
  const before = current == null ? null : structuredClone(current);

  if (command.op === 'restore') {
    if (!allowRestore || !command.patch || typeof command.patch !== 'object' || Array.isArray(command.patch)
      || String(command.patch.id || '') !== entityId) {
      throw new HttpError(400, 'authoring_restore_invalid', '仅服务端生成的撤销操作可以恢复完整空间链接。');
    }
    if (index < 0) links.push(structuredClone(command.patch));
    else links[index] = structuredClone(command.patch);
  } else if (command.op === 'create') {
    if (index >= 0) throw new HttpError(409, 'authoring_entity_id_conflict', `spatial_link ${entityId} 已存在。`, { entity_type: 'spatial_link', entity_id: entityId });
    if (links.length >= 1000) throw new HttpError(409, 'authoring_collection_limit', 'spatialLinks 已达到条目上限。');
    links.push(normalizeAuthoringEntity('spatial_link', command.patch || {}, { id: entityId, creating: true }));
  } else {
    if (index < 0) throw new HttpError(404, 'authoring_entity_not_found', `spatial_link ${entityId} 不存在。`, { entity_type: 'spatial_link', entity_id: entityId });
    if (!current?.id) throw new HttpError(409, 'authoring_delete_unstable_id', '只有带稳定 ID 的空间链接才能安全修改、删除并撤销。', { entity_type: 'spatial_link', entity_id: entityId });
    if (command.op === 'delete') {
      if (command.patch && Object.keys(command.patch).length) throw new HttpError(400, 'authoring_delete_patch_invalid', '删除命令不能包含 patch。');
      links.splice(index, 1);
    } else {
      if (command.op === 'enable') throw new HttpError(400, 'authoring_enable_invalid', '空间链接不支持启停命令。');
      const patch = normalizeAuthoringPatch('spatial_link', command.patch || {});
      links[index] = { ...current, ...structuredClone(patch) };
    }
  }

  world.spatialLinks = links;
  validateSpatialLinkCollection(world);

  if (command.op !== 'delete' && command.op !== 'restore') {
    const updatedIndex = world.spatialLinks.findIndex((link) => String(link?.id || '') === entityId);
    if (updatedIndex >= 0) {
      // Strict validation must run first because normalizeSpatialLinks drops duplicate endpoint pairs.
      world.spatialLinks[updatedIndex] = normalizeSpatialLinks([world.spatialLinks[updatedIndex]], world.locationRegistry || [])[0];
    }
  }

  const after = command.op === 'delete' ? null : structuredClone(world.spatialLinks.find((link) => String(link?.id || '') === entityId) || null);
  return { before, after };
}

function validateGenericWorld(world, touchedTypes) {
  for (const entityType of touchedTypes) {
    if (!GENERIC_COLLECTIONS[entityType]) continue;
    const collection = genericEntries(world, entityType);
    const ids = new Set();
    for (const entry of collection.entries) {
      const id = genericEntityId(entityType, entry);
      if (!id || ids.has(id)) throw new HttpError(422, 'authoring_entity_id_conflict', `${entityType} 存在空 ID 或重复 ID。`, { entity_type: entityType, entity_id: id });
      ids.add(id);
    }
    if (entityType === 'worldbook') {
      if (collection.entries.length > 50) throw new HttpError(422, 'authoring_worldbook_limit', '一个故事最多保存 50 条世界书。');
      for (const entry of collection.entries) if (entry.value?.pattern != null) {
        try { new RegExp(String(entry.value.pattern), 'iu'); }
        catch { throw new HttpError(422, 'authoring_worldbook_pattern_invalid', `世界书 ${genericEntityId(entityType, entry)} 的 pattern 正则无效。`, { entity_id: genericEntityId(entityType, entry) }); }
      }
    }
    if (entityType === 'event') eventReferences(world.events);
    if (entityType === 'spatial_link') validateSpatialLinkCollection(world);
    if (entityType === 'schedule') {
      const characterIds = new Set((world.characters || []).map((item) => String(item?.id || '')).filter(Boolean));
      const locationIds = new Set((world.locationRegistry || []).map((item) => String(item?.id || '')).filter(Boolean));
      for (const entry of collection.entries) {
        const schedule = entry.value || {};
        const missingCharacters = (schedule.targetCharacterIds || []).map(String).filter((id) => !characterIds.has(id));
        const locationId = String(schedule.destination?.locationId || schedule.destination?.id || '');
        if (missingCharacters.length || locationId && locationIds.size && !locationIds.has(locationId)) {
          throw new HttpError(422, 'authoring_schedule_reference_missing', `日程 ${genericEntityId(entityType, entry)} 引用了不存在的角色或地点。`, { schedule_id: genericEntityId(entityType, entry), missing_character_ids: missingCharacters, missing_location_id: locationId && locationIds.size && !locationIds.has(locationId) ? locationId : null });
        }
      }
    }
    if (entityType === 'message') {
      const characterIds = new Set((world.characters || []).map((item) => String(item?.id || '')).filter(Boolean));
      const duplicateIds = collection.entries.filter((entry) => entry.value?.id).map((entry) => String(entry.value.id));
      if (new Set(duplicateIds).size !== duplicateIds.length) throw new HttpError(422, 'authoring_message_id_conflict', '存档消息存在重复 ID。');
      for (const entry of collection.entries) {
        const speakerId = String(entry.value?.speaker_id || entry.value?.character_id || '');
        if (speakerId && !characterIds.has(speakerId)) throw new HttpError(422, 'authoring_message_speaker_missing', `消息 ${genericEntityId(entityType, entry)} 引用了不存在的角色。`, { message_id: genericEntityId(entityType, entry), character_id: speakerId });
      }
    }
  }
}

function eventDependents(world, id) {
  const result = [];
  const events = world.events;
  const entries = Array.isArray(events) ? events.map((event, index) => [String(event?.id || event?.event_id || index), event])
    : Object.entries(events || {}).map(([key, event]) => [String(event?.id || event?.event_id || key), event]);
  for (const [eventId, event] of entries) {
    if (eventId === id || !event || typeof event !== 'object') continue;
    const raw = event.prerequisite_event_ids ?? event.requires ?? event.depends_on ?? (event.afterEventId ? [event.afterEventId] : []);
    const ids = (Array.isArray(raw) ? raw : [raw]).map(String);
    if (ids.includes(id)) result.push({ path: `world.events.${eventId}.prerequisite_event_ids`, referrer_id: eventId });
  }
  for (const key of ['eventJumpState', 'eventStoryState']) if (world[key] && Object.hasOwn(world[key], id)) result.push({ path: `world.${key}.${id}`, referrer_id: id });
  const inspect = (value, path) => {
    if (Array.isArray(value)) { value.forEach((item, index) => inspect(item, `${path}[${index}]`)); return; }
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (['event_id', 'eventId'].includes(key) && String(item) === id) result.push({ path: `${path}.${key}`, referrer_id: null });
      else if (['event_ids', 'eventIds'].includes(key) && Array.isArray(item) && item.map(String).includes(id)) result.push({ path: `${path}.${key}`, referrer_id: null });
      else inspect(item, `${path}.${key}`);
    }
  };
  inspect(world.messages || [], 'world.messages');
  return result;
}

function applyGenericCommand(world, command, { allowRestore = false } = {}) {
  const { entity_type: entityType, entity_id: entityId, op } = command;
  if (entityType === 'location') return applyLocationCommand(world, command, { allowRestore });
  if (entityType === 'spatial_link') return applySpatialLinkCommand(world, command, { allowRestore });
  if (entityType === 'world_profile' || entityType === 'player_profile') {
    const expectedId = entityType === 'world_profile' ? 'world' : 'player';
    if (entityId !== expectedId || op !== 'update') throw new HttpError(400, 'authoring_singleton_command_invalid', `${entityType} 只支持对 ${expectedId} 执行 update。`);
    if (entityType === 'player_profile' && world.player?.character_id) throw new HttpError(409, 'authoring_player_binding_requires_story_edit', '已绑定角色的玩家状态必须通过角色状态编辑流程保存。');
    const patch = normalizeAuthoringPatch(entityType, command.patch || {});
    const target = entityType === 'world_profile' ? world : (world.player ||= {});
    const before = Object.fromEntries(Object.keys(patch).map((key) => [key, structuredClone(target[key] ?? null)]));
    Object.assign(target, structuredClone(patch));
    if (Object.hasOwn(patch, 'location')) {
      if (entityType === 'world_profile') {
        world.player ||= {};
        world.player.location = structuredClone(patch.location);
        const bound = (world.characters || []).find((character) => String(character.id) === String(world.player.character_id || ''));
        if (bound) { bound.location = structuredClone(patch.location); bound.temporary ||= {}; bound.temporary.location = structuredClone(patch.location); }
      } else {
        world.location = structuredClone(patch.location);
        world.player.location = structuredClone(patch.location);
        const bound = (world.characters || []).find((character) => String(character.id) === String(world.player.character_id || ''));
        if (bound) { bound.location = structuredClone(patch.location); bound.temporary ||= {}; bound.temporary.location = structuredClone(patch.location); }
      }
    }
    return { before, after: Object.fromEntries(Object.keys(patch).map((key) => [key, structuredClone(target[key] ?? null)])) };
  }

  const collection = genericEntries(world, entityType);
  const index = collection.entries.findIndex((entry) => genericEntityId(entityType, entry) === entityId);
  const current = index < 0 ? null : collection.entries[index].value;
  const before = current == null ? null : structuredClone(current);
  if (op === 'restore') {
    if (!allowRestore || !command.patch || typeof command.patch !== 'object' || Array.isArray(command.patch)
      || genericEntityId(entityType, { key: entityId, value: command.patch }) !== entityId) {
      throw new HttpError(400, 'authoring_restore_invalid', '仅服务端生成的撤销操作可以恢复完整作者条目。');
    }
    const after = structuredClone(command.patch);
    if (index < 0) collection.entries.push({ key: entityId, value: after });
    else collection.entries[index] = { ...collection.entries[index], value: after };
    world[collection.property] = encodeGenericEntries(collection, collection.entries);
    return { before, after: structuredClone(after) };
  }
  if (op === 'create') {
    if (index >= 0) throw new HttpError(409, 'authoring_entity_id_conflict', `${entityType} ${entityId} 已存在。`, { entity_type: entityType, entity_id: entityId });
    if (collection.entries.length >= (entityType === 'event' ? 500 : 1000)) throw new HttpError(409, 'authoring_collection_limit', `${collection.property} 已达到条目上限。`);
    const value = normalizeAuthoringEntity(entityType, command.patch || {}, { id: entityId, creating: true });
    if (entityType === 'message') {
      value.id = entityId;
      value.type ||= 'author_message';
      value.timestamp ||= new Date().toISOString();
      if (value.character_id && !value.speaker_id) value.speaker_id = value.character_id;
    }
    collection.entries.push({ key: entityId, value });
    world[collection.property] = encodeGenericEntries(collection, collection.entries);
    return { before: null, after: structuredClone(value) };
  }
  if (index < 0) throw new HttpError(404, 'authoring_entity_not_found', `${entityType} ${entityId} 不存在。`, { entity_type: entityType, entity_id: entityId });
  if (op === 'delete') {
    if (command.patch && Object.keys(command.patch).length) throw new HttpError(400, 'authoring_delete_patch_invalid', '删除命令不能包含 patch。');
    if (collection.format === 'array' && !current?.id && !(entityType === 'event' && current?.event_id)) {
      throw new HttpError(409, 'authoring_delete_unstable_id', '只有带稳定 ID 的作者条目才能安全删除并撤销。', { entity_type: entityType, entity_id: entityId });
    }
    if (entityType === 'event') {
      const references = eventDependents(world, entityId);
      if (references.length) throw new HttpError(409, 'authoring_entity_referenced', `事件 ${entityId} 仍被其他存档资料引用。`, { entity_type: entityType, entity_id: entityId, references });
    }
    if (entityType === 'message' && (current?.turn_id != null || !['author_message', 'opening', 'opening_message'].includes(String(current?.type || '')))) {
      throw new HttpError(409, 'authoring_message_delete_protected', '只有未绑定回合的作者开场消息可以删除；已发生消息只允许修正文案。', { message_id: entityId, turn_id: current?.turn_id ?? null, type: current?.type ?? null });
    }
    collection.entries.splice(index, 1);
    world[collection.property] = encodeGenericEntries(collection, collection.entries);
    return { before, after: null };
  }

  let patch;
  if (op === 'enable') {
    if (!['worldbook', 'skill'].includes(entityType) || !command.patch || Object.keys(command.patch).length !== 1 || typeof command.patch.enabled !== 'boolean') {
      throw new HttpError(400, 'authoring_enable_invalid', '启停命令只支持 worldbook 或 skill，并必须包含布尔值 enabled。');
    }
    patch = { enabled: command.patch.enabled };
  } else {
    patch = normalizeAuthoringPatch(entityType, command.patch || {});
    if (entityType === 'message' && (Object.keys(patch).some((key) => key !== 'content') || !Object.hasOwn(patch, 'content'))) {
      throw new HttpError(400, 'authoring_message_edit_invalid', '消息更正只接受 content；发言者、角色 ID 和 turn_id 保持不变。');
    }
  }
  const value = current && typeof current === 'object' && !Array.isArray(current)
    ? { ...structuredClone(current), ...structuredClone(patch) }
    : { id: entityId, text: String(current ?? ''), ...structuredClone(patch) };
  if (entityType === 'event' && !Object.hasOwn(value, 'id') && !Object.hasOwn(value, 'event_id')) value.id = entityId;
  collection.entries[index] = { ...collection.entries[index], value };
  world[collection.property] = encodeGenericEntries(collection, collection.entries);
  return { before, after: structuredClone(value) };
}

function invalid(error) {
  return new HttpError(422, 'decision_card_invalid', error.message || '决策卡格式无效。');
}

function collectionIn(story) {
  const value = story.state.world?.decisionCards;
  if (value == null) return { value: [], entries: [], format: 'array' };
  if (Array.isArray(value)) return { value, entries: value.map((card, index) => ({ key: String(card?.id || index), card })), format: 'array' };
  if (value && typeof value === 'object') return { value, entries: Object.entries(value).map(([key, card]) => ({ key, card })), format: 'object' };
  throw new HttpError(409, 'decision_card_legacy_collection', '当前存档的旧版规则卡集合格式无法安全编辑。');
}

function encodeCollection(collection, entries) {
  if (collection.format === 'object') return Object.fromEntries(entries.map(({ key, card }) => [key, card]));
  return entries.map(({ card }) => card);
}

function exposedCards(collection) {
  return collection.entries.map(({ key, card }) => {
    if (!card || typeof card !== 'object' || Array.isArray(card)) return structuredClone(card);
    return { ...structuredClone(card), id: String(card.id || key) };
  });
}

function entryMatches({ key, card }, id) {
  return String(key) === String(id) || String(card?.id || '') === String(id);
}

function isCanonicalCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  return ['name', 'instructions', 'state'].every((key) => Object.hasOwn(card, key))
    && Object.keys(card).every((key) => ['id', 'name', 'instructions', 'state', 'enabled', 'extra'].includes(key));
}

function authoringUndoDescriptor(commands, changes, expectedRevision, disabled = false) {
  const receipt = { version: 1, undoable: false, changes: structuredClone(changes) };
  if (Buffer.byteLength(canonicalJson(receipt)) > 2 * 1024 * 1024) {
    return { version: 1, undoable: false, reason: 'receipt_too_large', changes: [] };
  }
  if (disabled) return { ...receipt, reason: 'undo_operation' };
  if (commands.length !== 1) return { ...receipt, reason: 'multi_command_batch' };
  const command = commands[0];
  if (['event', 'world_profile', 'player_profile'].includes(command.entity_type)) return { ...receipt, reason: 'high_impact_entity' };
  const change = changes[0];
  if (!change || command.op === 'delete' && (change.before == null || change.after !== null)
    || command.op !== 'delete' && (change.after == null || command.op === 'update' && change.before == null)) return { ...receipt, reason: 'change_not_reversible' };
  if (command.entity_type === 'decision_card' && command.op !== 'create' && !isCanonicalCard(change.before)) return { ...receipt, reason: 'legacy_card_requires_review' };
  const inverse = command.op === 'create'
    ? { id: `undo-${command.id}`, op: 'delete', entity_type: command.entity_type, entity_id: command.entity_id }
    : { id: `undo-${command.id}`, op: 'restore', entity_type: command.entity_type, entity_id: command.entity_id, patch: structuredClone(change.before) };
  const descriptor = {
    ...receipt,
    undoable: true,
    expected_revision: expectedRevision,
    commands: [inverse],
  };
  if (Buffer.byteLength(canonicalJson(descriptor)) > 2 * 1024 * 1024) return { version: 1, undoable: false, reason: 'undo_receipt_too_large' };
  return descriptor;
}

export class ArchiveCommandService {
  constructor({ stories }) { this.stories = stories; }

  #undoRequestId(storyId, requestId) {
    return `undo:${createHash('sha256').update(`${storyId}\\0${requestId}`).digest('hex').slice(0, 48)}`;
  }

  async getCommandReceipt(ownerId, storyId, requestId) {
    const id = String(requestId || '').trim();
    if (!id || id.length > 200) throw new HttpError(400, 'authoring_request_id_invalid', '作者命令 request_id 必须为 1 到 200 个字符。');
    const row = await this.stories.db.get(
      'SELECT request_hash,command_ids_json,revision_id,undo_data_json,created_at FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',
      [ownerId, storyId, id],
    );
    if (!row) throw new HttpError(404, 'authoring_receipt_not_found', '找不到该作者命令回执。');
    let data = {};
    try { data = JSON.parse(row.undo_data_json || '{}'); } catch {}
    const undoRequestId = this.#undoRequestId(storyId, id);
    const undone = Boolean(await this.stories.db.get(
      'SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',
      [ownerId, storyId, undoRequestId],
    ));
    return {
      story_id: storyId,
      request_id: id,
      request_hash: row.request_hash,
      command_ids: JSON.parse(row.command_ids_json),
      revision_id: row.revision_id,
      created_at: row.created_at,
      status: undone ? 'undone' : 'applied',
      undoable: data.undoable === true && !undone,
      ...(data.reason ? { undo_reason: data.reason } : {}),
      changes: Array.isArray(data.changes) ? data.changes : [],
    };
  }

  async listCommandReceipts(ownerId, storyId, limit = 20) {
    await this.stories.get(ownerId, storyId);
    const size = Math.max(1, Math.min(50, Number(limit) || 20));
    const rows = await this.stories.db.all(
      'SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? ORDER BY created_at DESC,request_id DESC LIMIT ?',
      [ownerId, storyId, size],
    );
    const receipts = [];
    for (const row of rows) receipts.push(await this.getCommandReceipt(ownerId, storyId, row.request_id));
    return { story_id: storyId, receipts };
  }

  async applyCommands(ownerId, storyId, payload = {}, internal = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !['request_id', 'base_revision', 'commands', 'dry_run'].includes(key))) {
      throw new HttpError(400, 'authoring_request_invalid', '作者命令请求包含无效字段。');
    }
    if (payload.dry_run != null && typeof payload.dry_run !== 'boolean') throw new HttpError(400, 'authoring_dry_run_invalid', 'dry_run 必须是布尔值。');
    const requestId = String(payload.request_id || '').trim();
    if (!requestId || requestId.length > 200) throw new HttpError(400, 'authoring_request_id_invalid', '作者命令 request_id 必须为 1 到 200 个字符。');
    if (!Number.isInteger(payload.base_revision) || payload.base_revision < 0) throw new HttpError(400, 'authoring_base_revision_invalid', '作者命令必须提供非负整数 base_revision。');
    if (!Array.isArray(payload.commands) || payload.commands.length < 1 || payload.commands.length > 100) throw new HttpError(400, 'authoring_commands_invalid', '作者命令必须包含 1 到 100 条命令。');
    if (Buffer.byteLength(JSON.stringify(payload)) > 2 * 1024 * 1024) throw new HttpError(413, 'authoring_commands_too_large', '作者命令不能超过 2 MiB。');
    const commandIds = new Set();
    for (const command of payload.commands) {
      if (!command || typeof command !== 'object' || Array.isArray(command)
        || Object.keys(command).some((key) => !['id', 'op', 'entity_type', 'entity_id', 'patch'].includes(key))) {
        throw new HttpError(400, 'authoring_command_invalid', '作者命令包含无效字段。');
      }
      const id = String(command.id || '').trim();
      if (!id || id.length > 100 || commandIds.has(id)) throw new HttpError(400, 'authoring_command_id_invalid', '每条命令都必须有唯一且不超过 100 个字符的 id。');
      commandIds.add(id);
      if (!['create', 'update', 'delete', 'enable'].includes(command.op) && !(internal.allowUndoRestore === true && command.op === 'restore')) throw new HttpError(400, 'authoring_command_op_invalid', '作者命令 op 只支持 create、update、delete 或 enable。');
      if (!SUPPORTED_TYPES.has(command.entity_type)) throw new HttpError(422, 'authoring_entity_unsupported', `当前作者命令暂不支持 ${String(command.entity_type || '未知')} 类型。`);
      const entityId = String(command.entity_id || '').trim();
      if (!entityId || Array.from(entityId).length > 100) throw new HttpError(400, 'authoring_entity_id_invalid', '作者命令必须指定 1 到 100 个字符的 entity_id。');
      if (command.patch != null && (typeof command.patch !== 'object' || Array.isArray(command.patch))) throw new HttpError(400, 'authoring_patch_invalid', '作者命令 patch 必须是对象。');
    }
    const normalizedPayload = { base_revision: payload.base_revision, commands: payload.commands };
    const requestHash = createHash('sha256').update(canonicalJson(normalizedPayload)).digest('hex');
    const requestReceipt = async () => this.stories.db.get(
      'SELECT request_hash,command_ids_json,revision_id,undo_data_json FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',
      [ownerId, storyId, requestId],
    );
    const returnReceipt = async (row) => {
      if (row.request_hash !== requestHash) throw new HttpError(409, 'authoring_request_id_conflict', '该 request_id 已用于不同的作者命令。');
      const story = await this.stories.getAtRevision(ownerId, storyId, row.revision_id);
      let undoData = {};
      try { undoData = JSON.parse(row.undo_data_json || '{}'); } catch {}
      return { story, receipt: { command_ids: JSON.parse(row.command_ids_json), revision_id: row.revision_id, already_applied: true, undoable: undoData.undoable === true, ...(undoData.reason ? { undo_reason: undoData.reason } : {}), changes: Array.isArray(undoData.changes) ? undoData.changes : [] } };
    };
    const prior = await requestReceipt();
    if (prior) return returnReceipt(prior);

    const story = await this.stories.get(ownerId, storyId);
    if (payload.base_revision !== story.revision) throw new HttpError(409, 'story_revision_conflict', '存档已更新，请刷新后重试作者命令。');
    const nextState = structuredClone(story.state);
    const changes = [];
    const touchedTypes = new Set();
    try {
      for (const command of payload.commands) {
        if (command.entity_type !== 'decision_card') {
          const applied = applyGenericCommand(nextState.world, command, { allowRestore: internal.allowUndoRestore === true });
          if (GENERIC_COLLECTIONS[command.entity_type]) touchedTypes.add(command.entity_type);
          changes.push({ command_id: command.id, entity_type: command.entity_type, entity_id: String(command.entity_id), before: applied.before, after: applied.after });
          continue;
        }
        const collection = collectionIn({ state: nextState });
        const entityId = String(command.entity_id);
        const index = collection.entries.findIndex((entry) => entryMatches(entry, entityId));
        const before = index < 0 ? null : structuredClone(collection.entries[index].card);
        if (command.op === 'restore') {
          const restored = command.patch;
          if (internal.allowUndoRestore !== true || !isCanonicalCard(restored) || String(restored.id || '') !== entityId) {
            throw new HttpError(400, 'authoring_restore_invalid', '仅服务端生成的撤销操作可以恢复完整规则卡。');
          }
          if (index < 0) collection.entries.push({ key: entityId, card: structuredClone(restored) });
          else collection.entries[index] = { ...collection.entries[index], card: structuredClone(restored) };
        } else if (command.op === 'create') {
          if (index >= 0) throw new HttpError(409, 'decision_card_id_conflict', `规则卡 ${entityId} 已存在。`);
          if (collection.entries.length >= 50) throw new HttpError(409, 'decision_card_limit_reached', '一个故事最多保存 50 张规则卡。');
          const patch = command.patch || {};
          if (Object.hasOwn(patch, 'id') && String(patch.id) !== entityId) throw new HttpError(422, 'decision_card_id_mismatch', '规则卡 id 必须与 entity_id 一致。');
          let card;
          try { card = normalizeDecisionCard({ ...patch, id: entityId }); }
          catch (error) { throw invalid(error); }
          collection.entries.push({ key: entityId, card });
        } else if (index < 0) {
          throw new HttpError(404, 'decision_card_not_found', `规则卡 ${entityId} 不存在。`);
        } else if (command.op === 'delete') {
          if (command.patch && Object.keys(command.patch).length) throw new HttpError(400, 'authoring_delete_patch_invalid', '删除命令不能包含 patch。');
          collection.entries.splice(index, 1);
        } else {
          const patch = command.patch || {};
          if (command.op === 'enable' && (Object.keys(patch).some((key) => key !== 'enabled') || typeof patch.enabled !== 'boolean')) {
            throw new HttpError(400, 'decision_card_enable_invalid', '启停命令只接受布尔值 enabled。');
          }
          let card;
          try {
            if (!isCanonicalCard(before)) {
              if (Object.keys(patch).some((key) => key !== 'enabled') || typeof patch.enabled !== 'boolean') throw new TypeError('旧版规则卡只允许安全启停；如需编辑正文，请先人工升级为 canonical 规则卡。');
              card = { ...structuredClone(before), enabled: patch.enabled };
            } else card = decisionCardPatch(before, patch);
          } catch (error) { throw invalid(error); }
          collection.entries[index] = { ...collection.entries[index], card };
        }
        nextState.world.decisionCards = encodeCollection(collection, collection.entries);
        const afterCollection = collectionIn({ state: nextState });
        const after = afterCollection.entries.find((entry) => entryMatches(entry, entityId))?.card ?? null;
        changes.push({ command_id: command.id, entity_type: command.entity_type, entity_id: entityId, before, after: structuredClone(after) });
      }
      validateGenericWorld(nextState.world, touchedTypes);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(422, 'authoring_entity_invalid', error.message || '作者资料格式无效。');
    }

    if (payload.dry_run === true) {
      return {
        dry_run: true,
        frozen: { story_id: story.id, revision: story.revision, revision_id: story.current_revision_id },
        changes,
        references: changes.flatMap((change) => change.references || []),
        command_ids: [...commandIds],
      };
    }

    if (internal.assistantActionId) {
      if (nextState.world.messages == null) nextState.world.messages = [];
      if (!Array.isArray(nextState.world.messages)) throw new HttpError(409, 'authoring_message_collection_invalid', '故事消息集合不是数组，不能记录助手操作回执。');
      const assistantActionId = String(internal.assistantActionId);
      if (assistantActionId.length > 200) throw new HttpError(400, 'assistant_action_id_invalid', '助手操作编号过长。');
      if (!nextState.world.messages.some((message) => message?.assistant_action_id === assistantActionId)) {
        nextState.world.messages.push({
          id: randomUUID(), role: 'assistant', type: 'edit',
          content: `已应用助手作者建议：${String(internal.actionSummary || '作者资料变更').slice(0, 300)}`,
          assistant_action_id: assistantActionId, timestamp: new Date().toISOString(),
        });
      }
    }

    nextState.generation_epoch = Number(nextState.generation_epoch || 0) + 1;
    const revisionId = randomUUID();
    const undoData = authoringUndoDescriptor(payload.commands, changes, story.revision + 1, internal.disableUndo === true);
    if (internal.assistantActionId && undoData.undoable !== true) {
      throw new HttpError(409, 'authoring_preview_only', '该建议无法安全撤销，因此只保留预览；请拆成一项明确且可撤销的普通修改。', { reason: undoData.reason || 'undo_unavailable' });
    }
    try {
      const updated = await this.stories.commitPreparedRevision(ownerId, story, nextState, {
        kind: 'authoring_commands', revisionId,
        finalStatements: [{
          sql: 'INSERT INTO authoring_command_receipts(owner_id,story_id,request_id,request_hash,command_ids_json,revision_id,undo_data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
          params: [ownerId, storyId, requestId, requestHash, JSON.stringify([...commandIds]), revisionId, canonicalJson(undoData), new Date().toISOString()],
          expectChanges: 1,
        }],
      });
      return { story: updated, receipt: { command_ids: [...commandIds], revision_id: revisionId, already_applied: false, undoable: undoData.undoable, ...(undoData.reason ? { undo_reason: undoData.reason } : {}), changes: Array.isArray(undoData.changes) ? undoData.changes : [] } };
    } catch (error) {
      const racedReceipt = await requestReceipt();
      if (racedReceipt) return returnReceipt(racedReceipt);
      throw error;
    }
  }

  async undoCommands(ownerId, storyId, originalRequestId) {
    const requestId = String(originalRequestId || '').trim();
    if (!requestId || requestId.length > 200) throw new HttpError(400, 'authoring_undo_request_invalid', '撤销目标请求编号无效。');
    const original = await this.stories.db.get(
      'SELECT revision_id,undo_data_json FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',
      [ownerId, storyId, requestId],
    );
    if (!original) throw new HttpError(404, 'authoring_receipt_not_found', '找不到可撤销的作者命令回执。');
    let undoData;
    try { undoData = JSON.parse(original.undo_data_json || '{}'); } catch { undoData = {}; }
    if (undoData.undoable !== true || !Number.isSafeInteger(undoData.expected_revision)) {
      throw new HttpError(409, 'authoring_undo_unavailable', '这项作者命令不支持撤销；批量、高影响或不可恢复的修改需先检查当前状态。', { reason: undoData.reason || 'undo_data_missing' });
    }
    const undoRequestId = this.#undoRequestId(storyId, requestId);
    if (undoData.mode === 'story_snapshot') {
      const existingUndo = await this.stories.db.get(
        'SELECT revision_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',
        [ownerId, storyId, undoRequestId],
      );
      if (existingUndo) {
        const receipt = await this.getCommandReceipt(ownerId, storyId, requestId);
        return { story: await this.stories.get(ownerId, storyId), receipt, undo: { original_request_id: requestId, request_id: undoRequestId, already_applied: true } };
      }
      const story = await this.stories.get(ownerId, storyId);
      if (story.revision !== undoData.expected_revision
        || story.current_revision_id !== original.revision_id
        || story.current_branch_id !== undoData.branch_id
        || Number(story.state?.generation_epoch || 0) !== undoData.generation_epoch) {
        throw new HttpError(409, 'authoring_undo_stale', '故事在助手修改后又发生了变化；为保护后续编辑，不能直接撤销。', {
          expected_revision: undoData.expected_revision, current_revision: story.revision,
        });
      }
      if (!undoData.parent_revision_id || !String(undoData.message_id || '') || !Number.isSafeInteger(undoData.action_index)) {
        throw new HttpError(409, 'authoring_undo_unavailable', '助手修改回执缺少安全恢复所需的原修订信息。', { reason: 'undo_data_missing' });
      }
      const parent = await this.stories.getAtRevision(ownerId, storyId, undoData.parent_revision_id);
      if (parent.current_branch_id !== story.current_branch_id || parent.revision + 1 !== story.revision) {
        throw new HttpError(409, 'authoring_undo_stale', '助手修改的原修订链不连续，不能安全撤销。');
      }
      const restored = structuredClone(parent.state);
      restored.generation_epoch = Number(story.state?.generation_epoch || 0) + 1;
      const message = (restored.world?.messages || []).find((item) => item.id === undoData.message_id && item.type === 'assistant_response');
      const finalStatements = [{
        sql: 'INSERT INTO authoring_command_receipts(owner_id,story_id,request_id,request_hash,command_ids_json,revision_id,undo_data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
        params: [ownerId, storyId, undoRequestId, createHash('sha256').update(canonicalJson({ action: 'assistant_action_undo', story_id: storyId, request_id: requestId })).digest('hex'), JSON.stringify([undoRequestId]), null, canonicalJson({ version: 1, undoable: false, reason: 'undo_operation', changes: [] }), new Date().toISOString()],
        expectChanges: 1,
      }];
      if (message) {
        const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
        const undone = new Set(Array.isArray(metadata.undone_actions) ? metadata.undone_actions : []);
        undone.add(undoData.action_index);
        const applied = new Set(Array.isArray(metadata.applied_actions) ? metadata.applied_actions : []);
        applied.delete(undoData.action_index);
        const actionsAppliedAt = { ...(metadata.actions_applied_at || {}) };
        delete actionsAppliedAt[undoData.action_index];
        message.metadata = { ...metadata, actions_stale: true, undone_actions: [...undone].sort((a, b) => a - b), applied_actions: [...applied].sort((a, b) => a - b), actions_applied_at: actionsAppliedAt };
      } else {
        const chatMessage = await this.stories.db.get('SELECT metadata_json FROM chat_messages WHERE id=? AND owner_id=?', [undoData.message_id, ownerId]);
        if (!chatMessage) throw new HttpError(409, 'authoring_undo_message_missing', '助手建议消息已不存在，不能安全标记撤销状态。');
        let metadata;
        try { metadata = JSON.parse(chatMessage.metadata_json || '{}'); } catch { metadata = {}; }
        if (metadata.mode !== 'archive_assistant' || metadata.story_id !== storyId || !Array.isArray(metadata.actions) || !metadata.actions[undoData.action_index]) {
          throw new HttpError(409, 'authoring_undo_message_mismatch', '助手建议消息与原修改回执不匹配，不能安全撤销。');
        }
        const undone = new Set(Array.isArray(metadata.undone_actions) ? metadata.undone_actions : []);
        undone.add(undoData.action_index);
        const applied = new Set(Array.isArray(metadata.applied_actions) ? metadata.applied_actions : []);
        applied.delete(undoData.action_index);
        const actionsAppliedAt = { ...(metadata.actions_applied_at || {}) };
        delete actionsAppliedAt[undoData.action_index];
        const nextMetadata = { ...metadata, actions_stale: true, undone_actions: [...undone].sort((a, b) => a - b), applied_actions: [...applied].sort((a, b) => a - b), actions_applied_at: actionsAppliedAt };
        finalStatements.push({
          sql: 'UPDATE chat_messages SET metadata_json=? WHERE id=? AND owner_id=? AND metadata_json=?',
          params: [canonicalJson(nextMetadata), undoData.message_id, ownerId, chatMessage.metadata_json],
          expectChanges: 1,
        });
      }
      const undoRevisionId = randomUUID();
      finalStatements[0].params[5] = undoRevisionId;
      const updated = await this.stories.commitPreparedRevision(ownerId, story, restored, {
        kind: 'assistant_action_undo', revisionId: undoRevisionId, finalStatements,
      });
      const receipt = await this.getCommandReceipt(ownerId, storyId, requestId);
      return { story: updated, receipt, undo: { original_request_id: requestId, request_id: undoRequestId, already_applied: false } };
    }
    if (!Array.isArray(undoData.commands)) {
      throw new HttpError(409, 'authoring_undo_unavailable', '这项作者命令不支持撤销；批量、高影响或不可恢复的修改需先检查当前状态。', { reason: undoData.reason || 'undo_data_missing' });
    }
    const result = await this.applyCommands(ownerId, storyId, {
      request_id: undoRequestId,
      base_revision: undoData.expected_revision,
      commands: undoData.commands,
    }, { allowUndoRestore: true, disableUndo: true });
    return {
      ...result,
      story: await this.stories.get(ownerId, storyId),
      undo: { original_request_id: requestId, request_id: undoRequestId, already_applied: result.receipt.already_applied },
    };
  }

  async listDecisionCards(ownerId, storyId) {
    const story = await this.stories.get(ownerId, storyId);
    return { story_id: story.id, revision: story.revision, decision_cards: exposedCards(collectionIn(story)) };
  }

  async createDecisionCard(ownerId, storyId, payload = {}) {
    const story = await this.stories.get(ownerId, storyId);
    const actionId = String(payload.action_id || '').trim();
    if (actionId.length > 200) throw new HttpError(400, 'decision_card_request_id_invalid', '规则卡请求编号不能超过 200 个字符。');
    const priorReceipt = actionId ? (story.state.world?.messages || []).find((message) => message.assistant_action_id === actionId) : null;
    if (priorReceipt) {
      const prior = collectionIn(story).entries.find((entry) => entryMatches(entry, payload.card?.id || ''));
      if (!prior) throw new HttpError(409, 'decision_card_idempotent_result_missing', '该规则卡请求已完成，但实例后来已被删除。');
      return { ...story, decision_card: structuredClone(prior.card), idempotent: true };
    }
    let card;
    try { card = normalizeDecisionCard(payload.card || payload, { idFactory: () => randomUUID() }); }
    catch (error) { throw invalid(error); }
    const collection = collectionIn(story);
    const same = collection.entries.find((entry) => entryMatches(entry, card.id));
    if (same) {
      let priorCanonical = null;
      try { priorCanonical = normalizeDecisionCard({ ...same.card, id: String(same.card?.id || same.key) }); } catch {}
      if (priorCanonical && canonicalJson(priorCanonical) === canonicalJson(card)) return { ...story, decision_card: structuredClone(priorCanonical), idempotent: true };
      throw new HttpError(409, 'decision_card_id_conflict', '该规则卡 ID 已用于其他内容。');
    }
    if (collection.entries.length >= 50) throw new HttpError(409, 'decision_card_limit_reached', '一个故事最多保存 50 张规则卡。');
    if (Number(payload.base_revision) !== story.revision) throw new HttpError(409, 'story_revision_conflict', '存档已更新，请刷新后再创建规则卡。');
    const entries = [...collection.entries, { key: card.id, card }];
    const updated = await this.stories.edit(ownerId, storyId, {
      base_revision: story.revision, target: 'world', patch: { decisionCards: encodeCollection(collection, entries) },
    }, actionId ? { actionId, actionSummary: '创建规则卡', actionMetadata: { decision_card_id: card.id } } : {});
    return { ...updated, decision_card: card, idempotent: false };
  }

  async updateDecisionCard(ownerId, storyId, cardId, payload = {}) {
    const story = await this.stories.get(ownerId, storyId);
    if (Number(payload.base_revision) !== story.revision) throw new HttpError(409, 'story_revision_conflict', '存档已更新，请刷新后再编辑规则卡。');
    const collection = collectionIn(story);
    const index = collection.entries.findIndex((entry) => entryMatches(entry, cardId));
    if (index < 0) throw new HttpError(404, 'decision_card_not_found', '规则卡不存在。');
    const existing = collection.entries[index].card;
    let updatedCard;
    try {
      if (!isCanonicalCard(existing)) {
        const patch = payload.patch || {};
        if (Object.keys(patch).some((key) => key !== 'enabled') || typeof patch.enabled !== 'boolean') throw new TypeError('旧版规则卡只允许安全启停；如需编辑正文，请先人工升级为 canonical 规则卡。');
        updatedCard = { ...structuredClone(existing), enabled: patch.enabled };
      } else updatedCard = decisionCardPatch(existing, payload.patch || {});
    }
    catch (error) { throw invalid(error); }
    const entries = collection.entries.map((entry, itemIndex) => itemIndex === index ? { ...entry, card: updatedCard } : entry);
    const updated = await this.stories.edit(ownerId, storyId, {
      base_revision: story.revision, target: 'world', patch: { decisionCards: encodeCollection(collection, entries) },
    });
    return { ...updated, decision_card: updatedCard };
  }

  async deleteDecisionCard(ownerId, storyId, cardId, payload = {}) {
    const story = await this.stories.get(ownerId, storyId);
    if (Number(payload.base_revision) !== story.revision) throw new HttpError(409, 'story_revision_conflict', '存档已更新，请刷新后再删除规则卡。');
    const collection = collectionIn(story);
    const existing = collection.entries.find((entry) => entryMatches(entry, cardId));
    if (!existing) throw new HttpError(404, 'decision_card_not_found', '规则卡不存在。');
    const entries = collection.entries.filter((entry) => !entryMatches(entry, cardId));
    const updated = await this.stories.edit(ownerId, storyId, {
      base_revision: story.revision, target: 'world',
      patch: { decisionCards: encodeCollection(collection, entries) },
    });
    return { ...updated, deleted_id: String(cardId) };
  }
}
