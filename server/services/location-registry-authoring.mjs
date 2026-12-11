import { canonicalStoryLocation } from '../../shared/domain/story-location-state.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { normalizeLocation, normalizeLocationRegistry, sameScene, validateLocationRegistry, validateSpatialLinks } from '../../shared/domain/world-runtime.mjs';
import { HttpError } from '../http/errors.mjs';

const clone = (value) => structuredClone(value);
const LOCATION_LOCKABLE_FIELDS = new Set([
  'parentId', 'name', 'aliases', 'rawPath', 'path', 'sceneId', 'description', 'openHours',
  'residentCharacterIds', 'dynamicStatus', 'kind', 'detailStatus', 'source', 'revision', 'legacyText',
]);

export function validateLocationLockedFields(location) {
  const fields = Array.isArray(location?.lockedFields) ? location.lockedFields : [];
  const seen = new Set();
  const duplicates = [];
  for (const field of fields) {
    if (seen.has(field)) duplicates.push(field);
    seen.add(field);
  }
  const invalid = fields.filter((field) => !LOCATION_LOCKABLE_FIELDS.has(field));
  if (invalid.length || duplicates.length) {
    throw new HttpError(422, 'location_locked_fields_invalid', '地点 lockedFields 只接受白名单中的单层字段路径，且不能重复。', {
      entity_type: 'location',
      entity_id: String(location?.id || ''),
      invalid_fields: [...new Set(invalid)],
      duplicate_fields: [...new Set(duplicates)],
      allowed_fields: [...LOCATION_LOCKABLE_FIELDS],
    });
  }
  return fields;
}

export function assertLocationLocksPreserved(previousRegistry, nextRegistry, entityId = 'world_edit') {
  const nextById = new Map(nextRegistry.map((location) => [String(location.id), location]));
  const conflicts = [];
  for (const previous of previousRegistry) {
    for (const field of validateLocationLockedFields(previous)) {
      const next = nextById.get(String(previous.id));
      const previousValue = Object.hasOwn(previous, field) ? previous[field] : null;
      const nextValue = next && Object.hasOwn(next, field) ? next[field] : null;
      if (!next || canonicalJson(previousValue) !== canonicalJson(nextValue)) {
        conflicts.push({ entity_id: String(previous.id), field, path: `locationRegistry.${previous.id}.${field}` });
      }
    }
  }
  if (conflicts.length) {
    throw new HttpError(409, 'location_field_locked', '地点字段已锁定，需先单独解锁再修改；未提交。', {
      entity_type: 'location',
      entity_id: String(entityId),
      fields: [...new Set(conflicts.map((conflict) => conflict.field))],
      conflicts,
    });
  }
}

export function locationValue(value, fallback) {
  if (Array.isArray(value)) return { path: value.map(String).filter(Boolean).slice(0,16) };
  if (typeof value === 'string') return { path: [value].filter(Boolean).slice(0,16) };
  if (value && typeof value === 'object' && !Array.isArray(value)) return normalizeLocation(typeof value.path === 'string' ? { ...value, path: [value.path] } : value);
  return fallback;
}

export function normalizeStoryLocationRegistry(value) {
  if (!Array.isArray(value)) throw new HttpError(422, 'location_registry_invalid', '地点库必须是数组，未提交。');
  try {
    const registry = normalizeLocationRegistry(value);
    const validation = validateLocationRegistry(registry);
    if (!validation.valid) throw Object.assign(new Error('地点库存在无效引用或层级。'), { diagnostics: validation.diagnostics });
    return registry;
  } catch (error) {
    const diagnostic = error.diagnostics?.find((item) => `ERR_${item.code}` === error.code) || error.diagnostics?.[0];
    const fieldPath = diagnostic?.path || (Number.isInteger(error.index) ? `locationRegistry[${error.index}]` : 'locationRegistry');
    const publicCode = {
      ERR_DUPLICATE_LOCATION_SCENE_ID: 'location_scene_id_duplicate',
      ERR_DUPLICATE_LOCATION_PATH: 'location_path_duplicate',
    }[error.code] || 'location_registry_invalid';
    throw new HttpError(422, publicCode, '地点库存在无效引用或层级，未提交。', { fieldPath });
  }
}

export function canonicalStoryLocationValue(value, registry) {
  const location = canonicalStoryLocation(value, registry);
  if (location && Object.hasOwn(location, 'id') && location.id === undefined) delete location.id;
  return location;
}

export function canonicalizeStoryLocationReferences(world) {
  const registry = Array.isArray(world.locationRegistry) ? world.locationRegistry : [];
  world.location = canonicalStoryLocationValue(locationValue(world.location, world.location), registry);
  world.player ||= {};
  world.player.location = clone(world.location);
  const bound = (world.characters || []).find((item) => String(item.id) === String(world.player.character_id || ''));
  for (const character of world.characters || []) {
    const input = character.location ?? character.temporary?.location;
    if (input == null) continue;
    const location = character === bound
      ? clone(world.location)
      : canonicalStoryLocationValue(locationValue(input, world.location), registry);
    character.location = clone(location);
    if (character.temporary && typeof character.temporary === 'object' && !Array.isArray(character.temporary)) character.temporary.location = clone(location);
  }
  return world;
}

function locationReferenceMatches(value, location) {
  if (value == null) return false;
  if (typeof value === 'string') {
    if (value === String(location.id)) return true;
    const path = value.split(/[>›]/u).map((part) => part.trim()).filter(Boolean);
    return path.length > 0 && JSON.stringify(path) === JSON.stringify(location.path || []);
  }
  if (Array.isArray(value)) return JSON.stringify(value.map(String)) === JSON.stringify(location.path || []);
  if (typeof value !== 'object') return false;
  const explicitId = String(value.locationId || value.id || '');
  if (explicitId) return explicitId === String(location.id);
  const path = Array.isArray(value.path) ? value.path.map(String) : typeof value.path === 'string' ? value.path.split(/[>›]/u).map((part) => part.trim()).filter(Boolean) : [];
  return path.length > 0 && JSON.stringify(path) === JSON.stringify(location.path || []);
}

function locationReferences(world, location, proposedRegistry) {
  const references = [];
  const add = (value, path, kind = 'location') => {
    if (locationReferenceMatches(value, location)) references.push({ path, kind });
  };
  add(world.location, 'world.location');
  add(world.player?.location, 'world.player.location');
  for (const [index, character] of (Array.isArray(world.characters) ? world.characters : []).entries()) {
    add(character?.location, `world.characters[${index}].location`);
    add(character?.temporary?.location, `world.characters[${index}].temporary.location`);
    add(character?.variable?.residentLocation, `world.characters[${index}].variable.residentLocation`, 'resident_location');
  }
  for (const [index, schedule] of (Array.isArray(world.schedules) ? world.schedules : []).entries()) add(schedule?.destination, `world.schedules[${index}].destination`, 'schedule');
  const events = Array.isArray(world.events)
    ? world.events.map((event, index) => [String(event?.id || event?.event_id || index), event])
    : Object.entries(world.events || {});
  for (const [key, event] of events) if (event && typeof event === 'object' && !Array.isArray(event)) add(event.location, `world.events.${key}.location`, 'event');
  for (const [index, link] of (Array.isArray(world.spatialLinks) ? world.spatialLinks : []).entries()) {
    for (const field of ['aId', 'bId']) if (String(link?.[field] || '') === String(location.id)) references.push({ path: `world.spatialLinks[${index}].${field}`, kind: 'spatial_link' });
  }
  for (const [index, child] of (Array.isArray(proposedRegistry) ? proposedRegistry : []).entries()) {
    if (String(child?.parentId || '') === String(location.id)) references.push({ path: `world.locationRegistry[${index}].parentId`, kind: 'location_child' });
  }
  return references;
}

function rewriteLocationReference(value, previous, next) {
  if (value == null) return value;
  const hasExplicitId = typeof value === 'object' && !Array.isArray(value)
    && String(value.locationId || value.id || '') === String(previous.id);
  const isIdString = typeof value === 'string' && value === String(previous.id);
  const matchesOldPath = locationReferenceMatches(value, previous);
  if (!hasExplicitId && !isIdString && !matchesOldPath) return value;
  if (isIdString) return value;
  if (Array.isArray(value)) return clone(next.path || []);
  if (typeof value === 'string') return (next.path || []).join(' > ');
  if (!value || typeof value !== 'object') return value;
  const result = clone(value);
  if (Object.hasOwn(result, 'path')) result.path = typeof result.path === 'string' ? (next.path || []).join(' > ') : clone(next.path || []);
  return result;
}

function synchronizeLocationPathReferences(world, previousRegistry, nextRegistry) {
  const previousById = new Map((Array.isArray(previousRegistry) ? previousRegistry : []).filter((item) => item?.id).map((item) => [String(item.id), item]));
  const nextById = new Map((Array.isArray(nextRegistry) ? nextRegistry : []).filter((item) => item?.id).map((item) => [String(item.id), item]));
  const changed = [];
  for (const [id, previous] of previousById) {
    const next = nextById.get(id);
    if (!next || JSON.stringify(previous.path || []) === JSON.stringify(next.path || [])) continue;
    changed.push({ id, previous, next });
  }
  if (!changed.length) return;
  const rewrite = (value) => {
    let result = value;
    for (const item of changed) result = rewriteLocationReference(result, item.previous, item.next);
    return result;
  };
  world.location = rewrite(world.location);
  if (world.player?.location != null) world.player.location = rewrite(world.player.location);
  for (const character of Array.isArray(world.characters) ? world.characters : []) {
    if (character?.location != null) character.location = rewrite(character.location);
    if (character?.temporary?.location != null) character.temporary.location = rewrite(character.temporary.location);
    if (character?.variable?.residentLocation != null) character.variable.residentLocation = rewrite(character.variable.residentLocation);
  }
  for (const schedule of Array.isArray(world.schedules) ? world.schedules : []) if (schedule?.destination != null) schedule.destination = rewrite(schedule.destination);
  const events = Array.isArray(world.events) ? world.events : Object.values(world.events || {});
  for (const event of events) if (event?.location != null) event.location = rewrite(event.location);
}

export function prepareLocationRegistryUpdate(world, value, {
  previousRegistry = world.locationRegistry || [],
  checkRemovedReferences = true,
} = {}) {
  if (!Array.isArray(value)) return normalizeStoryLocationRegistry(value);
  if (checkRemovedReferences) {
    const proposedIds = new Set(value.filter((item) => item && typeof item === 'object' && !Array.isArray(item) && item.id)
      .map((item) => String(item.id)));
    for (const previous of previousRegistry) {
      if (!previous || typeof previous !== 'object' || !previous.id || proposedIds.has(String(previous.id))) continue;
      const references = locationReferences(world, previous, value);
      if (references.length) throw new HttpError(409, 'location_referenced', `地点 ${previous.name || previous.id} 仍被存档资料引用：${references.map((item) => item.path).join('、')}。请先修正引用或保留该地点。`, { location_id: String(previous.id), references });
    }
  }
  const normalizedRegistry = normalizeStoryLocationRegistry(value);
  synchronizeLocationPathReferences(world, previousRegistry, normalizedRegistry);
  world.locationRegistry = normalizedRegistry;
  canonicalizeStoryLocationReferences(world);
  if (!validateLocationRegistry(world.locationRegistry || []).valid) throw new HttpError(422, 'location_registry_invalid', '地点库无效，编辑没有提交。');
  if (!validateSpatialLinks(world.spatialLinks || [], world.locationRegistry || []).valid) throw new HttpError(422, 'spatial_links_invalid', '空间连接无效，编辑没有提交。');
  const currentLocationWasRegistered = (previousRegistry || []).some((entry) => sameScene(world.location, entry, world.useSceneIds !== false, previousRegistry));
  if (currentLocationWasRegistered && !world.locationRegistry.some((entry) => sameScene(world.location, entry, world.useSceneIds !== false, world.locationRegistry))) {
    throw new HttpError(422, 'unknown_location', '地点编辑不能移除当前故事地点的目录对应项。');
  }
  world.player.location = clone(world.location);
  return normalizedRegistry;
}
