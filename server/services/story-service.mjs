import { bookBindingWrite, switchStoryBook } from './story-book-switch.mjs';
import { sceneContinuity, contactConstraint } from './scene-continuity.mjs';
import { rememberPlaces } from './place-memory.mjs';
import { readStoryInstructions } from './story-instructions.mjs';
import { freezeStoryStyle, normalizeStoryStyle } from './story-style-service.mjs';
import { runTurnAttempts, prepareTurnOutput } from './turn-attempts.mjs';
import { normalizePossibilities, applyPossibilityToggles, resolvePossibilityToggles } from './character-details.mjs';
import { logicalUndoHead, resolveTurnUndoTarget, transferConflict, turnRedoTarget, undoAction } from './story-turn-navigation.mjs';
import { normalizeChapterSegments, normalizeNavigationRules, navigationAnchor, navigationOptions } from '../../shared/domain/chapter-segment-navigation.mjs';
import { parseTimestamp } from '../../shared/domain/world-runtime.mjs';
import { advanceWorldTime, snapshotStoryTime } from '../../shared/domain/story-time.mjs';
import { normalizeClothes, normalizeTurnState } from '../../shared/domain/story-turn-state.mjs';
import { validateCard } from '../../shared/domain/card-adapter.mjs';
import { canonicalStoryLocation, characterLocation, placeNewRosterCharacter, synchronizeStoryLocations } from '../../shared/domain/story-location-state.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { CHARACTER_TEXT_STATE_VERSION, ROLEPLAY_PROMPT_VERSION } from '../../shared/schema/versions.mjs';
import { buildStoryContext, dialogueHistory, normalizeGenerationStrategy } from './story-context.mjs';
import { buildSourceWindow, DEFAULT_MODEL_SOURCE_WINDOW_CHARS, DEFAULT_SOURCE_WINDOW_CHARS, shiftSourcePosition } from '../../shared/domain/source-window.mjs';
import { projectCharacterAtSource, stampRuntimeFieldUpdates } from '../../shared/domain/character-visibility.mjs';
import { applyCharacterFieldLocks, effectiveCharacterFieldLocks, refreshStoryCharacter } from '../../shared/domain/character-card-refresh.mjs';
import { selectCharacterContext } from '../../shared/domain/character-context-policy.mjs';
import { describeExpression, isCreativeInferencePath, missingRuntimeProfile, REQUIRED_PROFILE_PATHS } from '../../shared/domain/character-profile-contract.mjs';
import { actorEligible } from '../../shared/domain/character-state-projection.mjs';
import { applyCharacterStatePatch } from '../../shared/domain/character-state-patch.mjs';
import { appendCharacterObservation } from '../../shared/domain/character-state-patch.mjs';
import { applyIntimacyCount, hasIntimacyTurnReceipt, intimacyForPlay } from '../../shared/domain/intimacy-turn-state.mjs';
import { isCharacterInferenceAllowedPath, isControlledCharacterStatePath, validateCharacterClothingPatch, inspectCharacterClothing, CHARACTER_CLOTHING_LAYERS, PLAYER_FIELD_CHARACTER_PATHS, playerLockedFields } from '../../shared/domain/character-state-schema.mjs';
import { validateTurnElapsedMinutes, applyClothingLayerUpdate } from '../../shared/domain/story-turn-policy.mjs';
import {
  applyConditionChanges,
  applyEffectLifecycle,
  applyRelationshipDelta,
  evaluatePresenceSchedule,
  activeScheduleException,
  isIncapacitated,
  getCalendarInfo,
  normalizeLocation,
  normalizeLocationRegistry,
  normalizeRelationship,
  sameScene,
  updateSceneActivity,
  validateLocationRegistry,
  validateSpatialLinks
} from '../../shared/domain/world-runtime.mjs';
import { HttpError } from '../http/errors.mjs';
import { assertLocationLocksPreserved } from './location-registry-authoring.mjs';
import { sanitizeAndParseJson } from '../http/json-repair.mjs';
import { memoryEntries, storyMemoryCursor } from '../../shared/domain/story-memory-visibility.mjs';
import { autoCompressConfigFingerprint, normalizeAutoCompressConfig, validateAutoCompressConfig } from './story-memory-auto-compress.mjs';
import { projectStoryTurns } from '../../shared/domain/story-turn-projection.mjs';

const now = () => new Date().toISOString();
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const clone = (value) => structuredClone(value);
const STORY_TRANSCRIPT_TYPES = new Set(['action', 'narrative', 'reply', 'notice']);
const storyMessageTurnId = (message) => String(message?.turn_id || message?.turnId || message?.turn_receipt?.turn_id || message?.receipt?.turn_id || '');
const TURN_INFERRED_DYNAMIC_PATHS = new Set([
  'temporary.behavior', 'temporary.expression', 'temporary.expressionKey', 'temporary.psychology',
  'temporary.pose.upper', 'temporary.pose.lower', 'variable.attitude'
]);

// Use only the projected speakers for this turn. Older saves can carry a
// neutral legacy label even when the player set an explicit lifetime count.
function speakerIntimacyNote(visible) {
  const facts = [];
  for (const actor of visible) {
    if (!actor.can_reply || actor.context_mode === 'silhouette' || (actor.temporaryNpc && !actor.temporaryNpc.pinned)) continue;
    const count = actor.variable?.intimacy?.totalCount;
    const name = actor.fixed?.name;
    if (!name || !Number.isSafeInteger(count) || count < 0) continue;
    facts.push(JSON.stringify(name) + (count === 0 ? '从未有过性经历（仍是处）' : '有过性经历'));
  }
  if (!facts.length) return '';
  return '【本档私事】' + facts.join('、') + '。问到本人就据实回答，婚姻、旁人猜测和旧台词不能推翻。无关不提。';
}

function storyEffort(value) {
  if(value==null)return 'auto';
  if(!['auto','none','low','high','max'].includes(value))throw new HttpError(400,'story_effort_invalid','请选择可用的思考强度。');
  return value;
}

// Each job and all of its repair attempts use the same story preference.
// Leave existing connections and non-story operations untouched.
export function storyThinkingRequest(connection,value) {
  const level=storyEffort(value);
  if(level==='auto')return {connection};
  const options=connection.options||{};
  const deepseek=/^deepseek(?:[.-]|$)/i.test(String(connection.model||'').split('/').at(-1));
  const adapter=options.thinking_adapter ?? (deepseek?'deepseek':null);
  const selected=adapter==='deepseek' && !options.thinking_adapter
    ? {...connection,options:{...options,thinking_adapter:adapter}} : connection;
  const effort=level==='max' && !['auto','deepseek','deepseek_responses','reasoning_effort'].includes(adapter)?'high':level;
  return {connection:selected,enableThinking:level!=='none',reasoningEffort:effort};
}

export function storyTurnOutputBudget({ maxOutputTokens } = {}) {
  const configured=Number(maxOutputTokens);
  return Number.isSafeInteger(configured)&&configured>0?configured:0;
}

export function stripDerivedMemoryScopes(state) {
  if (!state?.world?.memoryCompression?.scopes) return state;
  const originalScopes = state.world.memoryCompression.scopes;
  const filteredScopes = {};
  for (const [key, scope] of Object.entries(originalScopes)) {
    if (!scope.derived) {
      filteredScopes[key] = scope;
    }
  }
  if (Object.keys(filteredScopes).length === Object.keys(originalScopes).length) return state;
  const cloned = structuredClone(state);
  if (Object.keys(filteredScopes).length === 0) {
    delete cloned.world.memoryCompression;
  } else {
    cloned.world.memoryCompression = {
      ...cloned.world.memoryCompression,
      scopes: filteredScopes
    };
  }
  return cloned;
}

function collectAssistantEditChanges(before, after, path = [], output = [], depth = 0) {
  if (output.length >= 200 || depth > 24) return false;
  if (path[0] === 'revision' || path[0] === 'generation_epoch' || path[0] === 'branch_id') return true;
  if (path[0] === 'world' && path[1] === 'messages') return true;
  if (sameValue(before, after)) return true;
  const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) if (!collectAssistantEditChanges(before[key], after[key], [...path, key], output, depth + 1)) return false;
    return true;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length && before.length <= 100) {
    for (let index = 0; index < before.length; index += 1) if (!collectAssistantEditChanges(before[index], after[index], [...path, `[${index}]`], output, depth + 1)) return false;
    return true;
  }
  output.push({ path: path.join('.'), before: before === undefined ? null : clone(before), after: after === undefined ? null : clone(after) });
  return output.length < 200;
}

async function replayCheckpointOperation(db,ownerId,sessionId,requestId,action,requestHash) {
  const createReceipt=await db.get('SELECT 1 FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
  if(createReceipt)throw new HttpError(409,'checkpoint_request_conflict','该 request_id 已用于不同的检查点操作。');
  const prior=await db.get('SELECT action,request_hash,receipt_json FROM checkpoint_operation_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
  if(!prior)return null;
  if(prior.action!==action||prior.request_hash!==requestHash)throw new HttpError(409,'checkpoint_request_conflict','该 request_id 已用于不同的检查点操作。');
  return JSON.parse(prior.receipt_json);
}

async function assertCheckpointRequestActionAvailable(db,ownerId,sessionId,requestId,action) {
  const table=action==='create'?'checkpoint_operation_receipts':'checkpoint_create_receipts';
  const prior=await db.get(`SELECT 1 FROM ${table} WHERE owner_id=? AND story_id=? AND request_id=?`,[ownerId,sessionId,requestId]);
  if(prior)throw new HttpError(409,'checkpoint_request_conflict','该 request_id 已用于不同的检查点操作。');
}

const FORBIDDEN_NUMERIC_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const LOCKABLE_CHARACTER_PATHS = new Set([...REQUIRED_PROFILE_PATHS, 'fixed.firstMessage']);
const PLAYER_CARD_LOCKS = new Set(Object.values(PLAYER_FIELD_CHARACTER_PATHS));

function changedLeafPaths(current, desired, prefix) {
  const paths = [];
  for (const [key, value] of Object.entries(desired || {})) {
    if (FORBIDDEN_NUMERIC_KEYS.has(key)) continue;
    const path = `${prefix}.${key}`;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      paths.push(...changedLeafPaths(current?.[key], value, path));
    } else if (!sameValue(current?.[key], value)) paths.push(path);
  }
  return paths;
}

function updateCharacterFieldLocks(character, changedPaths, explicitLocks, revisionId, { player = false } = {}) {
  if (explicitLocks != null && (!explicitLocks || typeof explicitLocks !== 'object' || Array.isArray(explicitLocks) || Object.keys(explicitLocks).length > 100)) {
    throw new HttpError(400, 'character_field_locks_invalid', '字段锁变更必须是最多 100 项的对象。');
  }
  const requested = explicitLocks || {};
  for (const [path, locked] of Object.entries(requested)) {
    if (!LOCKABLE_CHARACTER_PATHS.has(path) || typeof locked !== 'boolean') throw new HttpError(400, 'character_field_locks_invalid', '字段锁只能修改契约中允许的角色字段，值必须是布尔值。');
  }
  const extra = character.extra && typeof character.extra === 'object' && !Array.isArray(character.extra) ? character.extra : {};
  if (extra.chuanshu != null && (typeof extra.chuanshu !== 'object' || Array.isArray(extra.chuanshu))) throw new HttpError(422, 'character_namespace_invalid', '角色 extra.chuanshu 不是对象；字段锁没有提交。');
  const chuanshu = extra.chuanshu || {};
  const existing = chuanshu.field_locks && typeof chuanshu.field_locks === 'object' && !Array.isArray(chuanshu.field_locks) ? chuanshu.field_locks : {};
  const locks = { ...existing };
  const setLock = (path) => {
    if (!LOCKABLE_CHARACTER_PATHS.has(path)) return;
    const value = valueAtPath(character, path);
    if (value === undefined) return;
    locks[path] = { locked: true, origin: 'user', updated_at: now(), observed_revision_id: revisionId, value_sha256: sha256(canonicalJson(value)) };
  };
  for (const path of changedPaths) setLock(path);
  for (const [path, locked] of Object.entries(requested)) {
    if (locked) {
      if (valueAtPath(character, path) === undefined) throw new HttpError(400, 'character_field_lock_value_missing', `字段 ${path} 没有可锁定的值。`);
      setLock(path);
    } else if (player && PLAYER_CARD_LOCKS.has(path)) locks[path] = { locked: false, origin: 'user' };
    else delete locks[path];
  }
  character.extra = { ...extra, chuanshu: { ...chuanshu, field_locks: locks } };
}

function setExistingNumericPath(root, path, value) {
  if (!Array.isArray(path) || path.length < 1 || path.length > 12) throw new HttpError(400, 'numeric_path_invalid', '数值路径必须是 1 到 12 段。');
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1_000_000_000_000) throw new HttpError(400, 'numeric_value_invalid', '新数值必须是有限且绝对值不超过 1e12 的数字。');
  let parent = root;
  for (let index = 0; index < path.length; index += 1) {
    const segment = String(path[index]);
    if (!segment || segment.length > 120 || FORBIDDEN_NUMERIC_KEYS.has(segment)) throw new HttpError(400, 'numeric_path_invalid', '数值路径包含无效字段。');
    if (!parent || typeof parent !== 'object' || (Array.isArray(parent) && !/^(0|[1-9]\d*)$/u.test(segment)) || !Object.hasOwn(parent, segment)) throw new HttpError(404, 'numeric_target_not_found', '指定的数值字段不存在，故事没有修改。');
    if (index === path.length - 1) {
      if (typeof parent[segment] !== 'number' || !Number.isFinite(parent[segment])) throw new HttpError(422, 'numeric_target_invalid', '目标字段当前不是数值，故事没有修改。');
      parent[segment] = value;
    } else parent = parent[segment];
  }
}

function locationValue(value, fallback) {
  if (Array.isArray(value)) return { path: value.map(String).filter(Boolean).slice(0,16) };
  if (typeof value === 'string') return { path: [value].filter(Boolean).slice(0,16) };
  if (value && typeof value === 'object' && !Array.isArray(value)) return normalizeLocation(typeof value.path === 'string' ? { ...value, path: [value.path] } : value);
  return fallback;
}

function normalizeStoryLocationRegistry(value) {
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

function canonicalStoryLocationValue(value, registry) {
  const location = canonicalStoryLocation(value, registry);
  if (location && Object.hasOwn(location, 'id') && location.id === undefined) delete location.id;
  return location;
}

function canonicalizeStoryLocationReferences(world) {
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

function characterReferences(world, characterId) {
  const references = [];
  if (String(world.player?.character_id || '') === characterId) {
    references.push({ path: 'world.player.character_id', kind: 'player_binding' });
  }
  for (const [index, schedule] of (Array.isArray(world.schedules) ? world.schedules : []).entries()) {
    if ((schedule?.targetCharacterIds || []).some((id) => String(id) === characterId)) {
      references.push({ path: `world.schedules[${index}].targetCharacterIds`, kind: 'schedule' });
    }
  }
  const events = Array.isArray(world.events)
    ? world.events.map((event, index) => [String(event?.id || event?.event_id || index), event])
    : Object.entries(world.events || {});
  for (const [key, event] of events) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    if (String(event.character_id || '') === characterId) references.push({ path: `world.events.${key}.character_id`, kind: 'event' });
    for (const field of ['character_ids', 'targetCharacterIds']) {
      if (Array.isArray(event[field]) && event[field].some((id) => String(id) === characterId)) {
        references.push({ path: `world.events.${key}.${field}`, kind: 'event' });
      }
    }
  }
  for (const [index, location] of (Array.isArray(world.locationRegistry) ? world.locationRegistry : []).entries()) {
    if ((location?.residentCharacterIds || []).some((id) => String(id) === characterId)) {
      references.push({ path: `world.locationRegistry[${index}].residentCharacterIds`, kind: 'location_resident' });
    }
  }
  for (const [index, message] of (Array.isArray(world.messages) ? world.messages : []).entries()) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
    if (message.type === 'edit' && message.role === 'assistant') continue;
    for (const field of ['speaker_id', 'character_id']) {
      if (String(message[field] || '') === characterId) {
        references.push({ path: `world.messages[${index}].${field}`, kind: 'message_speaker' });
      }
    }
  }
  return references;
}

// Called only for an explicit in-story deletion. Keep the saved transcript
// readable and unlink active references without touching the source card.
function detachRosterReferences(world, character) {
  const id = String(character.id);
  const excludes = value => String(value) !== id;
  const unlink = (entry, key) => {
    if (!Array.isArray(entry?.[key]) || entry[key].every(excludes)) return false;
    entry[key] = entry[key].filter(excludes);
    return true;
  };
  for (const place of world.locationRegistry || []) unlink(place, 'residentCharacterIds');
  for (const schedule of world.schedules || []) {
    // Empty targets mean everybody. Preserve a personal schedule but stop it.
    if (unlink(schedule, 'targetCharacterIds') && !schedule.targetCharacterIds.length && !schedule.targetRoles?.length) {
      schedule.enabled = false;
    }
  }
  for (const event of Object.values(world.events || {})) {
    if (String(event?.character_id || '') === id) delete event.character_id;
    unlink(event, 'character_ids');
    unlink(event, 'targetCharacterIds');
  }
  for (const message of world.messages || []) {
    if (String(message?.speaker_id || '') !== id && String(message?.character_id || '') !== id) continue;
    // A saved speaker name belongs to the original message, including after a rename.
    const label = String(message.display_name || '').trim();
    if (!label || label === id || label === 'character:' + id) {
      message.display_name = character.fixed?.name || character.name || '角色';
    }
    for (const field of ['speaker_id', 'character_id']) {
      if (String(message[field] || '') === id) delete message[field];
    }
  }
}

export function characterRemovalReferences(world, characterId) {
  const id = String(characterId || '').trim();
  if (!id) return [];
  return characterReferences(world, id).filter((item) => item.kind !== 'player_binding');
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
  if (Object.hasOwn(result, 'path')) {
    result.path = typeof result.path === 'string' ? (next.path || []).join(' > ') : clone(next.path || []);
  }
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
  for (const schedule of Array.isArray(world.schedules) ? world.schedules : []) {
    if (schedule?.destination != null) schedule.destination = rewrite(schedule.destination);
  }
  const events = Array.isArray(world.events) ? world.events : Object.values(world.events || {});
  for (const event of events) if (event?.location != null) event.location = rewrite(event.location);
}

function createWindow(chapter, document, start = 0, options = {}) {
  let opts = {};
  if (typeof options === 'number') {
    opts = { advanceChars: options };
  } else if (options && typeof options === 'object') {
    opts = {
      stepMode: options.step_mode || options.stepMode || 'chars',
      advanceChars: Number(options.advance_chars ?? options.advanceChars ?? options.source_window_chars) || DEFAULT_SOURCE_WINDOW_CHARS,
      advanceParagraphs: Number(options.advance_paragraphs ?? options.advanceParagraphs) || 1
    };
  }
  return buildSourceWindow({ chapter, document, start, role: 'current', ...opts });
}

function turnMinutes(value) {
  if (typeof value==='string' && /^\d+(?:\.\d+)?$/u.test(value.trim())) value=Number(value);
  return validateTurnElapsedMinutes(value,{fallback:0,clampMax:true});
}

function parseOutput(text, finishReason = '') {
  const value = String(text || '').trim();
  const safeFinishReason = /^[A-Za-z0-9_.-]{1,40}$/u.test(String(finishReason)) ? String(finishReason) : 'other';
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const directText = fenced ? fenced[1].trim() : value;
  try { return JSON.parse(directText); }
  catch {}

  const parsed = ['length','max_tokens'].includes(finishReason) ? null : sanitizeAndParseJson(value);
  if (parsed !== null && typeof parsed === 'object') return parsed;

  throw new HttpError(422, 'turn_json_invalid', '模型回合不是有效 JSON；世界、原文游标和角色均未提交。', {
    diagnostics: [{
      code: 'turn_json_invalid',
      stage: 'response_parse',
      response_chars: Array.from(value).length,
      fenced_json: Boolean(fenced),
      starts_with_object: /^\s*\{/u.test(directText),
      ends_with_object: /\}\s*$/u.test(directText),
      finish_reason: safeFinishReason
    }]
  });
}

function supplementNpc(character, values, evidence) {
  for (const [key,limit] of Object.entries({role:160,description:1200,appearance:500,body:500,background:500,hairColor:120,hairStyle:160,behavior:320,expression:160,psychology:320})) {
    const section = ['behavior','expression','psychology'].includes(key) ? 'temporary' : key==='hairStyle' ? 'variable' : 'fixed';
    const value = key==='expression' ? describeExpression({
      expression:values.expression ?? values.temporary?.expression,
      expressionKey:values.expressionKey ?? values.temporary?.expressionKey
    }) : values[key] ?? values[section]?.[key];
    if (typeof value !== 'string' || !value.trim() || character.extra?.chuanshu?.field_locks?.[section+'.'+key]?.locked) continue;
    (character[section]??={})[key] = Array.from(value.trim()).slice(0,limit).join('');
    if (section==='fixed' && evidence) (character.temporaryNpc.fieldSources??={})[key]=evidence;
  }
}

const TEMPORARY_NPC_GRACE_TURNS = 5;

function temporaryInContact(character,world) {
  if(!isActiveTemporaryNpc(character)||character.present===false)return false;
  if(character.sceneParticipation?.mode==='remote')return actorEligible(character);
  return character.sceneParticipation?.mode!=='none' &&
    sameScene(character.location||world.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]);
}
function retireExtras(world) {
  const retired = new Map();
  world.characters = world.characters.filter(c => {
    if(isActiveTemporaryNpc(c)||inStoryCast(c,world)) return true;
    // Explicit author references must keep resolving, including in older saves.
    c.present=false;
    if(characterReferences(world,String(c.id)).some(r=>r.kind!=='message_speaker'))return true;
    retired.set(String(c.id),c.fixed?.name);
    return false;
  });
  if(!retired.size)return;
  for(const message of world.messages||[]){
    const id=String(message.speaker_id||message.character_id||'');
    if(!retired.has(id))continue;
    message.display_name ||= retired.get(id);
    message.retired_speaker_id=id;
    for(const key of ['speaker_id','character_id'])if(String(message[key])===id)delete message[key];
  }
}

function inStoryCast(c,world) {
  return !c.temporaryNpc || c.temporaryNpc.pinned===true || temporaryInContact(c,world) || String(c.id)===world.player?.character_id;
}

function isActiveTemporaryNpc(character) {
  return character?.temporaryNpc?.status==='active';
}

function ageTemporaryNpcs(world, previous, intent, replies) {
  const responding = new Set(replies.map(reply=>String(reply.id)));
  const earlier = new Map(previous.characters.map(character=>[String(character.id),character]));
  for(const character of world.characters){
    if(!isActiveTemporaryNpc(character)||character.temporaryNpc.pinned||String(character.id)===world.player?.character_id)continue;
    const id=String(character.id);
    const name=String(character.fixed?.name||'').trim();
    if(temporaryInContact(character,world)||temporaryInContact(earlier.get(id),previous)
        || responding.has(id)||(name.length>=2&&String(intent.action||'').includes(name))
        || Number(character.temporaryNpc.createdTurn)>=world.turn){
      character.temporaryNpc.remainingTurns=TEMPORARY_NPC_GRACE_TURNS;
      continue;
    }
    const remaining=Number(character.temporaryNpc.remainingTurns);
    character.temporaryNpc.remainingTurns=Math.max(0,(Number.isSafeInteger(remaining)?remaining:TEMPORARY_NPC_GRACE_TURNS)-1);
    if(character.temporaryNpc.remainingTurns===0){
      character.temporaryNpc.status='expired';
      character.present=false;
    }
  }
}

function quoteMatchesText(targetText, quote) {
  if (!quote || typeof quote !== 'string') return false;
  const q = quote.trim();
  if (q.length < 2) return false;
  const text = String(targetText || '');
  if (text.includes(q)) return true;
  const normText = text.replace(/\s+/gu, ' ');
  const normQuote = q.replace(/\s+/gu, ' ');
  if (normText.includes(normQuote)) return true;
  const stripSymbols = (s) => s.replace(/[\s\p{P}\p{S}]+/gu, '');
  const strippedText = stripSymbols(text);
  const strippedQuote = stripSymbols(q);
  if (strippedQuote.length >= 2 && strippedText.includes(strippedQuote)) return true;
  return false;
}

function validateNpcEvidence(change,intent,strategy) {
  const evidence=change.evidence&&typeof change.evidence==='object'?change.evidence:{};
  const sourceQuote=String(evidence.source_quote||'');
  const actionQuote=String(evidence.action_quote||'');
  const sourceMatches=quoteMatchesText(intent.source_text, sourceQuote);
  const actionMatches=quoteMatchesText(intent.action, actionQuote);
  const isRuntime = intent.character_policy === 'rumu-runtime-v2'
    || intent.is_runtime === true
    || (Array.isArray(intent.characters) && intent.characters.some((c) => c?.extra?.chuanshu?.instance_active || c?.extra?.chuanshu?.profile_prepared))
    || Boolean(intent.session_id);

  if(strategy.npc_policy==='disabled')throw new HttpError(422,'npc_policy_disabled','当前扮演策略禁止临时 NPC。');
  if(strategy.npc_policy==='source_only'&&!sourceMatches){
    if (isRuntime) {
      return {
        source_quote: sourceMatches ? sourceQuote.trim() : (intent.source_text ? String(intent.source_text).slice(0, 120) : ''),
        action_quote: ''
      };
    }
    throw new HttpError(422,'npc_evidence_required','当前策略要求临时 NPC 有当前原文的逐字依据。',{
      diagnostics:[{code:'npc_evidence_required',policy:strategy.npc_policy,source_quote_provided:Boolean(sourceQuote),source_quote_matches:false,action_quote_provided:Boolean(actionQuote),action_quote_matches:actionMatches}]
    });
  }
  if(strategy.npc_policy==='source_and_player'&&!sourceMatches&&!actionMatches){
    if (isRuntime) {
      return {
        source_quote: sourceMatches ? sourceQuote.trim() : '',
        action_quote: actionMatches ? actionQuote.trim() : (intent.action ? String(intent.action).slice(0, 120) : (intent.source_text ? String(intent.source_text).slice(0, 120) : ''))
      };
    }
    throw new HttpError(422,'npc_evidence_required','临时 NPC 必须引用当前原文或玩家本轮行动中的原句。',{
      diagnostics:[{code:'npc_evidence_required',policy:strategy.npc_policy,source_quote_provided:Boolean(sourceQuote),source_quote_matches:false,action_quote_provided:Boolean(actionQuote),action_quote_matches:false}]
    });
  }
  // An optional second quote must not invalidate an NPC already justified by
  // one exact source/action quote. Persist only the evidence that actually matches.
  return {source_quote:sourceMatches?sourceQuote.trim():'',action_quote:actionMatches?actionQuote.trim():''};
}

function explicitNamesFromText(value) {
  const names=new Set();
  const pattern=/(?:名字叫|名字是|名叫|姓名为|叫做)\s*([\p{Script=Han}]{2,4})/gu;
  for(const match of String(value||'').matchAll(pattern))names.add(match[1]);
  return names;
}

function rejectExplicitFutureNames(output,intent,lookaheadWindows,visibleCharacters,player) {
  const allowed=new Set([...explicitNamesFromText(intent.source_text),...explicitNamesFromText(intent.action)]);
  for(const character of visibleCharacters||[]){const name=String(character.fixed?.name||'').trim();if(name)allowed.add(name);}
  const playerName=String(player?.name||'').trim();if(playerName)allowed.add(playerName);
  const futureNames=new Set((lookaheadWindows||[]).flatMap((window)=>[...explicitNamesFromText(window.text)]));
  const outputText=JSON.stringify([output.narrative,output.replies,output.characterChanges,output.npcChanges,output.worldMemoryAdditions,output.eventChanges,output.sceneProgression]);
  for(const name of futureNames)if(name&&!allowed.has(name)&&outputText.includes(name)){
    throw new HttpError(422,'future_source_leak','模型输出使用了当前窗口尚未揭示的人名；故事没有提交。');
  }
}

function sourceEligible(entry, cursor) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
  const chapterIndex=Number(entry.chapter_index??entry.start_chapter_index??entry.source_chapter_index);
  if(Number.isSafeInteger(chapterIndex)&&chapterIndex>cursor.chapter_index)return false;
  const revealAt=Number(entry.reveal_at??entry.source_range?.start);
  if(Number.isFinite(revealAt)&&Number.isSafeInteger(chapterIndex)&&chapterIndex===cursor.chapter_index&&revealAt>cursor.active_end)return false;
  const unlock=entry.unlock_condition;
  if(unlock&&typeof unlock==='object'){
    const unlockChapter=Number(unlock.chapter_index);
    if(Number.isSafeInteger(unlockChapter)&&unlockChapter>cursor.chapter_index)return false;
    if(Number.isSafeInteger(unlockChapter)&&unlockChapter===cursor.chapter_index&&Number(unlock.source_offset||0)>cursor.active_end)return false;
  }
  return true;
}

function eligibleEventsForTurn(events,cursor) {
  const list=Array.isArray(events)?events:Object.entries(events||{}).map(([id,event])=>({id,...event}));
  const statusById=new Map(list.map((event,index)=>[String(event.id||event.event_id||index),String(event.status||'available')]));
  return list.filter((event)=>{
    if(!sourceEligible(event,cursor))return false;
    const status=String(event.status||'available');
    const hasUnlockMarker=event.chapter_index!=null||event.start_chapter_index!=null||event.source_chapter_index!=null||event.reveal_at!=null||event.source_range?.start!=null||event.unlock_condition!=null;
    if(status==='locked'&&!hasUnlockMarker)return false;
    const prerequisites=event.prerequisite_event_ids||event.requires||event.depends_on||[];
    const ids=(Array.isArray(prerequisites)?prerequisites:[prerequisites]).map(String).filter(Boolean);
    return ids.every((id)=>['completed','occurred'].includes(statusById.get(id)));
  });
}

function validEventTransition(current,next) {
  if(current===next)return true;
  const allowed={
    pending:['available','active','skipped'],locked:['available','active','skipped'],available:['active','occurred','deviated','skipped'],
    active:['occurred','deviated','completed','failed','skipped'],occurred:['completed','deviated'],deviated:['active','completed','skipped'],
    completed:[],failed:[],skipped:[]
  };
  return (allowed[current]||[]).includes(next);
}

function validateStoryLocation(value, world, playerVisit = false) {
  const coordinates = locationValue(value, world.location);
  // The description belongs to the visit, never copy it to player/NPC coordinates or history.
  const {description: _description, ...position} = coordinates;
  const location = canonicalStoryLocationValue(position, world.locationRegistry || []);
  const registry = Array.isArray(world.locationRegistry) ? world.locationRegistry : [];
  if (!registry.some((entry) => sameScene(location, entry, world.useSceneIds !== false, registry))) {
    if ((world.character_policy === 'rumu-runtime-v2' || (playerVisit && registry.length)) && location.path.length && !location.locationId) {
      // A legacy flat registry may carry a complete path without parent nodes.
      // Extending a different branch must not relocate anyone already on that path.
      const flatPaths = new Map(registry.filter(row=>!row.parentId && !row.name && Array.isArray(row.path) && row.path.length>1)
        .map(row=>[row.id,row]));
      const expand = rows => normalizeLocationRegistry(rows).map(row=>flatPaths.get(row.id) || row);
      const tree = expand(registry);
      let parentId = null;
      for (let index = 0; index < location.path.length; index += 1) {
        const prefix = location.path.slice(0, index + 1);
        const existing = tree.find((entry) => JSON.stringify(entry.path) === JSON.stringify(prefix));
        if (existing) {
          parentId = String(existing.id);
          continue;
        }
        if (tree.length >= 2000) throw new HttpError(422, 'location_registry_limit', '地点库已达到 2000 条记录，无法在本轮自动补充地点。');
        const id = `location_${sha256(JSON.stringify(prefix)).slice(0, 20)}`;
        tree.push({
          id,
          parentId,
          name: prefix.at(-1),
          kind: index === location.path.length - 1 ? 'room' : 'unknown',
          detailStatus: 'needs_review',
          source: 'story',
        });
        parentId = id;
      }
      world.locationRegistry = expand(tree);
      return canonicalStoryLocationValue(location, world.locationRegistry);
    }
    if (registry.length) throw new HttpError(422, 'unknown_location', '模型提交了地点库中不存在的位置；故事没有提交。');
  }
  return location;
}

// Resolve one player destination before assigning arrivals and evaluating the new scene.
function playerDestination(output,world,intent,movements,proposed,spatialChanges,participatingIds) {
  const player=world.player||{};
  const ids=new Set(['player',String(player.id||'player'),'玩家',player.character_id].filter(Boolean));
  const playerMove=movements.findLast(row=>ids.has(row.character_id)&&(row.action==='stay'||(row.action==='move'&&row.location)));
  const boundChange=proposed.find(row=>ids.has(row.id));
  const candidates=[output.world?.location,output.player?.location,output.world?.player?.location,
    Array.isArray(output.playerSituation?.path) && {path:output.playerSituation.path},
    playerMove?.action==='move' && (playerMove.location||playerMove.destination),
    boundChange?.temporary?.location,boundChange?.location,output.sceneProgression?.playerLocation];
  const resolve=value=>{
    if(!value)return;
    const pos=locationValue(value,{path:[]});
    if(!pos.path?.length && !pos.locationId && !pos.sceneId)return;
    // A copied location ID sometimes accompanies the new path. Resolve coordinates by that path.
    if(pos.path?.length && pos.locationId && pos.locationId===world.location?.locationId
      && JSON.stringify(pos.path)!==JSON.stringify(world.location.path)){
      delete pos.locationId;delete pos.id;delete pos.sceneId;
    }
    const result=optionalTurnValue(()=>validateStoryLocation(pos,world,true));
    if(result?.path?.length || result?.sceneId)return {location:result,description:value.description};
  };
  for(const value of candidates){
    const found=resolve(value);
    if(found)return found;
  }
  const scene=output.sceneProgression;
  if(playerMove?.action==='stay'||output.player?.moved===false||scene?.playerMoved===false)return;
  if(scene?.action==='transition' && scene.location){
    const arrival=resolve(scene.location);
    if(arrival)return arrival;
  }
  // A group can arrive with only the companions' moves. Require one shared destination
  // and an explicit indication that the player also travelled. Never follow a lone NPC by default.
  const companions=spatialChanges.filter(move=>move.action==='move'&&participatingIds.has(move.character_id));
  const destinations=new Map(companions.map(row=>[JSON.stringify(row.location.path),row.location]));
  if(destinations.size!==1)return;
  const destination=companions[0].location;
  const action=String(intent.action||''), narration=String(output.narrative||'');
  const together=companions.some(move=>move.withPlayer===true || move.followPlayer===true) || scene?.playerMoved===true;
  const explicitGroup=/(?:我们|你们一行|你们一起|一行人|你带着|你跟着|你和[^，。！？]{1,16}一起|跟着你|跟随你)[^，。！？]{0,24}(?:来到|走进|走到|进入|抵达|到达|回到|赶到|跟到|到了)/u;
  const intentGroup=/(?:我们|我和[^，。！？]{1,16}一起|我带|我跟|一起|一同|跟我)[^，。！？]{0,20}(?:到|去|进|往|回|抵达)/u;
  const stayed=/(?:我|你)(?:自己|仍然|仍|则|却|决定|先)?(?:留在|留守|没去|没有去|不去|原地|没动|并未|没有跟|未跟|不跟)|(?:别|不要|不想|没有|并未|哪怕|如果|假如|打算|准备|计划|想要|能不能|是否).{0,12}(?:去|走|进|到|前往)/u;
  const leaf=destination.path?.at(-1);
  if(!together && (!leaf || stayed.test(action+'。'+narration)
    || !(explicitGroup.test(narration) && (intentGroup.test(action)||action.includes(leaf)) && narration.includes(leaf))))return;
  const origin=movements.findLast(row=>row.character_id===companions[0].character_id && row.action==='move' && row.location);
  return {location:destination,description:origin?.location?.description};
}

function eventEntries(events) {
  return Array.isArray(events) ? events.map((event, index) => [String(event?.id || event?.event_id || index), event])
    : Object.entries(events || {}).map(([id, event]) => [String(event?.id || event?.event_id || id), event]);
}

function replaceWorldEvent(events, id, updated) {
  if (Array.isArray(events)) return events.map((item, index) => String(item.id || item.event_id || index) === id ? updated : item);
  const key = Object.entries(events || {}).find(([entryId, item]) => String(item?.id || item?.event_id || entryId) === id)?.[0];
  if (key != null) events[key] = updated;
  return events;
}

function objectiveTimeEventsDue(state, output) {
  const world = state.world || {};
  const elapsed = Math.max(0, Math.floor(Number(output.elapsedMinutes) || 0));
  const beforeElapsed = Math.max(0, Number(world.elapsed_minutes) || 0);
  const afterElapsed = beforeElapsed + elapsed;
  const afterTime = parseTimestamp(advanceWorldTime(world.time, elapsed));
  const events = eventEntries(world.events).map(([id, event]) => ({ ...(event && typeof event === 'object' ? event : {}), id: String(event?.id || event?.event_id || id) }));
  const statusById = new Map(events.map((event) => [String(event.id), String(event.status || 'available')]));
  return events.filter((event) => {
    const id = String(event.id || '');
    if (['completed', 'failed', 'occurred'].includes(String(event.status || 'available'))) return false;
    const prerequisites = event.prerequisite_event_ids || event.requires || event.depends_on || [];
    const ids = (Array.isArray(prerequisites) ? prerequisites : [prerequisites]).map(String).filter(Boolean);
    if (!ids.every((required) => ['completed', 'occurred'].includes(statusById.get(required)))) return false;
    const trigger = event.trigger && typeof event.trigger === 'object' ? event.trigger
      : event.time_trigger && typeof event.time_trigger === 'object' ? event.time_trigger : {};
    const kind = String(trigger.kind || trigger.type || event.trigger_type || '');
    if (kind !== 'objective_time') return false;
    const elapsedDeadline = Number(trigger.at_elapsed_minutes ?? trigger.elapsed_minutes ?? event.at_elapsed_minutes);
    const hasElapsedDeadline = Number.isFinite(elapsedDeadline) && elapsedDeadline >= 0 && elapsedDeadline <= afterElapsed;
    const timeDeadline = parseTimestamp(String(trigger.at_time || event.at_time || ''));
    const hasTimeDeadline = Number.isFinite(timeDeadline) && Number.isFinite(afterTime) && timeDeadline <= afterTime;
    return hasElapsedDeadline || hasTimeDeadline;
  });
}

function resolveSourceAdvancement(output, state, intent) {
  const policy = intent.advance_policy || (intent.advance === false ? 'stay' : 'advance');
  const dueEvents = objectiveTimeEventsDue(state, output);
  if (policy === 'codepoints') {
    const eventIds = dueEvents.map((event) => String(event.id || event.event_id || ''));
    let requested = output.sourceAdvanceCodepoints;
    const quote = typeof output.sourceAdvanceThrough==='string' ? output.sourceAdvanceThrough.trim() : '';
    // The same source prefix can be advanced by natural actions and by an explicit continuation.
    if ((intent.followSource || (Number.isSafeInteger(requested) && requested>0)) && quote && quote.length<=120) {
      const source=intent.source_text+(intent.followingText || '');
      const pos=source.indexOf(quote);
      if (pos>=0 && pos===source.lastIndexOf(quote) && (Array.from(quote).length>=4 || source.endsWith(quote))) {
        requested=Array.from(source.slice(0,pos+quote.length)).length;
      }
    }
    const range = intent.source_range;
    const available = state.cursor.chapter_end ? 0 : range.end - range.start + (intent.continuation_length || 0);
    const codepoints = Number.isSafeInteger(requested) ? Math.max(0, Math.min(requested, available)) : 0;
    return { advance: codepoints > 0, reason: 'codepoints', codepoints, event_ids:eventIds };
  }
  const modelDecision = output.sourceProgression && typeof output.sourceProgression === 'object' ? output.sourceProgression : {};
  const reason = String(modelDecision.reason || 'unclear');
  if (dueEvents.length) return { advance: true, reason: 'objective_time', event_ids: dueEvents.map((event) => String(event.id || event.event_id || '')) };
  if (policy === 'advance') return { advance: true, reason: 'manual', event_ids: [] };
  if (policy === 'stay') return { advance: false, reason: 'manual_stay', event_ids: [] };
  const validAutomaticAdvance = modelDecision.advance_cursor === true && reason === 'plot_trigger';
  return { advance: validAutomaticAdvance, reason: validAutomaticAdvance ? 'plot_trigger' : (reason === 'side_action' ? 'side_action' : 'unclear'), event_ids: [] };
}

export function fieldProvenanceFor(change, intent) {
  const isRuntime = intent.character_policy === 'rumu-runtime-v2' || intent.is_runtime === true || (Array.isArray(intent.characters) && intent.characters.some((c) => c?.extra?.chuanshu?.instance_active || c?.extra?.chuanshu?.profile_prepared));
  const raw = change.field_provenance ?? [];
  if (!Array.isArray(raw) || raw.length > 80) throw new HttpError(422, 'field_provenance_invalid', 'field_provenance 必须是最多 80 项的数组。');
  const changedPaths = new Set();
  for (const [group, values] of Object.entries({ temporary: { ...(change.profile || {}), ...(change.temporary || {}) }, variable: change.variable || {} })) {
    for (const [field, value] of Object.entries(values)) {
      if (field === 'clothing' && group === 'variable' && value && typeof value === 'object') {
        for (const layer of Object.keys(value)) changedPaths.add(`variable.clothing.${layer}`);
      } else if (field === 'pose' && group === 'temporary' && value && typeof value === 'object') {
        for (const leaf of Object.keys(value)) changedPaths.add(`temporary.pose.${leaf}`);
      } else changedPaths.add(`${group}.${field}`);
    }
  }
  const result = {};
  for (const item of raw) {
    let path = String(item?.path || '').trim();
    if (path.startsWith('clothing.')) {
      path = `variable.${path}`;
    }
    const certainty = String(item?.certainty || 'explicit');
    const rationale = String(item?.rationale || '').trim();
    const sourceQuote = String(item?.source_quote || '');
    const actionQuote = String(item?.action_quote || '');
    let eventId = String(item?.event_id || '').trim();
    if (['当前已解锁事件', 'none', 'null', 'undefined', '无', 'event_id'].includes(eventId)) {
      eventId = '';
    }
    const turnQuote = String(item?.turn_quote || '');
    const turnDynamicInference = certainty === 'inferred'
      && TURN_INFERRED_DYNAMIC_PATHS.has(path);
    const isRuntimeClothing = isRuntime && path.startsWith('variable.clothing.');

    let finalSourceQuote = sourceQuote;
    let finalActionQuote = actionQuote;
    let finalTurnQuote = turnQuote;
    if (finalSourceQuote && (!intent.source_text || !intent.source_text.includes(finalSourceQuote))) {
      if (intent.action && intent.action.includes(finalSourceQuote)) {
        if (!finalActionQuote) finalActionQuote = finalSourceQuote;
        finalSourceQuote = '';
      } else if (isRuntime) {
        if (intent.turn_text && intent.turn_text.includes(finalSourceQuote)) {
          if (!finalTurnQuote) finalTurnQuote = finalSourceQuote;
          finalSourceQuote = '';
        } else {
          finalSourceQuote = '';
        }
      } else {
        throw new HttpError(422, 'field_provenance_out_of_scope', '字段来源引句不在当前原文窗口中。');
      }
    }
    if (finalActionQuote && (!intent.action || !intent.action.includes(finalActionQuote))) {
      if (isRuntimeClothing || isRuntime) {
        finalActionQuote = '';
      } else {
        throw new HttpError(422, 'field_provenance_out_of_scope', '字段来源引句不在本轮玩家行动中。');
      }
    }
    if (finalTurnQuote && (!isRuntime || !intent.turn_text?.includes(finalTurnQuote))) {
      finalTurnQuote = '';
    }
    if (eventId && !(intent.visible_event_ids || []).includes(eventId)) {
      eventId = '';
    }
    if (!(finalSourceQuote || finalActionQuote || eventId || finalTurnQuote) && !turnDynamicInference && !isRuntimeClothing) {
      finalTurnQuote = '';
    }
    if (certainty === 'inferred' && !isRuntimeClothing && (!(isCharacterInferenceAllowedPath(path) || (isRuntime && isCreativeInferencePath(path)) || turnDynamicInference) || (!rationale && !turnDynamicInference) || (!(finalSourceQuote || finalActionQuote || eventId || finalTurnQuote) && !turnDynamicInference))) {
      // 容错放行：若不在默认白名单或未附引句，自动补充本轮运行态推定，不再抛出 422
      finalTurnQuote = intent.turn_text ? intent.turn_text.slice(0, 100) : '';
    }
    if (path === 'variable.intimacy' && Object.hasOwn(result, path)) throw new HttpError(422, 'intimacy_provenance_invalid', '亲密次数只能提供一条 variable.intimacy 来源记录。');
    
    const evidenceRefs = [
      ...(finalSourceQuote ? [`source_window:${intent.window_id}`] : []),
      ...(path === 'variable.intimacy' && finalSourceQuote ? [`intimacy_source:${sha256(`${intent.document_revision || ''}:${intent.source_range?.chapter_index ?? ''}:${finalSourceQuote}`)}`] : []),
      ...(finalActionQuote ? [`player_action:${intent.turn_id}`] : []),
      ...(eventId ? [`event:${eventId}`] : []),
      ...(finalTurnQuote || turnDynamicInference ? [`turn_event:${intent.turn_id}`] : [])
    ];
    if (isRuntimeClothing && evidenceRefs.length === 0) {
      evidenceRefs.push(`turn_event:${intent.turn_id}`);
    }

    result[path] = {
      certainty: isRuntimeClothing && !finalSourceQuote ? 'inferred' : certainty,
      rationale: rationale || (turnDynamicInference ? '根据本轮情节记录当前动态。' : (isRuntimeClothing ? '入幕运行态衣装更迭。' : '')),
      origin: 'turn',
      evidence_refs: evidenceRefs
    };
  }
  for (const layer of Object.keys(change.variable?.clothing || {})) {
    if (!CHARACTER_CLOTHING_LAYERS.includes(layer)) continue;
    if (!result[`variable.clothing.${layer}`]) {
      if (isRuntime) {
        result[`variable.clothing.${layer}`] = {
          certainty: 'inferred',
          rationale: '入幕运行态衣装更迭。',
          origin: 'turn',
          evidence_refs: [`turn_event:${intent.turn_id}`]
        };
      } else if (!isRuntime && (intent.character_policy === 'source_bound' || intent.character_policy === 'source-bound')) {
        throw new HttpError(422, 'clothing_provenance_required', '每个变化的衣装层都必须单独提供来源依据。');
      } else {
        result[`variable.clothing.${layer}`] = {
          certainty: 'inferred',
          rationale: '角色衣装更迭。',
          origin: 'turn',
          evidence_refs: [`turn_event:${intent.turn_id}`]
        };
      }
    }
  }
  for (const path of changedPaths) {
    if (result[path]) continue;
    if (TURN_INFERRED_DYNAMIC_PATHS.has(path)) {
      result[path] = {
        certainty: 'inferred', rationale: '根据本轮情节记录当前动态。', origin: 'turn',
        evidence_refs: [`turn_event:${intent.turn_id}`]
      };
      continue;
    }
    if (path.startsWith('variable.clothing.')) {
      if (!isRuntime && (intent.character_policy === 'source_bound' || intent.character_policy === 'source-bound')) {
        throw new HttpError(422, 'clothing_provenance_required', '每个变化的衣装层都必须单独提供来源依据。');
      }
      result[path] = {
        certainty: 'inferred', rationale: '角色衣装更迭。', origin: 'turn',
        evidence_refs: [`turn_event:${intent.turn_id}`]
      };
      continue;
    }
    if (path === 'variable.intimacy') {
      result[path] = {certainty:'inferred',origin:'turn',rationale:'本轮角色状态变动。',evidence_refs:['turn_event:'+intent.turn_id]};
      continue;
    }
    if (!isRuntime && (intent.character_policy === 'source_bound' || intent.character_policy === 'source-bound')) {
      throw new HttpError(422, 'field_provenance_required', `状态字段 ${path} 缺少逐字段来源。`);
    }
    // 自动兜底：缺失来源依据时，自动按本轮情节记录动态，避免报错中断剧情
    result[path] = {
      certainty: 'inferred',
      rationale: '根据本轮情节推进记录当前状态变化。',
      origin: 'turn',
      evidence_refs: [`turn_event:${intent.turn_id}`]
    };
  }
  for (const path of Object.keys(result)) {
    if (!changedPaths.has(path)) {
      if (isRuntime) {
        delete result[path];
        continue;
      }
      throw new HttpError(422, 'field_provenance_unmatched', `来源记录 ${path} 没有对应的本轮状态变化。`);
    }
  }
  return result;
}

function prepareIntimacyDelta(change, character, world, intent, participatingIds, characterMap, resolveCharacterIdentifier) {
  if (!Object.hasOwn(change, 'intimacyDelta')) {
    if (Object.hasOwn(change, 'intimacyPartnerId')) throw new HttpError(422, 'intimacy_partner_invalid', 'intimacyPartnerId 只能与 intimacyDelta: 1 同时使用。');
    return;
  }
  if (change.intimacyDelta !== 1 && change.intimacyDelta !== '1') throw new HttpError(422, 'intimacy_delta_invalid', '亲密次数增量只能是 1。');
  if (Object.hasOwn(change.variable || {}, 'intimacy')) throw new HttpError(422, 'intimacy_duplicate', '亲密次数只能通过 intimacyDelta 增加，不能同时直接改写 intimacy 对象。');

  const boundPlayerId = String(world.player?.character_id || '');
  let partnerName = boundPlayerId
    ? String(characterMap.get(boundPlayerId)?.fixed?.name || '').trim()
    : String(world.player?.name || '玩家').trim();
  if (Object.hasOwn(change, 'intimacyPartnerId')) {
    const requestedId = String(change.intimacyPartnerId || '').trim();
    const resolved = resolveCharacterIdentifier(requestedId);
    const explicitPlayer = !characterMap.has(resolved) && ['player','玩家',String(world.player?.name||'').trim()].filter(Boolean).includes(requestedId);
    if (!explicitPlayer) {
      const partner = characterMap.get(resolved);
      if (!partner || resolved === String(change.id) || (!participatingIds.has(resolved) && resolved !== boundPlayerId)) {
        throw new HttpError(422, 'intimacy_partner_invalid', '亲密对象必须是本轮参与的另一角色。');
      }
      partnerName = String(partner.fixed?.name || partner.name || '').trim();
    } else if (boundPlayerId===String(change.id)) {
      throw new HttpError(422, 'intimacy_partner_invalid', '亲密对象必须是本轮参与的另一角色。');
    }
  } else if (boundPlayerId===String(change.id) || [...participatingIds].some(id=>String(id)!==String(change.id)&&String(id)!==boundPlayerId)) {
    throw new HttpError(422, 'intimacy_partner_invalid', '参与者有多种可能时需要明确填写对象。');
  }
  const previousIntimacy = character.variable?.intimacy && typeof character.variable.intimacy === 'object' && !Array.isArray(character.variable.intimacy)
    ? clone(character.variable.intimacy)
    : {};
  const evidenceChange = { ...change, variable: { ...(change.variable || {}), intimacy: previousIntimacy } };
  const provenance = fieldProvenanceFor(evidenceChange, intent)['variable.intimacy'];
  if (hasIntimacyTurnReceipt(character, { turnId: intent.turn_id, evidenceRefs: provenance.evidence_refs })) {
    delete change.intimacyDelta;
    delete change.intimacyPartnerId;
    if (Array.isArray(change.field_provenance)) change.field_provenance = change.field_provenance.filter((item) => item?.path !== 'variable.intimacy');
    return;
  }
  change.variable = { ...(change.variable || {}), intimacy: applyIntimacyCount(previousIntimacy, partnerName) };
  delete change.intimacyDelta;
  delete change.intimacyPartnerId;
}

function sameValue(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function valueAtPath(root, path) {
  return String(path).split('.').reduce((value, key) => value && typeof value === 'object' ? value[key] : undefined, root);
}

function inferenceRangeMatches(state, expected) {
  const actual = state.cursor?.active_window?.consumption_range || {};
  return state.source_binding?.document_id === expected.document_id
    && state.source_binding?.document_revision === expected.document_revision
    && String(actual.chapter_id || '') === String(expected.chapter_id || '')
    && Number(actual.chapter_index) === Number(expected.chapter_index)
    && Number(actual.start) === Number(expected.start)
    && Number(actual.end) === Number(expected.end)
    && String(actual.chapter_sha256 || '') === String(expected.chapter_sha256 || '');
}

function changedRecordValues(current, desired) {
  if (!desired || typeof desired !== 'object' || Array.isArray(desired)) return {};
  return Object.fromEntries(Object.entries(desired).filter(([key, value]) => !sameValue(current?.[key], value)));
}

function patchKnownFrom(state) {
  const range=state.cursor?.active_window?.consumption_range||{};
  return {
    document_revision:state.source_binding?.document_revision||null,
    chapter_index:Number(range.chapter_index??state.cursor?.chapter_index??0),
    offset:Number(range.end??state.cursor?.next_offset??0)
  };
}

function applyManualMemoryList(character, desiredItems, visibleItems, knownFrom, branchId, observedRevisionId) {
  if (!Array.isArray(desiredItems)) throw new HttpError(400, 'memory_invalid', '角色记忆必须是数组。');
  const all=Array.isArray(character.variable?.memories)?character.variable.memories:[];
  const visibleIds=new Set((Array.isArray(visibleItems)?visibleItems:[]).map((item)=>String(item?.id||'')).filter(Boolean));
  const desired=desiredItems.map((item)=>({id:String(item?.id||''),text:String(item?.text??item??'').trim()})).filter((item)=>item.text);
  if(desired.some((item)=>Array.from(item.text).length>240))throw new HttpError(400,'memory_invalid','每条记忆不能超过 240 个 Unicode 码点。');
  const desiredById=new Map(desired.filter((item)=>item.id).map((item)=>[item.id,item]));
  const matched=new Set();
  const next=[];
  for(const item of all){
    const id=String(item?.id||'');
    if(!id||!visibleIds.has(id)){next.push(item);continue;}
    let replacement=desiredById.get(id);
    if(!replacement)replacement=desired.find((candidate)=>!matched.has(candidate)&&candidate.text===String(item?.text??item));
    if(!replacement){
      appendCharacterObservation(character,{field:'variable.memories',item_id:id,value:null,certainty:'user',origin:'user',known_from:knownFrom,effective_at:knownFrom,branch_id:branchId,observed_revision_id:observedRevisionId,supersedes:id});
      continue;
    }
    matched.add(replacement);
    const previousText=String(item?.text??item);
    if(previousText===replacement.text){next.push(item);continue;}
    const updated={...item,text:replacement.text,known_from:knownFrom,effective_at:knownFrom,branch_id:branchId};
    next.push(updated);
    appendCharacterObservation(character,{field:'variable.memories',item_id:id,value:updated,certainty:'user',origin:'user',known_from:knownFrom,effective_at:knownFrom,branch_id:branchId,observed_revision_id:observedRevisionId,supersedes:id});
  }
  for(const item of desired){
    if(matched.has(item)||item.id&&all.some((existing)=>String(existing?.id||'')===item.id))continue;
    if(next.some((existing)=>String(existing?.text??existing)===item.text))continue;
    const added={id:randomUUID(),text:item.text,time:now(),known_from:knownFrom,effective_at:knownFrom,branch_id:branchId,source:'user'};
    next.push(added);
    appendCharacterObservation(character,{field:'variable.memories',item_id:added.id,value:added,certainty:'user',origin:'user',known_from:knownFrom,effective_at:knownFrom,branch_id:branchId,observed_revision_id:observedRevisionId});
  }
  character.variable=character.variable||{};
  character.variable.memories=next;
}

function preserveLegacyClothingText(character, intent) {
  const raw = character.variable?.clothing;
  const inspected=inspectCharacterClothing(raw);
  if(!['legacy','invalid'].includes(inspected.format))return;
  const extra = character.extra && typeof character.extra === 'object' && !Array.isArray(character.extra) ? character.extra : {};
  if (extra.chuanshu != null && (typeof extra.chuanshu !== 'object' || Array.isArray(extra.chuanshu))) throw new HttpError(422, 'character_namespace_invalid', '角色 extra.chuanshu 不是对象；衣装迁移没有提交。');
  const chuanshu = extra.chuanshu || {};
  const previous = chuanshu.legacy_clothing_text;
  const history = Array.isArray(chuanshu.legacy_clothing_history) ? [...chuanshu.legacy_clothing_history] : [];
  if (inspected.format==='legacy'&&typeof previous==='string'&&previous!==inspected.legacy_text) history.push({ text: previous, observed_revision_id: intent.base_revision_id || null });
  if(inspected.format==='invalid')history.push({ raw:clone(raw),observed_revision_id:intent.base_revision_id||null,reason:inspected.errors[0]?.code||'invalid_legacy_value' });
  character.extra = { ...extra, chuanshu: {
    ...chuanshu,
    ...(inspected.format==='legacy'?{legacy_clothing_text:inspected.legacy_text}:{}),
    ...(history.length ? { legacy_clothing_history: history.slice(-100) } : {})
  } };
}

const RELATION_KEYS=['affection','trust','familiarity','obedience'];
const RELATION_ALIASES={affection:['affection','好感','好感度'],trust:['trust','信任','信任度'],familiarity:['familiarity','熟悉','熟悉度'],obedience:['obedience','服从','服从度']};
function relationshipNumber(source,metric) {
  for(const key of RELATION_ALIASES[metric]){
    const v=source?.[key];
    if(Number.isFinite(v))return v;
    if(typeof v==='string' && /^[+-]?\d+(?:\.\d+)?$/u.test(v.trim()) && Number.isFinite(Number(v)))return Number(v);
  }
}
// Accept partial patches per metric. An echoed snapshot must not cancel an explicit delta.
function relationshipPatch(change,character) {
  const current=normalizeRelationship(character.variable?.relationship||{});
  const locks=character.extra?.chuanshu?.field_locks||{};
  const deltas=[change.relationshipDelta,change.relationship_delta,change.variable?.relationshipDelta,change.variable?.relationship_delta];
  const absolute=change.variable?.relationship;
  const patch={};
  for(const metric of RELATION_KEYS) {
    if(locks['variable.relationship']?.locked || locks['variable.relationship.'+metric]?.locked)continue;
    const delta=deltas.map(value=>relationshipNumber(value,metric)).find(Number.isFinite);
    const value=relationshipNumber(absolute,metric);
    if(Number.isFinite(delta))patch[metric]=applyRelationshipDelta(current,{[metric]:delta})[metric];
    else if(Number.isFinite(value))patch[metric]=Math.min(100,Math.max(['affection','obedience'].includes(metric)?-100:0,Math.round(value)));
  }
  if(!Object.keys(patch).some(metric=>patch[metric]!==current[metric]))return null;
  return {...current,...patch};
}

// The paged transcript excludes audit rows. Expose just the last turn's score differences.
function latestRelationshipChanges(messages) {
  const turn=messages.findLast(item=>item?.type==='narrative')?.turn_id;
  if(!turn)return [];
  const updates=messages.findLast(item=>item?.type==='state_changes'&&item.turn_id===turn)?.state_changes;
  if(!Array.isArray(updates))return [];
  return updates.filter(item=>item?.path==='variable.relationship').map(item=>({
    character_id:item.character_id,
    delta:Object.fromEntries(RELATION_KEYS.map(key=>[key,item.after?.[key]-(item.before?.[key]??0)])
      .filter(([,diff])=>Number.isFinite(diff)&&diff!==0))
  }));
}

function summarizeCharacterChanges(beforeWorld, afterWorld, intent) {
  const result = [];
  const beforeById = new Map((beforeWorld.characters || []).map((character) => [String(character.id), character]));
  for (const character of afterWorld.characters || []) {
    const before = beforeById.get(String(character.id));
    if (!before) continue;
    const name = String(character.fixed?.name || character.name || character.id);
    for (const group of ['temporary', 'variable']) {
      const oldGroup = before[group] || {};
      const newGroup = character[group] || {};
      for (const key of new Set([...Object.keys(oldGroup), ...Object.keys(newGroup)])) {
        const path = `${group}.${key}`;
        if (group === 'variable' && key === 'clothing' && newGroup.clothing && typeof newGroup.clothing === 'object' && !Array.isArray(newGroup.clothing)) {
          for (const layer of CHARACTER_CLOTHING_LAYERS) {
            if (sameValue(oldGroup.clothing?.[layer], newGroup.clothing?.[layer])) continue;
            result.push({ character_id: String(character.id), display_name: name, path: `${path}.${layer}`, before: clone(oldGroup.clothing?.[layer] ?? null), after: clone(newGroup.clothing?.[layer] ?? null), turn_id: intent.turn_id });
          }
        } else if (['memories', 'effects', 'development', 'scheduleExceptions'].includes(key) && Array.isArray(newGroup[key])) {
          const oldItems = Array.isArray(oldGroup[key]) ? oldGroup[key] : [];
          const oldById = new Map(oldItems.map(item => [String(item?.id || item?.text || item),item]));
          for (const item of newGroup[key]) {
            const earlier=oldById.get(String(item?.id || item?.text || item));
            if (earlier!==undefined && (key!=='effects'||!item?.condition||sameValue(earlier,item))) continue;
            result.push({ character_id: String(character.id), display_name: name, path, item_id: item?.id || null, ...(earlier!==undefined?{before:clone(earlier)}:{}), after: clone(item), turn_id: intent.turn_id });
          }
        } else if (!sameValue(oldGroup[key], newGroup[key])) {
          result.push({ character_id: String(character.id), display_name: name, path, before: clone(oldGroup[key] ?? null), after: clone(newGroup[key] ?? null), turn_id: intent.turn_id });
        }
      }
    }
    if (!sameValue(before.location, character.location)) result.push({ character_id: String(character.id), display_name: name, path: 'location', before: clone(before.location ?? null), after: clone(character.location ?? null), turn_id: intent.turn_id });
    if (!sameValue(before.sceneParticipation, character.sceneParticipation)) result.push({ character_id: String(character.id), display_name: name, path: 'sceneParticipation', before: clone(before.sceneParticipation ?? null), after: clone(character.sceneParticipation ?? null), turn_id: intent.turn_id });
  }
  return result;
}

// Keep optional model patches local to their target. Explicit edits use the strict editor contracts.
function optionalTurnValue(read) {
  try { return read(); }
  catch (error) {
    if (error instanceof HttpError && [400,422].includes(error.status)) return undefined;
    throw error;
  }
}

function turnWardrobe(value) {
  value=normalizeClothes(value);
  const patch={};
  for (const layer of CHARACTER_CLOTHING_LAYERS) {
    if (!value || !Object.hasOwn(value,layer)) continue;
    const part=validateCharacterClothingPatch({[layer]:value[layer]});
    if (part.valid) Object.assign(patch,part.patch);
  }
  return patch;
}

function turnPose(value, locks = null) {
  const pose={};
  for(const key of ['upper','lower']) if(!locks?.has(`pose.${key}`)&&typeof value?.[key]==='string') pose[key]=value[key].slice(0,400);
  return pose;
}

function turnFields(value,keys) {
  return Object.fromEntries(Object.entries(value||{}).filter(([key,v])=>{
    if(!keys.has(key)||v==null) return false;
    if(['pose','relationship','intimacy','clothing'].includes(key))return typeof v==='object'&&!Array.isArray(v);
    if(['location','residentLocation','effects','scheduleExceptions','sceneActivity'].includes(key))return true;
    return typeof v==='string';
  }));
}

export function validateAndApply(output, state, intent, sessionId, usage = null, model = '', attemptId = '') {
  return applyTurn(output,state,{...intent},usage,model,attemptId);
}

// The model may split one character's patch across several rows. Merge after resolving IDs.
// Composite fields are patches; coordinates, evidence and individual counters are atomic.
function combineCharacterRows(rows) {
  const groups=new Map();
  const record=value=>value && typeof value==='object' && !Array.isArray(value);
  const objects=new Set(['profile','temporary','variable','pose','clothing','relationship','relationshipDelta','relationship_delta','conditionChanges']);
  const lists=new Set(['memoryAdditions','developmentAdditions','effects','scheduleExceptions','field_provenance']);
  function merge(left,right,depth=0) {
    const result={...left};
    for(const [key,value] of Object.entries(right)){
      if(['__proto__','constructor','prototype'].includes(key))continue;
      const prior=result[key];
      if(depth<3 && objects.has(key) && record(prior) && record(value)){
        result[key]=merge(prior,value,depth+1);
      } else if(lists.has(key) && Array.isArray(value)){
        const values=new Map();
        for(const entry of [...(Array.isArray(prior)?prior:[]),...value]){
          const identity=key==='field_provenance'?entry?.path:key==='memoryAdditions'?(entry?.text??entry):entry?.id;
          values.set(identity??JSON.stringify(entry),entry);
        }
        result[key]=[...values.values()];
      } else if(value!=null || prior===undefined)result[key]=value;
    }
    return result;
  }
  for(const row of rows){
    if(!row.id)continue;
    const previous=groups.get(row.id);
    groups.set(row.id,previous?merge(previous,row):row);
  }
  return [...groups.values()];
}

// Join only adjacent lines. A → B → A must retain its dialogue order.
function combineReplyRows(rows) {
  const result=[];
  let seen=new Set();
  for(const row of rows){
    if(typeof row.text!=='string'||!row.text.trim()||row.text.length>5000)continue;
    const text=row.text.trim(), previous=result.at(-1);
    const speaker=row.id||row.name||row.speaker;
    if(speaker && previous && (previous.id||previous.name||previous.speaker)===speaker){
      if(seen.has(text))continue;
      if(previous.text.length+text.length+1<=5000){
        previous.text+='\n'+text;
        seen.add(text);
        continue;
      }
    }
    seen=new Set([text]);
    result.push({...row,text});
  }
  return result;
}

// The source preview can be arbitrarily long, even while the action takes
// place at the same point. A memory becomes known at the committed progress.
// A turn changes the live character at the committed cursor, even when
// the player reads ahead or advances zero codepoints. Source evidence keeps
// its own coordinates and is never made visible by this timestamp.
function committedTurnPoint(state, intent) {
  const range = intent.source_range || {};
  return {
    chapter_index: Number(range.chapter_index ?? state.cursor?.chapter_index ?? 0),
    offset: Number(intent.memory_offset ?? range.start ?? state.cursor?.next_offset ?? range.end ?? 0),
    document_revision: intent.document_revision || null,
    turn_id: intent.turn_id,
    basis: 'committed_turn'
  };
}

function memoryLines(value, limit) {
  const values = Array.isArray(value) ? value : [value];
  const result = new Set();
  for (const item of values) {
    const text = typeof item === 'string' ? item : item?.text;
    if (typeof text !== 'string' || !text.trim()) continue;
    result.add(text.trim());
    if (result.size >= limit) break;
  }
  return [...result];
}

function applyTurn(output,state,intent,usage=null,model='',attemptId='',prepared=false) {
  const isRuntimeTurn = intent.character_policy === 'rumu-runtime-v2' || intent.is_runtime === true || (Array.isArray(state?.world?.characters) && state.world.characters.some((c) => c?.extra?.chuanshu?.instance_active || c?.extra?.chuanshu?.profile_prepared));
  if (isRuntimeTurn) {
    intent.character_policy = 'rumu-runtime-v2';
    intent.is_runtime = true;
    intent.characters = state.world.characters;
  }
  if (!prepared) {output=normalizeTurnState(output,{runtime:isRuntimeTurn});prepareTurnOutput(output);}

  intent={...intent,turn_text:[output.narrative,...(Array.isArray(output.replies)?output.replies.map((item)=>item.text):[])].filter((value)=>typeof value==='string').join('\n')};
  const narrative=output.narrative.trim();
  const elapsed=turnMinutes(output.elapsedMinutes);
  output.elapsedMinutes = elapsed;
  const changes=[];
  let proposed=output.characterChanges||[];
  const replies=output.replies??[];
  const spatialChanges=[];
  const movements=output.spatialChanges||[];
  const npcChanges=output.npcChanges??[];
  let world=clone(state.world);
  const characterMap=new Map(world.characters.map((character)=>[String(character.id),character]));
  const resolveCharacterId=(nameOrId)=>{
    if(!nameOrId)return null;
    const raw=String(nameOrId).trim();
    if(characterMap.has(raw))return raw;
    const normalized=raw.toLocaleLowerCase();
    const matches=[...characterMap.values()].filter((c)=>{
      const fixedName=String(c.fixed?.name||'').trim().toLocaleLowerCase();
      const varName=String(c.name||'').trim().toLocaleLowerCase();
      return fixedName===normalized||varName===normalized;
    });
    return matches.length===1?String(matches[0].id):null;
  };
  for(const reply of replies){
    if(reply&&typeof reply==='object'&&reply.id){
      const resolved=resolveCharacterId(reply.id||reply.name||reply.speaker);
      if(resolved)reply.id=resolved;
    }
  }
  for(const move of movements){
    if(move&&typeof move==='object'&&move.character_id){
      const resolved=resolveCharacterId(move.character_id);
      if(resolved)move.character_id=resolved;
    }
  }
  for(const change of proposed){
    if(change&&typeof change==='object'&&change.id){
      const resolved=resolveCharacterId(change.id||change.name);
      if(resolved)change.id=resolved;
    }
  }
  const visibleIds=new Set(intent.known_character_ids||intent.visible_character_ids||[]);
  const participatingIds=new Set(intent.participating_character_ids||intent.visible_character_ids||[]);
  const rosterIds=new Set(intent.roster_arrival_ids||[]);
  const arrivalIds=new Set([...(intent.arrival_character_ids||[]),...rosterIds]);
  const sceneEligibleIds=new Set([...participatingIds,...arrivalIds]);
  const allowedStateUpdateIds=new Set(intent.allowed_state_update_ids||intent.visible_character_ids||[]);
  const oldWorld=clone(world);
  const strategy=normalizeGenerationStrategy(world.generationStrategy);
  const npcAliases=new Map();
  const enteringHere=[];
  // Route sparse NPC state through the same locks, provenance and merge as the roster.
  const npcState=[];
  const applyNpcDetails=(character,change,evidence)=>{
    supplementNpc(character,change,evidence);
    const clothing=turnWardrobe(change.clothing ?? change.variable?.clothing);
    const rawPose=change.pose ?? change.temporary?.pose;
    const pose=turnPose(typeof rawPose==='string'?{upper:rawPose}:rawPose);
    if(!Object.keys(clothing).length && !Object.keys(pose).length) return;
    npcState.push({id:character.id,
      ...(Object.keys(clothing).length?{variable:{clothing}}:{}),
      ...(Object.keys(pose).length?{temporary:{pose}}:{}),
      ...(Array.isArray(change.field_provenance)?{field_provenance:change.field_provenance}:{})});
  };
  for(const [index,change] of npcChanges.entries()){
    if(!change || typeof change!=='object')continue;
    if(change.op==='create' && world.characters.filter(c=>isActiveTemporaryNpc(c)&&!c.temporaryNpc.pinned).length>=12) continue;
    if(change.op==='create'){
      const alias=String(change.alias||('npc_'+(index+1)));
      const name=String(change.name||'').trim();
      if(!/^npc_[a-zA-Z0-9_-]{1,48}$/u.test(alias)||npcAliases.has(alias)||characterMap.has(alias))continue;
      if(!name||name.length>120||String(change.role||'').length>160||String(change.description||'').length>1200)continue;
      if(world.characters.some((character)=>(inStoryCast(character,world)||isActiveTemporaryNpc(character))&&String(character.fixed?.name||'').toLocaleLowerCase()===name.toLocaleLowerCase()))continue;
      const evidence=optionalTurnValue(()=>validateNpcEvidence(change,intent,strategy));
      if(!evidence) continue;
      const id=`npc_${randomUUID()}`;
      const createdTurn=(Number(world.turn)||0)+1;
      const character={
        id,
        fixed:{name,role:String(change.role||'').trim().slice(0,160),description:String(change.description||'').trim().slice(0,1200)},
        temporary:{behavior:'刚进入当前场景',expression:'',psychology:''},
        variable:{relationship:{affection:0,trust:0,familiarity:0},memories:[]},
        location:(change.location && optionalTurnValue(()=>validateStoryLocation(change.location,world))) || clone(world.location),
        present:true,sceneParticipation:{mode:'local'},
        temporaryNpc:{status:'active',createdTurn,remainingTurns:TEMPORARY_NPC_GRACE_TURNS,provenance:{source_quote:evidence.source_quote,action_quote:evidence.action_quote}},
      };
      if(!change.location)enteringHere.push(character);
      applyNpcDetails(character,change,evidence);
      world.characters.push(character);characterMap.set(id,character);npcAliases.set(alias,id);visibleIds.add(id);participatingIds.add(id);sceneEligibleIds.add(id);allowedStateUpdateIds.add(id);
    }else if(change.op==='update'){
      const ref=change.id||change.character_id||change.name;
      const id=npcAliases.get(ref)||resolveCharacterId(ref);
      const character=characterMap.get(id);
      if(!visibleIds.has(id)||!isActiveTemporaryNpc(character)||strategy.npc_policy==='disabled')continue;
      const evidence=optionalTurnValue(()=>validateNpcEvidence(change,intent,strategy));
      if(evidence)applyNpcDetails(character,change,evidence);
    }
  }
  const characterNameToId = new Map();
  for (const [cId, char] of characterMap.entries()) {
    const name = String(char?.fixed?.name || char?.name || '').trim();
    if (name) {
      if (characterNameToId.has(name)) characterNameToId.set(name, null);
      else characterNameToId.set(name, cId);
    }
  }
  const resolveCharacterIdentifier = (value) => {
    const raw = String(value || '').trim();
    if (npcAliases.has(raw)) return npcAliases.get(raw);
    if (characterMap.has(raw)) return raw;
    const stripped = raw.replace(/^character:/u, '').trim();
    if (characterMap.has(stripped)) return stripped;
    if (characterNameToId.has(stripped) && characterNameToId.get(stripped)) {
      return characterNameToId.get(stripped);
    }
    return raw;
  };
  for(const change of proposed) change.id=resolveCharacterIdentifier(change.id||change.name);
  for(const reply of replies)reply.id=resolveCharacterIdentifier(reply.id||reply.character_id||reply.name||reply.speaker);
  for(const movement of movements) {
    movement.character_id=resolveCharacterIdentifier(movement.character_id||movement.id||movement.actor_id);
    if(movement.action==='move' && !movement.location && movement.destination)movement.location=movement.destination;
  }
  proposed=combineCharacterRows([...npcState,...proposed]);
  const validReplies = [];
  for(const reply of combineReplyRows(replies)) {
    const replyId = String(reply.id || '');
    if(replyId && replyId === String(world.player?.character_id || '')) {
      continue;
    }
    if(characterMap.has(replyId)) {
      const speaker=characterMap.get(replyId);
      if(speaker.temporaryNpc&&!sceneEligibleIds.has(replyId))continue;
      if(isRuntimeTurn && speaker.present===false)continue;
      validReplies.push(reply);
    } else {
      // 未生成或未入册的路人/旁白对白，作为路人台词记录，不因未生成角色卡而中断故事
      validReplies.push({
        id: replyId || 'passerby',
        text: reply.text,
        displayName: reply.name || reply.speaker || '路人'
      });
    }
  }
  const spatialIds=new Set();
  // Resolve the last usable movement without creating locations for superseded moves.
  for(const rawMove of movements.slice().reverse()){
    const move={...rawMove};
    const id=String(move.character_id||'');
    if(!characterMap.has(id)||!sceneEligibleIds.has(id)||id===String(world.player?.character_id||''))continue;
    if(move.action==='move' && typeof move.location==='string' && /^(?:none|null)$/iu.test(move.location.trim())){
      move.action='none';
      delete move.location;
    }
    if(rosterIds.has(id) && (move.action!=='move'||activeScheduleException(characterMap.get(id),world.time)))continue;
    const actor=characterMap.get(id);
    if(move.action==='move'&&move.carried!==true&&isIncapacitated(actor)){
      const effects=applyConditionChanges(actor.temporary?.effects,proposed.find(change=>change.id===id)?.conditionChanges);
      if(isIncapacitated({...actor,temporary:{...actor.temporary,effects}}))continue;
    }
    if(spatialIds.has(id))continue;
    if(!['stay','move','remote','none'].includes(move.action))continue;
    if(move.action==='none'&&actor.temporaryNpc&&validReplies.some(reply=>String(reply.id)===id))continue;
    if(move.action==='move'){
      if (!move.location) continue;
      move.location=optionalTurnValue(()=>validateStoryLocation(move.location,world));
      if (!move.location) continue;
    }
    if(move.action==='remote'&&!actorEligible({present:true,location:characterMap.get(id)?.location,sceneParticipation:characterMap.get(id)?.sceneParticipation,enabled:true,sameScene:false}))continue;
    spatialIds.add(id);
    spatialChanges.push(move);
  }
  spatialChanges.reverse();
  const eventMap=new Map(eventEntries(world.events));
  const dueTimeEvents = objectiveTimeEventsDue(state, output);
  const dueTimeEventIds = new Set(dueTimeEvents.map((event) => String(event.id || event.event_id || '')));
  const validEventChanges = [];
  for(const change of output.eventChanges||[]){
    const id=String(change?.id||'');
    if(!id) continue;
    if(!eventMap.has(id)||(!(intent.visible_event_ids||[]).includes(id)&&!dueTimeEventIds.has(id))) {
      // 防御性跳过：模型引用了当前未解锁事件、未知事件 ID 或非本轮到期的客观事件，忽略跳过，绝不阻断故事推进
      continue;
    }
    if(change.status!=null&&!['pending','locked','available','active','occurred','deviated','skipped','completed','failed'].includes(change.status)) {
      continue;
    }
    const currentStatus=String(eventMap.get(id).status||'available');
    if(change.status!=null&&!validEventTransition(currentStatus,change.status)&&!dueTimeEventIds.has(id))continue;
    if(change.progress!=null&&(!Number.isFinite(change.progress)||change.progress<0||change.progress>1)) {
      change.progress = Math.max(0, Math.min(1, Number(change.progress) || 0));
    }
    validEventChanges.push(change);
  }
  const boundPlayerId=String(world.player?.character_id||'');
  const boundPlayer = boundPlayerId ? characterMap.get(boundPlayerId) : null;
  const playerLocks = new Set(playerLockedFields(world.player, boundPlayer));
  const player = output.player || {};
  const playerPatch = {};
  if(!playerLocks.has('behavior')&&typeof player.behavior==='string') world.player.behavior=playerPatch.behavior=player.behavior.slice(0,500);
  const pose=turnPose(player.pose,playerLocks);
  if(Object.keys(pose).length) {playerPatch.pose=pose;world.player.pose={...world.player.pose,...pose};}
  world.elapsed_minutes=(Number(world.elapsed_minutes)||0)+Math.floor(elapsed);
  if (elapsed>0) world.time=advanceWorldTime(world.time,elapsed);
  const arrival=playerDestination(output,world,intent,movements,proposed,spatialChanges,participatingIds);
  if(arrival){
    world.location=clone(arrival.location);
    world.player.location=clone(world.location);
    world.location_initialized=true;
    // One shared destination is enough for explicitly named local companions.
    // An individual move (including stay or leave) always wins.
    if (!sameScene(oldWorld.location,world.location,world.useSceneIds!==false,world.locationRegistry||[])) {
      for (const ref of arrivalParty(output,oldWorld,characterNameToId,world.location)) {
        const key=typeof ref==='string' ? ref : ref?.character_id ?? ref?.id ?? ref?.name;
        if (typeof key!=='string' || !key.trim()) continue;
        const id=resolveCharacterId(key) || resolveCharacterIdentifier(key);
        const actor=characterMap.get(id);
        if (!actor || !participatingIds.has(id) || spatialIds.has(id) || id===boundPlayerId ||
          actor.present===false || isIncapacitated(actor) ||
          !sameScene(actor.location||oldWorld.location,oldWorld.location,oldWorld.useSceneIds!==false,oldWorld.locationRegistry||[])) continue;
        spatialChanges.push({character_id:id,action:'move',location:clone(world.location),withPlayer:true});
        spatialIds.add(id);
      }
    }
  }
  if(typeof output.world?.timeNote==='string')world.timeNote=output.world.timeNote.slice(0,300);

  // A remote roster entry can move without being named. Only an actual encounter grants
  // same-turn character edits, including when the player walks into its existing location.
  for(const id of rosterIds){
    const c=characterMap.get(id);
    const move=spatialChanges.find(m=>m.character_id===id);
    if(c && c.present!==false && sameScene(move?.location||c.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]))
      allowedStateUpdateIds.add(id);
  }
  const relationParticipants = new Set(participatingIds);
  for (const id of arrivalIds) {
    const actor = characterMap.get(id);
    const move = spatialChanges.find(item=>item.character_id===id);
    if (actor && actor.present!==false && sameScene(move?.location||actor.location,world.location,world.useSceneIds!==false,world.locationRegistry||[])) {
      relationParticipants.add(id);
    }
  }
  const temporaryKeys=new Set(['behavior','expression','expressionKey','psychology','pose','holdingItem','effects','scheduleExceptions','location']);
  const variableKeys=new Set(['hairStyle','clothing','attitude','relationship','intimacy','socialIdentity','residentLocation','effects','sceneActivity']);
  const provenanceByChange=new Map();
  for(const change of proposed){
    const characterId=String(change.id||'');
    if(!characterMap.has(characterId)||!allowedStateUpdateIds.has(characterId)) continue;
    change.temporary=turnFields({expression:change.expression,expressionKey:change.expressionKey,
      ...change.profile,...change.temporary},temporaryKeys);
    const face=change.temporary;
    if (Object.hasOwn(face,'expression') || Object.hasOwn(face,'expressionKey')) {
      const locks=effectiveCharacterFieldLocks(characterMap.get(characterId),intent.branch_id);
      if (locks['temporary.expression']?.locked) {
        delete face.expression;
        delete face.expressionKey;
      } else {
        const description=describeExpression(face);
        if (description) face.expression=description;
        else if (face.expression) delete face.expression;
        if (locks['temporary.expressionKey']?.locked) delete face.expressionKey;
      }
    }
    delete change.profile;
    const relationship=relationshipPatch(change,characterMap.get(characterId));
    change.variable=turnFields(change.variable,variableKeys);
    delete change.variable.relationship;
    change.nextRelationship=relationship;
    const changesPlayer = characterId === boundPlayerId;
    if(changesPlayer && playerLocks.has('behavior')) delete change.temporary.behavior;
    if(change.temporary.pose) {
      change.temporary.pose=turnPose(change.temporary.pose,changesPlayer ? playerLocks : null);
      if(!Object.keys(change.temporary.pose).length) delete change.temporary.pose;
    }
    for(const group of [change.variable,change.temporary]) {
      for (const key of ['effects','scheduleExceptions']) {
        if (!Array.isArray(group[key])) delete group[key];
        else group[key]=group[key].filter(item=>item && typeof item==='object'&&!Array.isArray(item));
      }
    }
    if(change.memoryAdditions!=null)change.memoryAdditions=memoryLines(change.memoryAdditions,4);
    if(change.developmentAdditions!=null&&!Array.isArray(change.developmentAdditions))change.developmentAdditions=[];
    if((change.developmentAdditions||[]).length>2)change.developmentAdditions=change.developmentAdditions.slice(0,2);
    // Relationship numbers are merged independently from appearance and behavior below.
    if (Object.hasOwn(change,'intimacyDelta')) delete change.variable.intimacy;
    // A direct model patch sometimes identifies the partner by ID alone.
    // Only resolve new rows; keep supplied names and all counts as written.
    else if (Array.isArray(change.variable.intimacy?.partnerCounts)) {
      const bound = String(world.player?.character_id || '');
      for (const row of change.variable.intimacy.partnerCounts) {
        if (!row || String(row.name || '').trim()) continue;
        const supplied = [row.partnerId, row.partner_id, row.characterId, row.character_id, row.id]
          .find(value => typeof value === 'string' && value.trim());
        if (!supplied) continue;
        const ref = resolveCharacterIdentifier(supplied);
        const player = ref === 'player' && !characterMap.has(ref);
        const id = player ? bound : ref;
        if (id === characterId) continue;
        const peer = characterMap.get(id);
        const name = player && !bound ? world.player?.name
          : id && (id === bound || relationParticipants.has(id)) ? peer?.fixed?.name || peer?.name : '';
        if (typeof name === 'string' && name.trim()) row.name = name.trim();
      }
    }
    optionalTurnValue(()=>prepareIntimacyDelta(change,characterMap.get(characterId),world,intent,relationParticipants,characterMap,resolveCharacterIdentifier));
    if(Object.hasOwn(change.variable,'clothing')){
      const clothingPatch=turnWardrobe(change.variable.clothing);
      const char = characterMap.get(characterId);
      const explicitLocks = effectiveCharacterFieldLocks(char, intent.branch_id);
      const lockedLayers = Object.entries(explicitLocks)
        .filter(([path, lock]) => lock && lock.locked && path.startsWith('variable.clothing.'))
        .map(([path]) => path.slice('variable.clothing.'.length));
      const { updatedClothing, changedLayers, lockedAttempts } = applyClothingLayerUpdate(
        char.variable?.clothing || {},
        clothingPatch,
        lockedLayers
      );
      if (lockedAttempts?.length) {
        intent.locked_clothing_attempts = intent.locked_clothing_attempts || [];
        intent.locked_clothing_attempts.push({
          character_id: characterId,
          name: String(char.fixed?.name || char.name || '角色'),
          attempts: lockedAttempts
        });
      }
      const filteredPatch = {};
      for (const layer of changedLayers) {
        filteredPatch[layer] = updatedClothing[layer];
      }
      change.variable.clothing = filteredPatch;
    }
    const provenance=optionalTurnValue(()=>fieldProvenanceFor(change,intent));
    if(!provenance) continue;
    provenanceByChange.set(change,provenance);
    changes.push(change);
  }
  // A new arrival with no independent location belongs to the resulting scene.
  for(const c of enteringHere)c.location=clone(world.location);
  const playerClothing=turnWardrobe(player.clothing);
  for (const layer of Object.keys(playerClothing)) if (playerLocks.has(`clothing.${layer}`)) delete playerClothing[layer];
  if(Object.keys(playerClothing).length)world.player.clothing={...world.player.clothing,...playerClothing};
  if(boundPlayerId){
    const bound=boundPlayer;
    if(!bound)throw new HttpError(409,'player_binding_invalid','已绑定的玩家角色不在名册中；回合没有提交。');
    const observationCursor=committedTurnPoint(state,intent);
    const applied=applyCharacterStatePatch(bound,{...(Object.keys(playerPatch).length?{temporary:playerPatch}:{}),...(Object.keys(playerClothing).length?{variable:{clothing:playerClothing}}:{})},{knownFrom:observationCursor,branchId:intent.branch_id,observedRevisionId:intent.observed_revision_id,origin:'turn',certainty:'legacy_unverified'});
    if(!applied.valid)throw new HttpError(422,'player_binding_state_invalid','绑定角色的玩家状态补丁无效。');
    if(arrival){
      bound.location=clone(world.location);
      bound.temporary||={};
      bound.temporary.location=clone(world.location);
    }
    bound.sceneParticipation={mode:'local'};
  }
  if (output.sceneProgression && Object.keys(output.sceneProgression).length) {
  const sceneProgression=output.sceneProgression;
  for(const key of ['title','summary','goal','tension'])if(typeof sceneProgression[key]!=='string')delete sceneProgression[key];
  world.scene=world.scene&&typeof world.scene==='object'?world.scene:{id:`scene_${randomUUID()}`,title:intent.source_scene?.label||state.cursor.chapter_title||'当前场景',summary:'',goal:'',tension:'',phase:'active'};
  const scenePatch={title:String(sceneProgression.title??world.scene.title??'当前场景').slice(0,160),summary:String(sceneProgression.summary??world.scene.summary??'').slice(0,1200),goal:String(sceneProgression.goal??world.scene.goal??'').slice(0,500),tension:String(sceneProgression.tension??world.scene.tension??'').slice(0,500)};
  if(sceneProgression.action==='transition'){
    const previousScene=clone(world.scene);
    world.roleplaySceneHistory=Array.isArray(world.roleplaySceneHistory)?world.roleplaySceneHistory:[];
    world.roleplaySceneHistory.push({...previousScene,completedTurn:(Number(world.turn)||0)+1});
    world.scene={id:`scene_${randomUUID()}`,...scenePatch,phase:'active',source_scene_id:intent.source_scene?.id||world.scene.source_scene_id||''};
  }else{
    world.scene={...world.scene,...scenePatch};
    if(sceneProgression.action==='complete')world.scene.phase='complete';
    if(sceneProgression.action==='continue')world.scene.phase='active';
    if(sceneProgression.action==='complete')world.scene.completedTurn=(Number(world.turn)||0)+1;
  }
  }
  for(const change of validEventChanges){
    const event={...eventMap.get(String(change.id))};
    if(change.status!=null)event.status=change.status;
    if(change.progress!=null)event.progress=change.progress;
    if(typeof change.note==='string')event.note=change.note.slice(0,500);
    event.updated_turn=(Number(world.turn)||0)+1;
    world.events=replaceWorldEvent(world.events,String(change.id),event);
  }
  for (const due of dueTimeEvents) {
    const id = String(due.id || due.event_id || '');
    const current = eventMap.get(id);
    if (!current || ['completed', 'failed', 'occurred'].includes(String(current.status || 'available'))) continue;
    const visible = eventEntries(world.events).find(([eventId]) => eventId === id)?.[1];
    if (!visible) continue;
    const updated = { ...visible, status: 'occurred', progress: 1, updated_turn: (Number(world.turn) || 0) + 1,
      note: [String(visible.note || '').trim(), '客观时间节点已到达'].filter(Boolean).join('；').slice(0, 500) };
    world.events=replaceWorldEvent(world.events,id,updated);
  }
  for(const change of changes){
    const character=characterMap.get(String(change.id));
    character.temporary=character.temporary||{};
    character.variable=character.variable||{};
    const profile=change.profile||{};
    const temp={...profile,...(change.temporary||{})};
    const variable={...(change.variable||{})};
    const provenance=provenanceByChange.get(change);
    const observationCursor=committedTurnPoint(state,intent);
    if(change.nextRelationship){
      character.variable.relationship=change.nextRelationship;
      appendCharacterObservation(character,{field:'variable.relationship',value:character.variable.relationship,certainty:'explicit',origin:'turn',evidence_refs:[`player_action:${intent.turn_id}`],known_from:observationCursor,effective_at:{...observationCursor,turn_id:intent.turn_id},branch_id:intent.branch_id,observed_revision_id:intent.observed_revision_id});
    }
    if (Object.hasOwn(variable,'intimacy')) {
      variable.intimacy = intimacyForPlay({ ...(character.variable.intimacy || {}), ...variable.intimacy });
    }
    if(Object.hasOwn(variable,'clothing'))preserveLegacyClothingText(character,intent);
    if(temp.location!=null){
      const movement=spatialChanges.find(row=>row.character_id===character.id);
      const destination=movement?.action==='move' ? movement.location : optionalTurnValue(()=>validateStoryLocation(temp.location,world));
      if(!destination) delete temp.location;
      else {
        temp.location=clone(destination);
        if(participatingIds.has(character.id)) {
          if (!movement) spatialChanges.push({character_id:character.id,action:'move',location:destination});
          else if(movement.action==='stay') Object.assign(movement,{action:'move',location:destination});
        }
        if(!participatingIds.has(character.id)) character.location=clone(destination);
      }
    }
    const statePatch={
      ...(Object.keys(temp).length?{temporary:temp}:{}),
      ...(Object.keys(variable).length?{variable}: {})
    };
    if(Object.keys(statePatch).length){
      const applied=applyCharacterStatePatch(character,statePatch,{knownFrom:observationCursor,branchId:intent.branch_id,observedRevisionId:intent.observed_revision_id,origin:'turn',certainty:'legacy_unverified',fieldProvenance:provenance});
      if(!applied.valid) continue;
    }

    const additions=change.memoryAdditions||[];
    const existing=Array.isArray(character.variable.memories)?character.variable.memories:[];
    const memoryPoint=observationCursor;
    for(const text of additions){
      if(Array.from(text).length>240)continue;
      if(!existing.some((memory)=>String(memory?.text??memory).trim()===text)){
        const memory={id:randomUUID(),text,time:now(),turn_id:intent.turn_id,source_window:intent.window_id,known_from:memoryPoint,effective_at:{...memoryPoint},branch_id:intent.branch_id};
        existing.push(memory);
        appendCharacterObservation(character,{field:'variable.memories',item_id:memory.id,value:memory,certainty:'explicit',origin:'turn',evidence_refs:[`player_action:${intent.turn_id}`],known_from:memoryPoint,effective_at:memory.effective_at,branch_id:intent.branch_id,observed_revision_id:intent.observed_revision_id});
      }
    }
    character.variable.memories=existing;
    for(const item of change.developmentAdditions||[]){
      const kind=String(item?.kind||'');
      const summary=String(item?.summary||'').trim();
      if(!['relationship','identity','goal','capability','outlook'].includes(kind)||!summary||Array.from(summary).length>500)continue;
      const development={id:randomUUID(),kind,summary,effective_at:{...observationCursor,turn_id:intent.turn_id},evidence_ref_ids:[`turn:${intent.turn_id}`],known_from:observationCursor,branch_id:intent.branch_id};
      character.variable.development=Array.isArray(character.variable.development)?character.variable.development:[];
      character.variable.development.push(development);
      appendCharacterObservation(character,{field:'variable.development',item_id:development.id,value:development,certainty:'explicit',origin:'turn',evidence_refs:development.evidence_ref_ids,known_from:observationCursor,effective_at:development.effective_at,branch_id:intent.branch_id,observed_revision_id:intent.observed_revision_id});
    }
  }
  for(const movement of spatialChanges){
    const character=characterMap.get(String(movement.character_id));
    if(movement.action==='move'){
      character.location=clone(movement.location);
      character.temporary ||= {};
      character.temporary.location=clone(movement.location);
      character.sceneParticipation=sameScene(character.location,world.location,world.useSceneIds!==false,world.locationRegistry||[])
        ? {mode:'local'}
        : {mode:'none'};
    }else if(movement.action==='none'){
      character.sceneParticipation={mode:'none'};
      if(character.temporaryNpc&&!character.temporaryNpc.pinned)character.present=false;
    }
  }
  const changesById=new Map(changes.map((change)=>[String(change.id),change]));
  if(player.conditionChanges && !boundPlayerId)world.player.effects=applyConditionChanges(world.player.effects,player.conditionChanges);
  for(const character of world.characters){
    const previous=oldWorld.characters.find((item)=>String(item.id)===String(character.id));
    const patch=changesById.get(String(character.id))||{};
    const conditionChanges=character.id===boundPlayerId?{...patch.conditionChanges,...player.conditionChanges}:patch.conditionChanges;
    if(!previous&&!conditionChanges)continue;
    const fromLoc=previous?.location||oldWorld.location;
    const toLoc=character.location||world.location;
    character.temporary=character.temporary||{};
    character.variable=character.variable||{};
    const currentEffects=applyEffectLifecycle(previous?.temporary?.effects||character.temporary.effects,patch.temporary?.effects||[],{fromLoc,toLoc,idFactory:()=>randomUUID()});
    character.temporary.effects=applyConditionChanges(currentEffects,conditionChanges);
    for(const effect of character.temporary.effects){
      if(!effect.condition||sameValue(currentEffects.find(row=>row.id===effect.id),effect))continue;
      const knownFrom=committedTurnPoint(state,intent);
      appendCharacterObservation(character,{field:'temporary.effects',item_id:effect.id,value:effect,certainty:'explicit',origin:'turn',evidence_refs:[`player_action:${intent.turn_id}`],known_from:knownFrom,effective_at:knownFrom,branch_id:intent.branch_id,observed_revision_id:intent.observed_revision_id});
    }
    character.variable.effects=applyEffectLifecycle(previous?.variable?.effects||character.variable.effects,patch.variable?.effects||[],{fromLoc,toLoc,idFactory:()=>randomUUID()});
  }
  const playerMoved=!sameScene(oldWorld.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]);
  if(playerMoved){
    world.sceneHistory=Array.isArray(world.sceneHistory)?world.sceneHistory:[];
    world.sceneHistory.push({location:clone(world.location),turn:Number(world.turn||0)+1,time:world.time||'',source:'turn'});
  }
  world=updateSceneActivity(oldWorld,world,{characterChanges:changes});
  const scheduled=evaluatePresenceSchedule(world,spatialChanges.filter((item)=>item.action==='move').map((item)=>String(item.character_id)));
  world=scheduled.world;
  for(const id of arrivalIds){
    const character=world.characters.find(c=>String(c.id)===id);
    const arrived=character&&character.present!==false&&sameScene(character.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]);
    if(!arrived){
      // 异地未相遇角色不应在当前场景发言，安全剔除其回复，避免画面穿帮与阻断用户提交
      for(let index=validReplies.length-1;index>=0;index--){
        if(String(validReplies[index].id)===id)validReplies.splice(index,1);
      }
    }
  }
  if(world.character_policy==='rumu-runtime-v2')synchronizeStoryLocations(world);
  const stamp=now();
  world.turn=(Number(world.turn)||0)+1;
  settlePlayerSituation(oldWorld,world,output,spatialChanges,playerMoved,playerLocks);
  const actionStoryTime=snapshotStoryTime(oldWorld);
  const resultStoryTime=snapshotStoryTime(world);
  world.messages.push({id:randomUUID(),role:'user',type:'action',content:intent.action,turn_id:intent.turn_id,timestamp:stamp,story_time:actionStoryTime});
  const attemptIds=Array.isArray(attemptId)?attemptId:attemptId?[String(attemptId)]:[];
  world.messages.push({id:randomUUID(),role:'assistant',type:'narrative',content:narrative,turn_id:intent.turn_id,timestamp:stamp,story_time:resultStoryTime,...(usage?{usage,model,purpose:'story_turn',...(usage.provider?{provider:usage.provider}:{}),...(attemptIds.length?{attempt_id:attemptIds.at(-1)}:{})}: {})});
  for(const reply of validReplies){
    const character=world.characters.find(item=>String(item.id)===String(reply.id));
    if(isIncapacitated(character)&&isIncapacitated(oldWorld.characters.find(item=>String(item.id)===String(reply.id))))continue;
    const displayName = reply.displayName || String(character?.fixed?.name||character?.name||'路人');
    world.messages.push({id:randomUUID(),role:'assistant',type:'reply',character_id:String(reply.id),speaker_id:String(reply.id),display_name:displayName,content:reply.text,turn_id:intent.turn_id,timestamp:stamp,story_time:resultStoryTime});
  }
  // Omitted means no change. Do not turn a suggestion or a rejected action
  // containing a keyword into a permanent record of an entire conversation.
  const worldAdditions = memoryLines(output.worldMemoryAdditions ?? output.world?.memoryAdditions, 8);
  for (const text of worldAdditions) {
    const value = Array.from(text).slice(0,1200).join('');
    if (!Array.isArray(world.memories)) world.memories = memoryEntries(world.memories);
    if (world.memories.some(item => String(item?.text ?? item).trim() === value)) continue;
    world.memories.push({ id:randomUUID(), text:value, origin:'turn', turn_id:intent.turn_id,
      branch_id:intent.branch_id, known_from:committedTurnPoint(state,intent) });
  }
  if(intent.character_policy==='rumu-runtime-v2'){
    for(const id of intent.refresh_character_ids||[]){const character=world.characters.find((item)=>String(item.id)===id);if(character)character.extra={...character.extra,chuanshu:{...character.extra?.chuanshu,last_dynamic_refresh_turn:world.turn}};}
  }
  ageTemporaryNpcs(world,oldWorld,intent,validReplies);
  // Earlier revisions and dialogue retain their original speaker.
  retireExtras(world);
  rememberPlaces(world,{previous:oldWorld,advance:true,output:arrival
    ? {...output,world:{...output.world,location:{path:world.location.path,description:arrival.description}}}
    : output,references:locationReferences});
  const stateChanges=summarizeCharacterChanges(oldWorld,world,intent);
  if(!boundPlayerId&&!sameValue(oldWorld.player?.effects,world.player?.effects))stateChanges.push({character_id:'player',display_name:world.player?.name||'玩家',path:'player.effects',before:clone(oldWorld.player?.effects||[]),after:clone(world.player?.effects||[]),turn_id:intent.turn_id});
  if(stateChanges.length)world.messages.push({id:randomUUID(),role:'system',type:'state_changes',turn_id:intent.turn_id,timestamp:stamp,state_changes:stateChanges,content:`本轮角色状态变化 ${stateChanges.length} 项。`});
  if (intent.locked_clothing_attempts?.length) {
    const layerLabels = { underwear: '内衣', underpants: '内裤', top: '上装', bottom: '下装', outerwear: '外套', socks: '袜子', shoes: '鞋', other: '其他' };
    for (const item of intent.locked_clothing_attempts) {
      const layersText = item.attempts.map((a) => layerLabels[a.layer] || a.layer).join('、');
      world.messages.push({
        id: randomUUID(),
        role: 'system',
        type: 'notice',
        notice_type: 'clothing_locked',
        turn_id: intent.turn_id,
        timestamp: stamp,
        content: `角色“${item.name}”的衣装字段（${layersText}）已由用户锁定，模型尝试的变动未应用。`
      });
    }
  }
  if(attemptIds.length)world.messages.push({id:randomUUID(),role:'system',type:'turn_receipt',turn_id:intent.turn_id,timestamp:stamp,call_info:{attempt_ids:attemptIds}});
  return world;
}

function reportedSituation(output) {
  return [output.playerSituation?.text,output.playerSituation,output.player?.situation]
    .find(value=>typeof value==='string' && value.trim()!=='=')?.trim();
}

// Prefer the model's explicit list (including an empty one). If only the completed
// situation is present, accept a named travelling party, never everyone at the venue.
function arrivalParty(output, before, nameToId, destination) {
  const explicit=output.playerSituation?.withPlayer ?? output.world?.withPlayer ?? output.player?.withPlayer;
  if (explicit != null) return Array.isArray(explicit) ? explicit : [];
  const text=reportedSituation(output);
  if (!text || text===before.player?.situation || text.length>500) return [];
  const playerName=before.characters.find(c=>c.id===before.player?.character_id)?.fixed?.name || before.player?.name || '';
  const line=playerName && text.startsWith(playerName) ? text.slice(playerName.length) : text;
  const party=/^(?:我|你|玩家)?(?:与|和|跟|带着|、)([^。；，？！]{1,100}?)(?:一起|一同|一块|共同)?(走出|走进|走到|出了|抵达|到达|来到|进入|站在|回到|同行|离开|在)/u.exec(line);
  if (!party) return [];
  if (party[2]==='在') {
    const place=destination?.path?.at(-1);
    if (!place || !line.slice(party[0].length).startsWith(place)) return [];
  }
  const names=party[1].split('、').flatMap(part=>nameToId.has(part.trim()) ? [part] : part.split(/[和与]/u));
  const ids=names.map(name=>nameToId.get(name.trim()));
  return ids.every(Boolean) ? ids : [];
}

// Changes to the scene or roster can invalidate a stale line when a model omits the field.
// Do not infer travel from dialogue, a planned destination or a bystander's presence.
function settlePlayerSituation(before, world, output, moves, playerMoved, locks) {
  if (locks.has('situation')) return;
  const prior = before.player?.situation || '';
  const returned = reportedSituation(output);
  if (typeof returned === 'string' && returned !== prior) {
    world.player.situation = Array.from(returned).slice(0,500).join('');
    return;
  }
  if (!prior) return;
  const from = before.location?.path?.at(-1);
  const destination = world.location?.path || [];
  const leftPlace = playerMoved && from && prior.includes(from) && !destination.includes(from);
  const together = [];
  let parted = false;
  for (const move of moves) {
    const actor = before.characters.find(c=>String(c.id)===String(move.character_id));
    const name = actor?.fixed?.name || actor?.name;
    if (!name || !sameScene(actor.location || before.location, before.location, before.useSceneIds!==false, before.locationRegistry||[])) continue;
    const same = move.action==='move' && sameScene(move.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]);
    if (same && playerMoved && (move.withPlayer===true || move.followPlayer===true)) together.push(name);
    if (prior.includes(name) && (move.action==='none' || (move.action==='move' && !same))) parted=true;
  }
  if (!leftPlace && !parted && !together.length) return;
  const bound=world.characters.find(c=>String(c.id)===String(world.player.character_id || ''));
  const who=bound?.fixed?.name || world.player.name || '玩家';
  world.player.situation = together.length
    ? Array.from(who+'与'+together.join('、')+'同行'+(destination.length?'，已到'+destination.at(-1):'')+'。').slice(0,500).join('')
    : '';
}

// A reminder for an upcoming change of period, never a programmatic cursor limit.
// Only match at a sentence boundary with unfinished material before the shift.
function nextSourcePeriod(source, action) {
  if (/快进|跳过|转场|过夜|一觉|睡到|天亮|清晨|翌日|次日|第二天|隔天|日后|年后|(?:小时|天|日|周|个月|年)(?:以|之)?后/u.test(action)) return '';
  const period = /[。！？\n”」』]\s*((?:翌日|次日|第二天|隔天|翌晨|次晨)(?:清晨|一早|早上|上午|中午|下午|晚上)?|[几数一二三四五六七八九十百\d]+(?:小时|天|日|周|个月|年)(?:以|之)?后)/u.exec(source);
  if (!period) return null;
  const prefix=Array.from(source.slice(0,period.index+1).trim());
  return prefix.length>=6 ? {label:period[1],tail:prefix.slice(-14).join('')} : null;
}

function playerSituation(value) {
  if (typeof value !== 'string' || Array.from(value).length > 500) {
    throw new HttpError(400,'player_situation_invalid','玩家当前情境请填写 500 字以内的文字，留空即可清除。');
  }
  return value.trim();
}

// A checkpoint is a fork of the selected snapshot, including its recorded
// knowledge. Rebind only items owned by that snapshot. Never copy anything
// from a later head or from a different, unrelated branch.
function bindSnapshotBranch(snapshot, branch) {
  const previous = snapshot.branch_id;
  snapshot.branch_id = branch;
  if (!previous || previous === branch) return;
  const rebind = row => {
    if (row?.branch_id === previous) row.branch_id = branch;
  };
  const items = list => Array.isArray(list) ? list : [];
  for (const memory of Object.values(snapshot.world?.memories || {})) rebind(memory);
  for (const c of items(snapshot.world?.characters)) {
    for (const item of items(c.variable?.memories)) rebind(item);
    for (const item of items(c.variable?.development)) rebind(item);
    for (const group of [c.character_state, c.extra?.chuanshu?.character_state]) {
      for (const observation of items(group?.observations)) {
        if (observation?.branch_id !== previous) continue;
        rebind(observation);
        if (observation.field === 'variable.memories' || observation.field === 'variable.development') {
          rebind(observation.value);
        }
      }
    }
  }
}

export class StoryService {
  constructor({db,blobs,jobs,provider,connections,library,cards=null,prefetch=null}) { Object.assign(this,{db,blobs,jobs,provider,connections,library,cards,prefetch}); }

  async #documentChapter(ownerId,documentId,sourceRevision,chapterIndex) {
    const document=await this.library.getDocument(ownerId,documentId);
    const chapter=await this.db.get('SELECT * FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index=?',[documentId,sourceRevision,chapterIndex]);
    if(!chapter)throw new HttpError(404,'chapter_not_found','故事章节不存在。');
    chapter.text=(await this.blobs.get(chapter.blob_hash)).toString('utf8');
    return {document,chapter};
  }

  async create(ownerId,payload) {
    if(payload.world!=null&&(!payload.world||typeof payload.world!=='object'||Array.isArray(payload.world)))throw new HttpError(400,'world_invalid','world 必须是 JSON 对象。');
    if(Buffer.byteLength(JSON.stringify(payload.world||{}))>4*1024*1024)throw new HttpError(413,'world_too_large','世界初始资料不能超过 4 MiB。');
    const workspace=await this.library.getWorkspace(ownerId,payload.workspace_id);
    const document=await this.library.getDocument(ownerId,payload.document_id);
    const attached=await this.db.get('SELECT 1 AS ok FROM workspace_documents WHERE workspace_id=? AND document_id=?',[workspace.id,document.id]);
    if(!attached)throw new HttpError(422,'document_not_attached','请先将作品加入当前工作区。');
    const sourceVersion=await this.db.get('SELECT * FROM source_versions WHERE document_id=? AND revision=?',[document.id,document.source_revision]);
    if(!sourceVersion)throw new HttpError(422,'source_version_missing','原文版本未就绪，不能开始故事。');
    const chapters=await this.db.all('SELECT id,chapter_index,title FROM chapters WHERE document_id=? AND source_revision=? ORDER BY chapter_index',[document.id,document.source_revision]);
    if(!chapters.length)throw new HttpError(422,'source_empty','原文没有可用章节。');
    const startIndex=Number(payload.start_chapter_index??0);
    if(!Number.isSafeInteger(startIndex)||startIndex<0||startIndex>=chapters.length)throw new HttpError(400,'chapter_index_invalid','起始章节不存在。');
    const sessionId=randomUUID();
    const branchId='main';
    const {chapter}=await this.#documentChapter(ownerId,document.id,document.source_revision,startIndex);
    const advanceMode = (payload.advance_mode ?? payload.advance_policy ?? (payload.step_mode==='codepoints'?'codepoints':'auto'));
    if (!['auto','codepoints'].includes(advanceMode)) throw new HttpError(400,'advance_policy_invalid','新故事请选择按步长或按码点推进。');
    const modelWindow = Number(payload.model_source_window_chars ?? DEFAULT_MODEL_SOURCE_WINDOW_CHARS);
    if (!Number.isSafeInteger(modelWindow) || modelWindow<50 || modelWindow>20000) {
      throw new HttpError(400,'model_source_window_size_invalid','模型原文窗口必须在 50 到 20,000 个码点之间。');
    }
    const stepMode = payload.step_mode === 'paragraphs' ? 'paragraphs' : 'chars';
    const advanceParagraphs = Math.max(1, Math.min(50, Math.trunc(Number(payload.advance_paragraphs) || 1)));
    const sourceWindowChars = Number(payload.source_window_chars ?? payload.advance_chars ?? DEFAULT_SOURCE_WINDOW_CHARS);
    if (!Number.isSafeInteger(sourceWindowChars) || sourceWindowChars < 50 || sourceWindowChars > 20000) {
      throw new HttpError(400, 'source_window_size_invalid', '每轮原文窗口长度必须在 50 到 20,000 个码点之间。');
    }
    const openingWindow = createWindow(chapter, document, 0, { step_mode: stepMode, advance_chars: sourceWindowChars, advance_paragraphs: advanceParagraphs });
    const rawLoc = payload.world?.location || payload.location || payload.initial_location;
    let defaultLocationPath = ['开篇场景'];
    if (openingWindow.scene_label && openingWindow.scene_label !== chapter.title) {
      defaultLocationPath = [openingWindow.scene_label];
    } else if (chapter.title) {
      const strippedTitle = chapter.title.replace(/^第\s*[0-9零一二三四五六七八九十百千万]+\s*章[，,：:\s]*/u, '').trim();
      defaultLocationPath = [strippedTitle || chapter.title];
    }
    const resolvedInitialLoc = rawLoc ? (typeof rawLoc === 'string' ? { path: [rawLoc.trim()] } : rawLoc) : { path: defaultLocationPath };
    const playerLocation = resolvedInitialLoc?.path?.length ? resolvedInitialLoc : { path: defaultLocationPath };
    const player={id:String(payload.player?.id||'player'),name:String(payload.player?.name||'玩家').slice(0,120),role:String(payload.player?.role||'').slice(0,500),background:String(payload.player?.background||'').slice(0,2000),behavior:'',pose:{upper:'',lower:'',...turnPose(payload.player?.pose)},location:clone(playerLocation),character_id:null};
    const initialClothing=turnWardrobe(payload.player?.clothing);
    if(Object.keys(initialClothing).length)player.clothing=initialClothing;
    if (Object.hasOwn(payload.player || {},'situation')) player.situation=playerSituation(payload.player.situation);
    const pinnedArtifacts={};
    const characters=[];
    if(Array.isArray(payload.artifact_ids)&&payload.artifact_ids.length){
      if(!this.cards)throw new HttpError(503,'card_store_unavailable','角色资料服务暂不可用。');
      if(payload.artifact_ids.length>100)throw new HttpError(400,'character_limit','单个故事最多固定 100 张角色资料。');
      for(const artifactId of [...new Set(payload.artifact_ids.map(String))]){
        const artifact=await this.cards.getArtifact(ownerId,artifactId);
        if(artifact.document_id!==document.id)throw new HttpError(422,'artifact_document_mismatch','角色资料不属于当前作品。');
        if(typeof artifact.logical_key==='string'&&artifact.logical_key.startsWith('chapter:'))throw new HttpError(422,'artifact_not_character','章节资料不能作为角色卡加入故事名册。');
        const validation=validateCard(artifact.data);
        if(!validation.valid)throw new HttpError(422,'artifact_not_character','该资料不符合角色卡结构规范，无法作为角色卡加入故事名册。');
        if(artifact.status==='draft')throw new HttpError(422,'artifact_profile_incomplete','角色模板实例仍是资料草稿；请补全后再加入故事名册。',{artifact_id:artifact.id});
        characters.push(clone(artifact.data));
        pinnedArtifacts[artifact.logical_key]={artifact_id:artifact.id,revision:artifact.revision,fingerprint:artifact.fingerprint};
      }
    }
    if(Array.isArray(payload.characters))characters.push(...payload.characters.map((character)=>{
      if(!character||typeof character!=='object'||!character.id)throw new HttpError(400,'character_invalid','角色必须保留稳定 ID。');
      const idStr=String(character.id||'');
      if(idStr.startsWith('chapter:'))throw new HttpError(422,'character_invalid_format','章节资料不能作为角色卡加入故事名册。');
      const validation=validateCard(character);
      // A character card must be recognized as grouped, flat, or template format, with valid structure
      const isGrouped=character.fixed||character.temporary||character.variable;
      const isFlat=character.profile||(typeof character.name==='string'&&character.role);
      const isTemplate=character.kind==='character';
      if(!validation.valid||(!isGrouped&&!isFlat&&!isTemplate))throw new HttpError(422,'character_invalid_format','角色资料必须符合角色卡结构规范。');
      return clone(character);
    }));
    if(characters.length>100)throw new HttpError(400,'character_limit','单个故事最多加入 100 名角色。');
    const characterIds=new Set();
    for(const character of characters){
      if(!character||typeof character!=='object'||Array.isArray(character)||!String(character.id||'').trim())throw new HttpError(400,'character_invalid','角色必须保留稳定 ID。');
      if(characterIds.has(String(character.id)))throw new HttpError(409,'character_id_conflict','角色 ID 重复。');
      if(character.variable?.possibilities !== undefined) character.variable.possibilities=normalizePossibilities(character.variable.possibilities);
      characterIds.add(String(character.id));
      if(Buffer.byteLength(JSON.stringify(character))>2*1024*1024)throw new HttpError(413,'character_too_large','单张角色资料不能超过 2 MiB。');
    }
    const knownCharacterIds=characters.filter((character)=>String(openingWindow.text).includes(String(character.fixed?.name||character.name||'§§'))).map((character)=>String(character.id));
    const sourceLocatedCharacter=characters.find((character)=>knownCharacterIds.includes(String(character.id))&&characterLocation(character).path.length);
    const initialLocation = rawLoc ? resolvedInitialLoc : (sourceLocatedCharacter ? characterLocation(sourceLocatedCharacter) : { path: defaultLocationPath });
    const memoryConfig = clone(payload.world?.memoryConfig || {});
    if (memoryConfig.auto_compress != null) validateAutoCompressConfig(memoryConfig.auto_compress);
    memoryConfig.auto_compress = normalizeAutoCompressConfig(memoryConfig.auto_compress);
    const world={
      ...clone(payload.world&&typeof payload.world==='object'&&!Array.isArray(payload.world)?payload.world:{}),
      version:1,time:String(payload.world?.time||''),initialTime:String(payload.world?.time||''),title:String(payload.world?.title||document.title),
      background:String(payload.world?.background||''),prompt:String(payload.world?.prompt||''),assistant_settings:{...clone(payload.world?.assistant_settings||{}),max_tokens:payload.world?.assistant_settings?.max_tokens??0},generationStrategy:{...clone(payload.world?.generationStrategy||{}),...normalizeGenerationStrategy(payload.world?.generationStrategy)},
      skills:clone(payload.world?.skills||[]),worldbook:clone(payload.world?.worldbook||[]),useSceneIds:Boolean(payload.world?.useSceneIds),
      location:normalizeLocation(locationValue(initialLocation,{path:defaultLocationPath})),location_initialized:Boolean(rawLoc||sourceLocatedCharacter),sceneHistory:clone(payload.world?.sceneHistory||[]),characters,events:clone(payload.world?.events||{}),decisionCards:clone(payload.world?.decisionCards||[]),eventJumpState:clone(payload.world?.eventJumpState||{}),eventStoryState:clone(payload.world?.eventStoryState||{}),turn:0,messages:[],
      records:clone(payload.world?.records||[]),player,memories:clone(payload.world?.memories||[]),calendar:clone(payload.world?.calendar||{}),locationRegistry:Object.hasOwn(payload.world||{},'locationRegistry')?clone(payload.world.locationRegistry):[],
      spatialLinks:clone(payload.world?.spatialLinks||[]),spatialVersion:1,schedules:clone(payload.world?.schedules||[]),memoryConfig,
      elapsed_minutes:0,timeNote:'',known_character_ids:knownCharacterIds,
      scene:{id:`scene_${randomUUID()}`,title:openingWindow.scene_label||chapter.title,summary:'',goal:'',tension:'',phase:'active',source_scene_id:openingWindow.scene_id},roleplaySceneHistory:[]
    };
    if (Object.hasOwn(world, 'textStyle')) world.textStyle = await normalizeStoryStyle(this.db, ownerId, world.textStyle);
    world.locationRegistry=normalizeStoryLocationRegistry(world.locationRegistry);
    canonicalizeStoryLocationReferences(world);
    if(!validateLocationRegistry(world.locationRegistry).valid)throw new HttpError(422,'location_registry_invalid','初始地点库无效，不能创建故事。');
    if(!validateSpatialLinks(world.spatialLinks,world.locationRegistry).valid)throw new HttpError(422,'spatial_links_invalid','初始空间连接无效，不能创建故事。');
    if(world.locationRegistry.length&&!world.locationRegistry.some((entry)=>sameScene(world.location,entry,world.useSceneIds,world.locationRegistry)))throw new HttpError(422,'initial_location_unknown','初始地点必须能映射到地点库中的记录。');
    world.player.location=clone(world.location);
    world.placeMemory={enabled:world.placeMemory?.enabled!==false,retentionTurns:world.placeMemory?.retentionTurns};
    rememberPlaces(world);
    const state={
      web_schema_version:1,session_id:sessionId,workspace_id:workspace.id,document_id:document.id,source_binding:{document_id:document.id,source_version_id:sourceVersion.id,document_revision:document.source_revision,original_blob_hash:sourceVersion.original_blob_hash,normalizer_version:document.normalizer_version},
      cursor:{chapter_index:startIndex,chapter_title:chapter.title,next_offset:0,chapter_end:false,opening_window:openingWindow,last_consumed_window:null,active_window:openingWindow},
      segment_navigation:{chapters:{},anchor:{chapter_id:chapter.id,source_revision:document.source_revision,branch_id:branchId,chapter_entry_elapsed:0,segment_entry_elapsed:0,current_segment_id:null},triggered:[],receipts:[]},branch_id:branchId,artifact_pins:pinnedArtifacts,settings:{thinking_effort:storyEffort(payload.thinking_effort),advance_mode:advanceMode,model_source_window_chars:modelWindow,step_mode:stepMode,advance_chars:sourceWindowChars,advance_paragraphs:advanceParagraphs,context_budget_tokens:24000,history_turns:5,max_output_tokens:0},settings_revision:1,generation_epoch:0,turn_navigation:{version:1,active_turn_id:null,active_turn_revision_id:null},world
    };
    const revisionId=randomUUID();
    const roleGuards=await this.#appendWorkspaceRoles(ownerId,workspace.id,document.id,world,payload.workspace_roles,branchId,revisionId);
    const stateJson=canonicalJson(state);
    const hash=sha256(stateJson);
    const stamp=now();
    await this.db.batch([
      ...roleGuards,
      {sql:'INSERT INTO sessions(id,owner_id,workspace_id,document_id,source_version_id,current_branch_id,status,generation_epoch,created_at,updated_at) VALUES(?,?,?,?,?,? ,\'active\',0,?,?)',params:[sessionId,ownerId,workspace.id,document.id,sourceVersion.id,branchId,stamp,stamp]},
      {sql:'INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at) VALUES(?,?,?,0,NULL,\'initial\',?,?,?)',params:[revisionId,sessionId,branchId,stateJson,hash,stamp]},
      {sql:'UPDATE sessions SET current_revision_id=? WHERE id=?',params:[revisionId,sessionId]}
    ]).catch(error=>{if(roleGuards.length && error.code==='EXPECT_CHANGES')throw new HttpError(409,'workspace_role_changed','工作区角色已变化，请重新选择。');throw error;});
    const created=await this.db.get('SELECT * FROM sessions WHERE id=?',[sessionId]);
    return this.#project(created,{...state,revision:0,revision_id:revisionId,state_hash:hash});
  }

  async list(ownerId,workspaceId='',summaryOnly=false) {
    if (summaryOnly) {
      const rows=await this.db.all(`SELECT s.id,s.workspace_id,s.document_id,s.status,s.updated_at,r.revision,
        json_extract(r.state_json,'$.world.title') AS title,json_extract(r.state_json,'$.cursor.chapter_title') AS chapter_title
        FROM sessions s JOIN session_revisions r ON r.id=s.current_revision_id
        WHERE s.owner_id=? AND s.deleted_at IS NULL ${workspaceId?'AND s.workspace_id=?':''} ORDER BY s.updated_at DESC`,workspaceId?[ownerId,workspaceId]:[ownerId]);
      return rows.map(({title,chapter_title,...row})=>({...row,state:{world:{title:title||''},cursor:{chapter_title:chapter_title||''}}}));
    }
    const rows=await this.db.all(`SELECT s.*,r.revision,r.canonical_hash FROM sessions s JOIN session_revisions r ON r.id=s.current_revision_id
      WHERE s.owner_id=? AND s.deleted_at IS NULL ${workspaceId?'AND s.workspace_id=?':''} ORDER BY s.updated_at DESC`,workspaceId?[ownerId,workspaceId]:[ownerId]);
    return Promise.all(rows.map(async(row)=>this.get(ownerId,row.id)));
  }

  async listTrash(ownerId,workspaceId='') {
    const rows=await this.db.all(`SELECT s.*,s.deleted_at AS trash_deleted_at,r.revision,r.canonical_hash,r.state_json
      FROM sessions s JOIN session_revisions r ON r.id=s.current_revision_id
      WHERE s.owner_id=? AND s.deleted_at IS NOT NULL ${workspaceId?'AND s.workspace_id=?':''}
      ORDER BY s.deleted_at DESC`,workspaceId?[ownerId,workspaceId]:[ownerId]);
    return rows.map((row)=>{
      const state=JSON.parse(row.state_json);
      const {state_json,...session}=row;
      return {...this.#project(session,{...state,revision:row.revision,revision_id:row.current_revision_id,state_hash:row.canonical_hash}),deleted_at:row.trash_deleted_at};
    });
  }

  async getDerivedMemoryScopes(storyId, branchId, memoryConfig = {}) {
    const autoConfig = normalizeAutoCompressConfig(memoryConfig?.auto_compress);
    try {
      let rows = await this.db.all('SELECT scope_key, source_count, source_hash, summary_json FROM story_memory_derived_cache WHERE story_id=? AND branch_id=?', [storyId, branchId]);
      if (!rows || !rows.length) {
        rows = await this.db.all('SELECT scope_key, source_count, source_hash, summary_json FROM story_auto_memory_compressions WHERE story_id=? AND branch_id=?', [storyId, branchId]).catch(() => []);
      }
      const scopes = {};
      for (const row of rows || []) {
        const scopeKey=String(row.scope_key||'');
        const isWorld=scopeKey==='world';
        if(isWorld&&!autoConfig.world.enabled)continue;
        const isPersonal = scopeKey.startsWith('character:') || scopeKey.startsWith('personal:');
        const personalEnabled = autoConfig.personal.enabled;
        if (isPersonal && !personalEnabled) continue;
        let cache;
        try{cache=JSON.parse(row.summary_json||'null');}catch{continue;}
        const configKey=isWorld?'world':'personal';
        if(!cache||cache.version!==1||!Array.isArray(cache.summary)||typeof cache.config_fingerprint!=='string')continue;
        if(cache.config_fingerprint!==autoCompressConfigFingerprint(autoConfig,configKey))continue;
        scopes[scopeKey] = {
          source_count: row.source_count,
          source_hash: row.source_hash,
          summary: cache.summary,
          config_fingerprint: cache.config_fingerprint,
          derived: true
        };
      }
      return scopes;
    } catch {
      return {};
    }
  }

  // Pre-fix turns stamped memories with the end of the model window. Resolve
  // those items against the original committed revision. Read-only, per owner
  // and save, and never taken from a client-supplied cursor or a draft.
  #committedPoints = new Map();

  async #legacyMemoryPoints(ownerId, sessionId, state) {
    const { world, cursor, branch_id: branch } = state;
    const chapter = cursor?.chapter_index, document = state.source_binding?.document_revision;
    const current = cursor?.next_offset;
    if (!document || !branch || !Number.isSafeInteger(current)) return null;
    const byTurn = new Map();
    const collect = (memories, personal) => {
      if (!Array.isArray(memories)) return;
      for (const m of memories) {
        const point = m?.known_from;
        if (!point || point.basis || point.source_offset != null || !m.id || !m.turn_id ||
            m.branch_id !== branch || point.document_revision !== document ||
            point.chapter_index !== chapter || !Number.isSafeInteger(point.offset) || point.offset <= current) continue;
        if (personal ? (m.source || !m.source_window || point.turn_id !== m.turn_id) : m.origin !== 'turn') continue;
        if (!byTurn.has(m.turn_id)) byTurn.set(m.turn_id, []);
        byTurn.get(m.turn_id).push(m);
      }
    };
    collect(memoryEntries(world.memories), false);
    for (const c of world.characters || []) collect(c.variable?.memories, true);
    if (!byTurn.size) return null;
    const recorded = new Set((world.messages || []).filter(row => row?.type === 'narrative').map(row => row.turn_id));
    const turns = [...byTurn.keys()].filter(turn => recorded.has(turn));
    const key = turn => JSON.stringify([ownerId, sessionId, turn]);
    const missing = turns.filter(turn => !this.#committedPoints.has(key(turn)));
    const points = new Map(turns.map(turn => [turn, this.#committedPoints.get(key(turn))]));
    if (missing.length) {
      const rows = await this.db.all(`SELECT t.turn_id, json_extract(r.state_json, '$.cursor.chapter_index') AS chapter,
        json_extract(r.state_json, '$.cursor.next_offset') AS pos,
        json_extract(r.state_json, '$.source_binding.document_revision') AS doc
        FROM turn_receipts t JOIN session_revisions r ON r.id=t.revision_id AND r.session_id=t.session_id
        WHERE t.owner_id=? AND t.session_id=? AND t.status='committed' AND r.kind IN ('turn_advance','turn_stay')
          AND t.turn_id IN (SELECT value FROM json_each(?))`, [ownerId, sessionId, JSON.stringify(missing)]);
      for (const row of rows) {
        points.set(row.turn_id, row);
        if (this.#committedPoints.size >= 1024) this.#committedPoints.delete(this.#committedPoints.keys().next().value);
        this.#committedPoints.set(key(row.turn_id), row);
      }
    }
    const items = Object.create(null);
    for (const [turn, point] of points) {
      if (!point || point.chapter !== chapter || point.doc !== document ||
          !Number.isSafeInteger(point.pos) || point.pos < 0 || point.pos > current) continue;
      for (const memory of byTurn.get(turn)) {
        items[memory.id] = [turn, memory.known_from.offset, point.pos];
      }
    }
    return Object.keys(items).length ? { branch, document, chapter, items } : null;
  }

  async get(ownerId,id) {
    const session=await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL',[id,ownerId]);
    if(!session)throw new HttpError(404,'story_not_found','故事不存在。');
    const row=await this.db.get('SELECT * FROM session_revisions WHERE id=?',[session.current_revision_id]);
    const state=JSON.parse(row.state_json);
    const derivedScopes = await this.getDerivedMemoryScopes(session.id, session.current_branch_id, state.world?.memoryConfig);
    // Leave the cache available for undo, but never expose deleted instances.
    const currentIds = new Set((state.world?.characters || []).map(actor => String(actor.id)));
    for (const key of Object.keys(derivedScopes)) {
      if (/^(?:character|personal):/.test(key) && !currentIds.has(key.slice(key.indexOf(':') + 1))) delete derivedScopes[key];
    }
    if (Object.keys(derivedScopes).length) {
      state.world.memoryCompression = {
        version: 1,
        scopes: {
          ...(state.world.memoryCompression?.scopes || {}),
          ...derivedScopes
        }
      };
    }
    delete state.transfer_peer_revision_id;
    const story=this.#project(session,{...state,revision:row.revision,revision_id:row.id,state_hash:row.canonical_hash});
    const legacyPoints = await this.#legacyMemoryPoints(ownerId,id,state);
    if (legacyPoints) story.legacy_memory_points = legacyPoints;
    try {
      story.undo_action = undoAction(await logicalUndoHead(this.db,ownerId,session,row));
    } catch (error) {
      // Old imports without a navigation receipt must still open.
      if (error.code !== 'legacy_history_ambiguous') throw error;
    }
    if (row.kind==='undo_turn' || row.kind==='redo_turn') {
      story.can_redo_turn=Boolean((await turnRedoTarget(this.db,ownerId,session,row.kind))?.logical_id);
    }
    return story;
  }

  async getSummary(ownerId,id) {
    const story = await this.get(ownerId,id);
    const messages = Array.isArray(story.state.world?.messages) ? story.state.world.messages : [];
    const summary = clone(story);
    summary.message_count = messages.length;
    summary.last_relationship_changes=latestRelationshipChanges(messages);
    summary.state.world.messages = [];
    return summary;
  }

  async getMessagePage(ownerId,id,{limit=20,before='',includeSummary=false}={}) {
    const pageSize = limit == null || limit === '' ? 20 : Number(limit);
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) {
      throw new HttpError(400,'story_message_limit_invalid','消息页大小必须为 1 到 50 个完整回合。');
    }
    const story = await this.get(ownerId,id);
    const allMessages = Array.isArray(story.state.world?.messages) ? story.state.world.messages : [];
    const source = allMessages.filter((message) => message?.type !== 'assistant_prompt' && message?.type !== 'assistant_response');
    const turns = projectStoryTurns(source).filter((turn) => turn.action || turn.narrative || turn.replies.length || turn.notices.length || turn.usage.length);
    const indicesByTurn=new Map();
    for(const [index,message] of source.entries()){
      const id=storyMessageTurnId(message);
      if(!id)continue;
      if(!indicesByTurn.has(id))indicesByTurn.set(id,[]);
      indicesByTurn.get(id).push(index);
    }
    const descriptors = turns.map((turn) => {
      const indices = turn.turn_id
        ? indicesByTurn.get(turn.turn_id)||[]
        : [Number(turn.legacy_index)];
      const startIndex = indices[0]??-1;
      const messages = indices.filter((index) => index >= 0 && STORY_TRANSCRIPT_TYPES.has(String(source[index]?.type || '')))
        .map((index) => ({ ...source[index], message_index: index }));
      return { turn_id: turn.turn_id, start_index: startIndex, messages };
    }).filter((turn) => turn.start_index >= 0 && turn.messages.length > 0);

    let beforeTurnIndex = descriptors.length;
    if (before) {
      if (String(before).length > 2048) throw new HttpError(400,'story_message_cursor_invalid','消息游标无效。');
      let cursor;
      try { cursor = JSON.parse(Buffer.from(String(before),'base64url').toString('utf8')); } catch { cursor = null; }
      if (!cursor || cursor.version !== 1 || cursor.story_id !== String(id)
        || !Number.isSafeInteger(cursor.before_index) || cursor.before_index < 0 || cursor.before_index >= source.length
        || typeof cursor.boundary_hash !== 'string') {
        throw new HttpError(400,'story_message_cursor_invalid','消息游标无效或不属于当前故事。');
      }
      if (sha256(canonicalJson(source[cursor.before_index])) !== cursor.boundary_hash) {
        throw new HttpError(409,'story_message_cursor_stale','故事历史已分支或变化，请重新打开最新消息。');
      }
      beforeTurnIndex = descriptors.findIndex((turn) => turn.start_index === cursor.before_index);
      if (beforeTurnIndex < 0) throw new HttpError(409,'story_message_cursor_stale','游标对应的回合已不在当前故事分支。');
    }

    const pageStart = Math.max(0,beforeTurnIndex-pageSize);
    const page = descriptors.slice(pageStart,beforeTurnIndex);
    let beforeCursor = null;
    if (pageStart > 0 && page[0]) {
      const boundaryIndex = page[0].start_index;
      beforeCursor = Buffer.from(JSON.stringify({
        version:1,
        story_id:String(id),
        before_index:boundaryIndex,
        boundary_hash:sha256(canonicalJson(source[boundaryIndex]))
      })).toString('base64url');
    }
    const result={
      story_id:String(id),
      story_revision:story.revision,
      messages:page.flatMap((turn) => turn.messages),
      page_turn_count:page.length,
      total_turn_count:descriptors.length,
      message_count:source.length,
      has_older:pageStart > 0,
      before_cursor:beforeCursor
    };
    if(includeSummary){
      const summary=clone(story);
      summary.message_count=allMessages.length;
      summary.last_relationship_changes=latestRelationshipChanges(allMessages);
      summary.state.world.messages=[];
      result.story=summary;
    }
    return result;
  }

  async getAtRevision(ownerId,id,revisionId) {
    const session=await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL',[id,ownerId]);
    if(!session)throw new HttpError(404,'story_not_found','故事不存在。');
    const row=await this.db.get('SELECT * FROM session_revisions WHERE id=? AND session_id=?',[revisionId,id]);
    if(!row)throw new HttpError(404,'story_revision_not_found','故事修订不存在。');
    const state=JSON.parse(row.state_json);
    return this.#project(session,{...state,revision:row.revision,revision_id:row.id,state_hash:row.canonical_hash});
  }

  async restore(ownerId,sessionId,payload={}) {
    const requestId=String(payload.request_id||'').trim();
    if(!requestId||requestId.length>200)throw new HttpError(400,'story_restore_request_id_invalid','恢复存档必须提供 1 到 200 个字符的 request_id。');
    if(!Number.isInteger(payload.base_revision)||payload.base_revision<0)throw new HttpError(400,'story_restore_revision_invalid','恢复存档必须提供非负整数 base_revision。');
    const requestHash=sha256(canonicalJson({action:'restore',base_revision:payload.base_revision}));
    const prior=await this.db.get('SELECT action,request_hash FROM story_lifecycle_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
    if(prior){
      if(prior.action!=='restore'||prior.request_hash!==requestHash)throw new HttpError(409,'story_lifecycle_request_conflict','该 request_id 已用于不同的故事生命周期操作。');
      return this.get(ownerId,sessionId);
    }
    const session=await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NOT NULL',[sessionId,ownerId]);
    if(!session)throw new HttpError(404,'story_trash_not_found','回收站中不存在该故事。');
    const current=await this.db.get('SELECT * FROM session_revisions WHERE id=? AND session_id=?',[session.current_revision_id,sessionId]);
    if(!current)throw new HttpError(404,'story_revision_not_found','故事当前修订不存在。');
    if(payload.base_revision!==Number(current.revision))throw new HttpError(409,'story_revision_conflict','回收站中的故事修订已变化，请刷新后恢复。');
    const stamp=now();
    const restored=JSON.parse(current.state_json);
    const revisionId=randomUUID();
    restored.revision=Number(current.revision)+1;
    restored.generation_epoch=Number(session.generation_epoch||0)+1;
    const stateJson=canonicalJson(stripDerivedMemoryScopes(restored));
    const stateHash=sha256(stateJson);
    try {
      await this.db.batch([
        {sql:`INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at)
          SELECT ?,?,?,?,?, 'story_restore',?,?,?
          WHERE EXISTS(SELECT 1 FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NOT NULL AND current_revision_id=? AND generation_epoch=?)`,
          params:[revisionId,sessionId,session.current_branch_id,restored.revision,session.current_revision_id,stateJson,stateHash,stamp,sessionId,ownerId,session.current_revision_id,session.generation_epoch],expectChanges:1},
        {sql:"UPDATE sessions SET status='active',deleted_at=NULL,updated_at=?,current_revision_id=?,generation_epoch=? WHERE id=? AND owner_id=? AND deleted_at IS NOT NULL AND current_revision_id=? AND generation_epoch=?",params:[stamp,revisionId,restored.generation_epoch,sessionId,ownerId,session.current_revision_id,session.generation_epoch],expectChanges:1},
        {sql:'INSERT INTO story_lifecycle_receipts(owner_id,story_id,request_id,action,request_hash,created_at) VALUES(?,?,?,\'restore\',?,?)',params:[ownerId,sessionId,requestId,requestHash,stamp],expectChanges:1},
      ]);
    } catch(error) {
      const raced=await this.db.get('SELECT action,request_hash FROM story_lifecycle_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
      if(raced){
        if(raced.action!=='restore'||raced.request_hash!==requestHash)throw new HttpError(409,'story_lifecycle_request_conflict','该 request_id 已用于不同的故事生命周期操作。');
        return this.get(ownerId,sessionId);
      }
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'story_restore_conflict','故事已被其他操作恢复或更新。');
      throw error;
    }
    return this.get(ownerId,sessionId);
  }

  async timeline(ownerId,id) {
    const session=await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL',[id,ownerId]);
    if(!session)throw new HttpError(404,'story_not_found','故事不存在。');
    const rows=await this.db.all('SELECT id,branch_id,revision,parent_revision_id,kind,created_at,state_json FROM session_revisions WHERE session_id=? ORDER BY revision DESC',[id]);
    const byId=new Map(rows.map((row)=>[row.id,row]));
    const ancestry=new Set();
    let currentId=session.current_revision_id;
    while(currentId&&!ancestry.has(currentId)){
      ancestry.add(currentId);
      currentId=byId.get(currentId)?.parent_revision_id||null;
    }
    return rows.map((row)=>{
      const snapshot=JSON.parse(row.state_json);
      const world=snapshot.world||{};
      const characters=Array.isArray(world.characters)?world.characters:[];
      return {
        revision_id:row.id,revision:Number(row.revision),branch_id:row.branch_id,parent_revision_id:row.parent_revision_id,
        kind:row.kind,created_at:row.created_at,current_ancestry:ancestry.has(row.id),
        chapter_index:Number(snapshot.cursor?.chapter_index||0),chapter_title:String(snapshot.cursor?.chapter_title||''),
        next_offset:Number(snapshot.cursor?.next_offset||0),time:String(world.time||''),
        elapsed_minutes:Math.max(0,Number(world.elapsed_minutes)||0),turn:Math.max(0,Number(world.turn)||0),
        character_count:characters.length,
        characters:characters.map((character)=>({id:String(character.id||''),name:String(character.fixed?.name||character.name||'角色'),present:character.present!==false,clothing:String(character.variable?.clothing||'')}))
      };
    });
  }

  async appendAssistantMessages(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    const messages=Array.isArray(payload.messages)?payload.messages:[];
    if(!messages.length||messages.length>2000)throw new HttpError(400,'assistant_messages_invalid','助手消息批次必须包含 1 到 2000 条记录。');
    const current=story.state.world.messages||[];
    const known=new Set(current.map((message)=>String(message.id||'')));
    for(const message of current)if(message?.legacy_message_id)known.add(`legacy:${message.legacy_conversation_id}:${message.legacy_message_id}`);
    const additions=[];
    for(const item of messages){
      const id=String(item?.id||'').trim();
      const role=String(item?.role||'');
      const type=String(item?.type||'');
      const content=String(item?.content||'');
      const legacyKey=item?.legacy_message_id?`legacy:${item.legacy_conversation_id}:${item.legacy_message_id}`:'';
      if(!id||id.length>200||!['user','assistant'].includes(role)||!['assistant_prompt','assistant_response'].includes(type)||!content||content.length>100000)throw new HttpError(400,'assistant_message_invalid','助手消息记录字段无效。');
      if(known.has(id)||legacyKey&&known.has(legacyKey))continue;
      const message={id,role,type,content,timestamp:String(item.timestamp||now())};
      if(item.thread_id!=null)message.thread_id=String(item.thread_id).slice(0,200);
      if(item.request_id)message.request_id=String(item.request_id).slice(0,200);
      if(item.source_revision!=null)message.source_revision=Number(item.source_revision);
      if(item.context_revision!=null)message.context_revision=Number(item.context_revision);
      if(item.metadata&&typeof item.metadata==='object'&&!Array.isArray(item.metadata))message.metadata=clone(item.metadata);
      if(item.legacy_conversation_id)message.legacy_conversation_id=String(item.legacy_conversation_id).slice(0,200);
      if(item.legacy_message_id)message.legacy_message_id=String(item.legacy_message_id).slice(0,200);
      additions.push(message);known.add(id);if(legacyKey)known.add(legacyKey);
    }
    if(!additions.length)return story;
    if(Number(payload.base_revision)!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再保存助手消息。');
    if(Buffer.byteLength(JSON.stringify(additions))>2*1024*1024)throw new HttpError(413,'assistant_messages_too_large','助手消息批次不能超过 2 MiB。');
    const next=clone(story.state);
    (next.world.messages||=[]).push(...additions);
    next.revision=story.revision+1;
    return this.#saveRevision(ownerId,story,next,'assistant_messages',story.current_branch_id);
  }

  #project(session,state) {
    const legacy = session.legacy_memory_points;
    const includeLegacy = legacy && legacy.branch === session.current_branch_id && legacy.chapter === state.cursor?.chapter_index;
    return {id:session.id,workspace_id:session.workspace_id,document_id:state.source_binding?.document_id||session.document_id,status:session.status,current_revision_id:session.current_revision_id,current_branch_id:session.current_branch_id,revision:state.revision,revision_id:state.revision_id,state_hash:state.state_hash,updated_at:session.updated_at,state,
      ...(includeLegacy ? { legacy_memory_points: legacy } : {})};
  }

  async queueTurn(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    const state=story.state;
    const base=Number(payload.base_revision);
    if(!Number.isSafeInteger(base)||base<0)throw new HttpError(400,'story_revision_invalid','base_revision 无效。');
    const action=String(payload.action||'').trim();
    if(!action||action.length>10000)throw new HttpError(400,'action_invalid','行动不能为空且不能超过 10000 个字符。');
    const turnId=String(payload.turn_id||'').trim();
    if(!turnId||turnId.length>160)throw new HttpError(400,'turn_id_invalid','turn_id 无效。');
    const requestedPolicy = payload.advance_policy == null
      ? (payload.advance === false ? 'stay' : payload.advance == null && state.settings?.advance_mode==='codepoints' ? 'codepoints' : 'advance')
      : String(payload.advance_policy);
    if (!['auto', 'advance', 'stay', 'codepoints'].includes(requestedPolicy)) throw new HttpError(400, 'advance_policy_invalid', '原文推进策略必须是 auto、advance、stay 或 codepoints。');
    const advance = requestedPolicy === 'advance';
    const sourceHint=payload.source_hint===true;
    const existingReceipt=await this.db.get('SELECT * FROM turn_receipts WHERE owner_id=? AND session_id=? AND turn_id=?',[ownerId,sessionId,turnId]);
    if(existingReceipt){
      const existingJob=await this.jobs.get(ownerId,existingReceipt.job_id);
      const frozen=existingJob.request;
      const frozenPolicy = frozen.advance_policy || (frozen.advance === false ? 'stay' : 'advance');
      if(frozen.base_revision!==base||frozen.branch_id!==story.current_branch_id||frozen.action!==action||frozenPolicy!==requestedPolicy||Boolean(frozen.source_hint)!==sourceHint)throw new HttpError(409,'turn_id_conflict','同一 turn_id 已用于不同请求。');
      return {job_id:existingJob.id,turn_id:turnId,status:existingJob.status,request_hash:existingReceipt.request_hash};
    }
    if(base!==story.revision||String(payload.branch_id)!==story.current_branch_id)throw new HttpError(409,'story_revision_conflict','故事已经更新，请先刷新并保留当前行动草稿。');
    if(requestedPolicy==='advance'&&state.cursor.chapter_end)throw new HttpError(422,'chapter_end','本章已经读完，请显式进入下一章。');
    const window=this.#windowFor(state,requestedPolicy!=='stay');
    if(!window?.text)throw new HttpError(422,'source_window_empty','当前原文窗口为空。');
    const profile=await this.db.get('SELECT chat_connection_id FROM workspace_ai_profiles WHERE workspace_id=?',[story.workspace_id]);
    const connection=await this.connections.snapshot(ownerId,profile?.chat_connection_id||'','chat');
    const textStyle = await freezeStoryStyle(this.db,ownerId,state.world.textStyle);
    const request={thinking_effort:storyEffort(state.settings?.thinking_effort),...(textStyle ? {style_prompt:textStyle} : {}),instruction_version:(await readStoryInstructions()).version,prompt_snapshot:await this.provider.snapshotPrompts?.(ownerId)||null,session_id:sessionId,turn_id:turnId,action,advance,source_hint:sourceHint,advance_policy:requestedPolicy,window_id:window.window_id,base_revision:base,branch_id:story.current_branch_id,generation_epoch:state.generation_epoch,document_revision:state.source_binding.document_revision,connection_snapshot:connection,workspace_id:story.workspace_id,prompt_version:ROLEPLAY_PROMPT_VERSION,text_state_version:CHARACTER_TEXT_STATE_VERSION};
    const actionHash=sha256(canonicalJson({session_id:sessionId,branch_id:request.branch_id,base_revision:base,action,source_hint:sourceHint,thinking_effort:request.thinking_effort,advance_policy:requestedPolicy,window_id:window.window_id,connection_id:connection.id,connection_revision:connection.revision,instruction_version:request.instruction_version,prompt_version:request.prompt_version,text_state_version:request.text_state_version}));
    const job=await this.jobs.enqueue(ownerId,'story_turn',`story:${sessionId}`,turnId,request,({id,stamp})=>{
      const receipt={receipt_id:randomUUID(),session_id:sessionId,turn_id:turnId,status:'queued',job_id:id,request_hash:actionHash,updated_at:stamp};
      return [{sql:`INSERT OR IGNORE INTO turn_receipts(owner_id,session_id,turn_id,request_hash,status,job_id,receipt_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,params:[ownerId,sessionId,turnId,actionHash,'queued',id,JSON.stringify(receipt),stamp,stamp]}];
    });
    const stored=await this.db.get('SELECT * FROM turn_receipts WHERE owner_id=? AND session_id=? AND turn_id=?',[ownerId,sessionId,turnId]);
    if(stored.request_hash!==actionHash)throw new HttpError(409,'turn_id_conflict','同一 turn_id 已用于另一行动。');
    return {job_id:job.id,turn_id:turnId,status:job.status,request_hash:actionHash};
  }

  #windowFor(state,advance) {
    if(state.cursor.active_window)return state.cursor.active_window;
    if(!advance&&state.cursor.chapter_end)return state.cursor.last_consumed_window||state.cursor.opening_window;
    return state.cursor.last_consumed_window||state.cursor.opening_window;
  }

  async #followingSource(ownerId,story,index) {
    const revision=story.state.source_binding.document_revision;
    const row=await this.db.get('SELECT chapter_index FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index>? AND codepoint_length>0 ORDER BY chapter_index LIMIT 1',[story.document_id,revision,index]);
    if(!row)return null;
    const {chapter,document}=await this.#documentChapter(ownerId,story.document_id,revision,row.chapter_index);
    return {chapter,document:{...document,source_revision:revision,normalizer_version:story.state.source_binding.normalizer_version||document.normalizer_version}};
  }

  #enterSourceChapter(state,story,source,offset=0) {
    const {chapter,document}=source;
    const opening=createWindow(chapter,document,0,state.settings);
    const active=offset?createWindow(chapter,document,offset,state.settings):opening;
    state.cursor={chapter_index:chapter.chapter_index,chapter_title:chapter.title,next_offset:offset,chapter_end:!active,
      opening_window:opening,active_window:active,last_consumed_window:offset?buildSourceWindow({chapter,document,start:0,exactEnd:offset}):null};
    const elapsed=Number(state.world.elapsed_minutes)||0;
    state.segment_navigation={...(state.segment_navigation||{}),anchor:{chapter_id:chapter.id,source_revision:state.source_binding.document_revision,branch_id:story.current_branch_id,chapter_entry_elapsed:elapsed,segment_entry_elapsed:elapsed,current_segment_id:null}};
  }

  async sourceContext(ownerId,story,policy='auto',{window=this.#windowFor(story.state,false),chapter,document,authorView=false,resumed=false}={}) {
    const limit = Number(story.state.settings?.model_source_window_chars) || DEFAULT_MODEL_SOURCE_WINDOW_CHARS;
    const advanced = policy==='codepoints';
    if(advanced && authorView && story.state.cursor.chapter_end){
      const following=await this.#followingSource(ownerId,story,story.state.cursor.chapter_index);
      if(following){
        ({chapter,document}=following);
        window=createWindow(chapter,document,0,story.state.settings);
      }
    }
    const range = window?.consumption_range;
    if (range && (advanced || range.end-range.start>limit)) {
      if (!chapter || !document) ({chapter,document}=await this.#documentChapter(ownerId,story.document_id,story.state.source_binding.document_revision,range.chapter_index));
      const chapterEnd = Array.from(chapter.text).length;
      const limitEnd = Math.min(chapterEnd,range.start+limit);
      const end = advanced ? limitEnd : Math.min(range.end,limitEnd);
      if (end!==range.end) window=buildSourceWindow({
        chapter,document:{...document,source_revision:range.document_revision,normalizer_version:range.normalizer_version},start:range.start,exactEnd:end
      });
      if(advanced && end===chapterEnd && !story.state.cursor.chapter_end && !resumed){
        const remaining=limit-(end-range.start);
        if(remaining>0){
          const following=await this.#followingSource(ownerId,story,range.chapter_index);
          if(following){
            const continuation=buildSourceWindow({...following,start:0,exactEnd:Math.min(remaining,following.chapter.codepoint_length)});
            return {window,lookahead:[],continuation,following};
          }
        }
      }
    }
    if (advanced || !window || !this.prefetch?.lookaheadForTurn) return {window,lookahead:[]};
    const current = window.consumption_range;
    const options = {authorView,maxChars:Math.max(0,limit-(current.end-current.start))};
    const lookahead = await this.prefetch.lookaheadForTurn(ownerId,story,window,Number(story.state.settings.lookahead_rounds??2),options);
    return {window,lookahead};
  }

  async executeTurn(job) {
    const executionStartedAt=Date.now();
    const request=job.request;
    const story=await this.get(job.owner_id,request.session_id);
    const state=story.state;
    if(state.revision!==request.base_revision||story.current_branch_id!==request.branch_id||state.generation_epoch!==request.generation_epoch)throw new HttpError(409,'story_revision_conflict','故事在模型请求前已更新；原行动保留为失败任务。');
    let {document,chapter}=await this.#documentChapter(job.owner_id,request.session_id?story.document_id:'',state.source_binding.document_revision,state.cursor.chapter_index);
    const advancePolicy = request.advance_policy || (request.advance === false ? 'stay' : 'advance');
    let window=this.#windowFor(state,advancePolicy!=='stay');
    if(!window||!window.text)throw new HttpError(422,'source_window_empty','当前原文窗口为空。');
    if(request.window_id&&request.window_id!==window.window_id)throw new HttpError(409,'story_window_conflict','当前原文窗口已改变；回合未提交。');
    let resumed=false;
    if(advancePolicy==='codepoints' && state.cursor.chapter_end){
      const following=await this.#followingSource(job.owner_id,story,state.cursor.chapter_index);
      if(following){
        ({chapter,document}=following);
        this.#enterSourceChapter(state,story,following);
        window=state.cursor.active_window;
        resumed=true;
      }
    }
    window=clone(window);
    for (const key of ['author_overview','actor_overview','chapter_route','sentence_cards','character_candidates','facts','events']) delete window[key];
    const sourceContext=await this.sourceContext(job.owner_id,story,advancePolicy,{window,chapter,document,resumed});
    window=sourceContext.window;
    const lookaheadWindows=sourceContext.lookahead;
    const sourceRange=window.consumption_range;
    const targetRevisionId=randomUUID();
    const intent={turn_id:request.turn_id,session_id:request.session_id,branch_id:request.branch_id,base_revision:request.base_revision,base_revision_id:story.current_revision_id,observed_revision_id:targetRevisionId,document_revision:state.source_binding.document_revision,advance:advancePolicy==='advance',advance_policy:advancePolicy,action:request.action,window_id:window.window_id,source_range:sourceRange,source_text:window.text,lookahead_windows:lookaheadWindows,source_scene:{id:window.scene_id||window.window_id,label:window.scene_label||state.cursor.chapter_title},generation_epoch:request.generation_epoch,connection_revision:request.connection_snapshot.revision};
    const continuation=sourceContext.continuation;
    intent.followSource=advancePolicy==='codepoints' && /^(?:请|再)?(?:继续|快进|接着|往下)(?:继续|快进|推进|剧情|故事|发展|演|写|下去|一下|往下|走|吧|[。，！!…\s])*$/u.test(request.action.trim());
    intent.followingText=continuation?.text||'';
    intent.continuation_length=continuation?.consumption_range.end || 0;
    const activeCursor=storyMemoryCursor(story, {chapter_index:sourceRange.chapter_index,active_end:sourceRange.end});
    const runtimePolicy=state.world.character_policy==='rumu-runtime-v2'||(state.world.characters||[]).some((c)=>c?.extra?.chuanshu?.instance_active||c?.extra?.chuanshu?.profile_prepared);
    if(runtimePolicy)synchronizeStoryLocations(state.world);
    intent.character_policy=runtimePolicy?'rumu-runtime-v2':state.world.character_policy;
    intent.is_runtime=runtimePolicy;
    const cast=state.world.characters.filter(c=>inStoryCast(c,state.world));
    intent.characters=cast;
    const recentSignal=(state.world.messages||[]).slice(-6).map((item)=>item.content||'').join('\n');
    const selection=selectCharacterContext({...state.world,characters:cast},{action:request.action,sourceText:window.text,recentText:recentSignal});
    let visible=cast.map((character)=>{
      const sameLocation=sameScene(character.location||state.world.location,state.world.location,state.world.useSceneIds!==false,state.world.locationRegistry);
      if(runtimePolicy){
        const view=clone(character);const historical=projectCharacterAtSource(character,{...activeCursor,document_revision:state.source_binding.document_revision},{audience:'story_reader',requireKnown:false,sourceRevision:state.source_binding.document_revision,branchId:story.current_branch_id});view.variable={...view.variable,memories:historical?.variable?.memories||[],development:historical?.variable?.development||[]};view.context_mode=selection.fullIds.includes(String(character.id))||sameLocation||temporaryInContact(character,state.world)?'full':'silhouette';return view;
      }
      return projectCharacterAtSource(character,{...activeCursor,document_revision:state.source_binding.document_revision},{audience:'actor',sourceText:window.text+'\n'+request.action,knownCharacterIds:state.world.known_character_ids||[],sourceRevision:state.source_binding.document_revision,branchId:story.current_branch_id,sameScene:sameLocation});
    }).filter(Boolean);
    const participants=visible.filter((character)=>runtimePolicy
      ? character.temporaryNpc&&!character.temporaryNpc.pinned ? temporaryInContact(character,state.world)
        : character.present!==false&&sameScene(character.location,state.world.location,state.world.useSceneIds!==false,state.world.locationRegistry)
      :actorEligible({present:character.present,location:character.location,sceneParticipation:character.sceneParticipation,enabled:!character.temporaryNpc||character.temporaryNpc.status==='active',sameScene:sameScene(character.location||state.world.location,state.world.location,state.world.useSceneIds!==false,state.world.locationRegistry)}));
    intent.known_character_ids=runtimePolicy?cast.map((character)=>String(character.id)):visible.map((character)=>character.id);
    intent.participating_character_ids=participants.map((character)=>String(character.id)).filter((id)=>id!==String(state.world.player?.character_id||''));
    intent.arrival_character_ids=runtimePolicy?visible.filter((character)=>character.context_mode==='full'&&character.present!==false&&!intent.participating_character_ids.includes(String(character.id))&&String(character.id)!==String(state.world.player?.character_id||'')).map((character)=>String(character.id)):[];
    const remoteRoster=runtimePolicy?visible.filter(c=>c.context_mode==='silhouette'&&c.present!==false):[];
    for(const c of remoteRoster)c.schedule_exception=Boolean(activeScheduleException(c,state.world.time));
    intent.roster_arrival_ids=remoteRoster.map(c=>String(c.id));
    const refreshInterval=Math.max(1,Number(state.world.character_refresh_interval)||12);
    const periodicRefresh=runtimePolicy&&((Number(state.world.turn)||0)+1)%refreshInterval===0?visible.filter((character)=>character.id!==String(state.world.player?.character_id||'')).map((character)=>String(character.id)):[];
    intent.refresh_character_ids=runtimePolicy?periodicRefresh:[];
    intent.allowed_state_update_ids=[...new Set([...intent.participating_character_ids,...intent.arrival_character_ids,...intent.refresh_character_ids])];
    intent.visible_character_ids=intent.allowed_state_update_ids;
    for(const character of visible){character.can_reply=!isIncapacitated(character)&&intent.participating_character_ids.includes(String(character.id));character.can_reply_on_arrival=!isIncapacitated(character)&&intent.arrival_character_ids.includes(String(character.id));}
    const visibleEvents=eligibleEventsForTurn(state.world.events,activeCursor);
    intent.visible_event_ids=visibleEvents.map((event)=>String(event.id||event.event_id||''));
    const recent=dialogueHistory(state.world.messages||[],state.settings.history_turns??5);
    const contextBudget=Math.max(8000,Math.min(400000,Number(state.settings.context_budget_tokens||24000)*3));
    const built=buildStoryContext({world:state.world,cursor:{...activeCursor,active_window:window},action:request.action,sourceText:window.text,recentHistory:recent,visibleCharacters:visible,visibleEvents,budgetChars:contextBudget,numberPossibilities:true});
    const contextJson=built.serialized;
    const calendar=runtimePolicy?getCalendarInfo(state.world.time,state.world.calendar):null;
    const strategy=normalizeGenerationStrategy(state.world.generationStrategy);
    const stylePrompt = request.style_prompt || '';
    const sourceDetail = stylePrompt ? '详略遵循本档偏好，' : '原作冷叙、调侃或留白的地方保持分寸，原作一笔带过的就收住，';
    const fidelityGuidance={strict:'只陈述当前原文、已提交世界或玩家本轮行动明确支持的事实。禁止补充未提供的光线、风、天气、室内状态、声音、'+(stylePrompt ? '接触行为' : '触感')+'、物件状态、人物动作或心理推断；没有依据的内容直接省略。角色可以表达不确定，但不得编造新线索。',balanced:'优先贴合当前原文；只允许少量不改变既有事实的动作衔接和中性环境补全，不增加新人物、线索或过去经历。',branching:'允许玩家明确行动造成分支和新结果，但不能引用未提供的后文事实；新增线索和人物仍须按当前策略提供依据。'}[strategy.source_fidelity];
    const pacingGuidance={slow:'留出对话与反应空间，少做跳跃式转场。',balanced:'自然推进对话、行动与场景变化。',fast:'压缩过渡，优先推进当前目标和冲突。'}[strategy.pacing];
    const detailGuidance={concise:'叙事简短，突出行动结果和必要对白。',standard:'提供适量环境、行动与对白细节。',detailed:'增加可见的环境、动作和情绪细节，但不添加原文外事实。'}[strategy.response_detail];
    const system = [
      `提示契约版本 ${request.prompt_version || ROLEPLAY_PROMPT_VERSION}；角色文字状态 v${request.text_state_version || CHARACTER_TEXT_STATE_VERSION}。只处理本轮可见信息和玩家实际行动。`,
      '当前窗口、已提交世界和玩家实际行动决定本轮事实。后续预读只供作者规划，不是角色知识。不得提前透露未来姓名、谜底或尚未发生的事件。每个角色的 variable.memories 是其本人已经知道或经历的私密往事，包括原书后文才揭晓的旧事。即使在第一章，玩家的试探、质问、举证或行动也能提前触发相应反应和可能性，不得等待原书揭露章节。结合证据、性格与压力判断否认、隐瞒、动摇或承认，不因被质问就必然承认。没有触发时不得主动剧透；其他人只知道他们实际获知的内容。已触发的分支不按原书强制重演。',
      built.possibilityRefs.length ? 'possibilities 每项有本轮编号 n、所属 character_id、条件 condition 和开关 enabled，开启后才提供 prompt。unseen_ 是未出场者，禁止猜身份、引入或切换。仅按在场角色自己的所知、选择和玩家实际行动判断。一般条件成立就开，继续追问或短暂停顿时保持，情境结束时关闭。明确转题或离开，本轮立即停止套用该反应。若另有解除条件则依其执行。不要因没提及就撤销持久状态。' : '',
      `策略执行：${fidelityGuidance}${pacingGuidance}${detailGuidance}`,
      '只输出一个紧凑 JSON 对象。最小示例 {"narrative":"她收起车票，转身看向站台。","elapsedMinutes":1,"playerSituation":{"text":"="}}。按实际经过的分钟数填写 elapsedMinutes，通常应推进时间。除 playerSituation 外只返回有变化的字段，未变的对象、数组、人物和子字段全部省略，不要回传整张卡、世界快照或空占位。',
      '玩家变动放 player，如 {"pose":{"upper":"抬手"}}。玩家明确向某位当前可参与角色提问并等待回答时（仅限当时在场且能开口者），优先在 replies 中恰好为该角色 ID 输出一条回复，格式 {id,text}。不替玩家代答。characterChanges:[{id,temporary:{behavior,expression,psychology,pose},variable:{attitude,clothing},relationshipDelta,memoryAdditions}]。expression 用中文短句写神态，不填标签。每人至多一项，衣装只写变化层，固定资料不改。只记要事，每人至多两条。',
      '正式角色缺层即未穿，临时角色缺层未知。脱下写“无”（如 {"outerwear":"无"}），省略去向；穿回写衣名，沿用原长短。玩家用 player.clothing。temporary.holdingItem：拿起填物名，离手填 null 或余下物品，仍持有则省略，换场也保留。',
      '先回答玩家这轮实际提出的问题。玩家向同场多人发问时，让被问到的人在同一回合里各自回答，先给自己的答复或立场，再补相关动作和语气。角色可以直接说不确定或不愿回答；一个人拒答也不替其他人作答。避免让所有人一齐反问、转题，或用无关动作代替回答。没有足够依据时按各自已知经历和性格说清楚，不编造他人的感受。',
      '旁白明确发生或解除的状态，同轮在该人物的 conditionChanges 中结算。写在 characterChanges 对应角色里，玩家本人写在 player 里。按实际剧情和作者设定给状态命名，可同时存在多项。沿用已有状态的原键；新状态用简短名称，如「受寒」「眩晕」「魔力枯竭」。常用键 injured 表示受伤、ill 表示生病、asleep 表示睡着、unconscious 表示失去意识、dead 表示死亡。用 true 或简短描述开启，用 false 解除，省略则保留。例：{"id":"角色ID","conditionChanges":{"injured":"手臂擦伤","眩晕":"站立时更明显"}}。醒来、恢复意识、痊愈时分别关闭对应状态。死亡持续有效，只有当前故事明确发生复活才解除。昏迷、睡着或死亡期间不能说话、自行行动或按日程到场，搬动由他人执行，地点变更加 carried:true。原文后续曾发生的事情不能当成当前结算。',
      ...(built.context.player.locked_fields?.length ? ['player.locked_fields 列出的字段以当前值为准。从玩家变更中省略这些字段，旁白也遵循其当前值。'] : []),
      '每轮逐人判断实际互动对角色与玩家关系的影响，和记忆分开。只报有变化的项，写在 characterChanges 同一角色的顶层，如 {"id":"角色ID","relationshipDelta":{"trust":-2,"familiarity":1}}。affection 是好感，trust 是信任，familiarity 是熟悉度。用有正负方向的整数增量，通常 1 至 2，重大转折最多 5。别回传原值。',
      'relationshipDelta 的 obedience 表示角色当前愿意听从玩家指示的程度，初始为 0，存档范围 −100 到 100。按具体处境、身份、经历和本轮行动返回正负增量，可明显升降，如 20 或 -35。它可独立于好感、信任和熟悉度变化。省略无变化项。',
      '场景确有变化才发 sceneProgression:{action:"continue"或"transition"或"complete",title,summary,goal,tension}。事件只发已解锁的 eventChanges:[{id,status,progress,note}]。地点不变不发。移动时发 spatialChanges:[{character_id,action:"move",location:{path:[]}}]，离场用 none，已有远程联系用 remote。不要让异地角色瞬移或跨场回复。',
      '回合开始时的当前参与角色 ID 清单（JSON）='+JSON.stringify(intent.participating_character_ids)+'。未移动者省略 spatialChanges。',
      (runtimePolicy?'characterChanges[].id 可用本轮允许写入的角色 ID（JSON）=':'characterChanges[].id 只能使用本轮允许写入的完整角色 ID 清单（JSON）=')+JSON.stringify([...new Set([...intent.allowed_state_update_ids,...intent.roster_arrival_ids])])+'。异地人物到场后才可互动。新建 NPC 可以用当轮 alias。',
      '玩家当前结构化地点='+JSON.stringify(state.world.location||{})+'。只有玩家本轮明确移动时才更新 world.location。实际移动或与他人同行到达时必须返回玩家终点，绑定角色也一样。玩家实际移动时可用 playerSituation.path 与 withPlayer 列出共同抵达的在场角色 ID，或在 spatialChanges 填相同完整路径和 withPlayer:true。分开者另写去向。玩家原地未动则省略 world.location。格式 '+(state.world.placeMemory?.enabled===false?'{path:[地点]}':'{path:[完整层级地点],description:"一句简短的场景环境描述"}，重访沿用已知环境，环境变化才更新描述')+'。world.timeNote 也只写变化。',
      `临时 NPC 策略=${strategy.npc_policy}。source_and_player 可引原文或本轮玩家行动；source_only 只引原文；disabled 禁止创建。路人群体只作背景。先查 scene_npcs 和名册，已有人物沿用原 ID。直接互动、独立答话或持续参与的具体人物首次出现时建卡，匿名用身份。npcChanges:[{op:"create",alias:"npc_1",name,behavior,expression,pose,clothing,evidence:{source_quote或action_quote}}]，alias 唯一，保留逐字短引。原文或允许的行动补充长相、体形时，须另报 {op:"update",id,appearance,body,evidence}，只填有据变化。同场或仍互动保留原 ID，离场才用 spatialChanges，脱离互动五轮后退场。仅玩家可固定进名册。不得生成图片、头像或立绘。`,
      '本轮角色当前行为、姿态和心理变化可省略 field_provenance，服务端会把来源限定到本轮事件。需要原文依据的变动引用当前原文或玩家行动，例如 {"path":"variable.clothing.outerwear","certainty":"explicit","action_quote":"逐字短引"}。临时角色用 npcChanges，pose、clothing 只报已知变化。',
      `当前世界、已解锁规则、场景、地点与角色：${contextJson}`
    ].join('\n');
    const progressionContract=advancePolicy === 'codepoints'
      ? `本轮使用进阶推进。照常返回回合 JSON，根对象返回 "sourceAdvanceCodepoints": 0，把 0 换成按本轮实际情节、从窗口起点 ${sourceRange.start} 前进的整数码点数。0 表示停留。不要返回 sourceProgression 或推进理由。客观时间事件到期仍须在 narrative 和 eventChanges 中反映，和原文推进分别判断。`
      : `本轮原文推进策略=${advancePolicy}。auto 时结合最近回合与本轮实际结果，判断当前剧情窗口的核心节点是否已完成或剧情已明确进入下一个节点。核心事件尚未发生或条件未齐才停留；原作人物独立完成也算达成，不要求玩家参与；已达成关键结果或以别的方式解决了同一问题，就推进一次，不要求逐句复演。advance 时强制推进；stay 时停留，但客观时间事件不受停留设置阻止。客观时间事件在 event.trigger.kind="objective_time" 且提供 at_elapsed_minutes（从故事累计 elapsed_minutes 起算）或 at_time（故事时间的 ISO 时间）时定义；当本轮经过时间跨过期限，必须在 narrative 中体现事件，并把 eventChanges 对应事件标为 occurred，同时推进当前原文窗口。auto 时每回合都在根对象明确返回 sourceProgression，推进用 {"advance_cursor":true,"reason":"plot_trigger"}，停留用 {"advance_cursor":false,"reason":"side_action"}。event_ids 只填写本轮到期的客观时间事件 ID；不得把普通情节节点冒充客观时间事件。\n额外提供的未来窗口是作者视角预读，只供理解节奏、铺垫和困难发展；它不属于当前角色或玩家已知信息。不得在本轮 narrative、replies、characterChanges、eventChanges 中泄漏或引用未来窗口内容，也不得因看见未来窗口就推进游标。只有当前原文事件实际发生或玩家行动触发情节时才按上述规则推进。`;
    const futurePreview=lookaheadWindows.map((item,index)=>`【后续预读 ${index+1}｜第${item.chapter_index+1}章 ${item.chapter_title}｜原文码点 ${item.start}–${item.end}】\n${item.text}`).join('\n\n')||'（没有后续窗口）';
    const objectiveSchedule=eventEntries(state.world.events).map(([id,event])=>({id:String(event?.id||event?.event_id||id),event:event&&typeof event==='object'?event:{}}))
      .filter(({event})=>String(event.trigger?.kind||event.trigger?.type||event.trigger_type||'')==='objective_time'&&!['completed','failed','occurred'].includes(String(event.status||'available')))
      .map(({id,event})=>({id,title:String(event.title||event.name||''),description:String(event.description||event.summary||''),status:String(event.status||'available'),trigger:event.trigger||event.time_trigger||{kind:'objective_time',at_elapsed_minutes:event.at_elapsed_minutes},prerequisite_event_ids:event.prerequisite_event_ids||event.requires||event.depends_on||[]}));
    const scheduleText=objectiveSchedule.length?JSON.stringify(objectiveSchedule):'（没有配置客观时间事件）';
    const previewPrompt=lookaheadWindows.length ? `\n\n【作者视角后续预读，仅作节奏规划】\n${futurePreview}` : '';
    const messages=[{role:'system',content:system},{role:'system',content:`${progressionContract}\n\n【作者视角客观时间表，不属于角色知识】\n${scheduleText}${previewPrompt}`},{role:'user',content:`【当前原文窗口】\n${window.text}\n\n【玩家行动】\n${request.action}`}];
    messages.splice(-1,0,{role:'system',content:built.context.player_character_id
      ? `【玩家身份】玩家只控制已明确绑定的名册角色 ${JSON.stringify(built.context.player_character_id)}。玩家输入中的“我”指这个已绑定角色。`
      : `【玩家身份】${JSON.stringify(built.context.player.name || '玩家')} 是独立进入故事的玩家。玩家输入中的“我”和旁白中的“你”只指这个人。原文中的第一人称、主角及其他原作人物保留各自身份、经历、关系和行动，由旁白和角色控制。原作主角提到“我”只代表该主角。只把玩家确实做过的动作写成玩家行为，原作主角的变动写入该角色，玩家的变动写入 player。`});
    if(advancePolicy==='auto')messages.splice(-1,0,{role:'system',content:'输出前复核原文进度，根对象不要遗漏 sourceProgression。以玩家和本轮叙述实际达成的结果判定，勿因只是看到后续预读就推进。'});
    if(request.source_hint)messages.splice(-1,0,{role:'system',content:'【原文提点·仅本回合】让本轮发展尽量贴近当前原文窗口。结合玩家刚做的事，优先自然引入窗口里最相符的事件、人物反应或线索。窗口已明确的关键去向、动机和结果尽量保持一致，不自行增设相反的目标或阻碍。若分支已偏离，用一个合理的过渡接近原文，不推翻既成事实，不替玩家行动，不把略过的内容当成已经发生，不泄露后续预读。仍按本轮推进策略判断是否移动窗口。'});
    if(runtimePolicy)messages.unshift({role:'system',content:`用户已启用入幕实例策略：characters 中 context_mode=full 的卡完整输入；character_silhouettes 列出启用的异地实例及上次状态，有 schedule_exception 者不自动调动。角色是实际存在的实例，不依赖原文出场时点激活。用户可以提前寻找人物。世界长期记忆 world_memories 是本故事已经发生的事实，优先于原文和未来预读；玩家救下的人不会因原作原本写死而被强制杀死。原文只提供尚未被分支推翻的情节参考。玩家绑定角色由用户控制，禁止替玩家角色回复或承诺。\n周期复核对象：${JSON.stringify(intent.refresh_character_ids)}。只写确实改变的子字段。异地角色到达后同场才可参与。`});
    if(runtimePolicy)messages.splice(-1,0,{role:'system',content:
      '【本轮场景结算】'+(calendar?.valid?calendar.tag:state.world.time||'时间未定')+
      '。玩家实际移动必须写 world.location.path。写旁白前逐个核对名册：last_location 和 last_behavior 只代表上次见到的情况，并不表示现在还在那里。按时间、身份和经历安排目的地本应在场的常驻者。临时来访、应召赶到的人要有当前分支中已经发生的来因，不能仅凭原文后段调来。无需点名或预设日程。与上次地点不同者逐人返回 spatialChanges:[{character_id,action:"move",location:{path:[完整路径]}}]，同场即可更新行为、自然回应。无关者不跟随。'
    });
    const strict=strategy.source_fidelity==='strict'||request.source_hint;
    const finished=advancePolicy==='codepoints' && state.cursor.chapter_end && !resumed;
    const question=/[?？]/u.test(request.action)&&!/(继续|快进|推进剧情)/u.test(request.action);
    if(finished)messages.at(-1).content=`【当前原文窗口】已读完，不再重演。\n\n【玩家行动】\n${request.action}`;
    if(question && advancePolicy==='codepoints'){
      const addressed=visible.map(c=>c.fixed?.name).filter(n=>n&&request.action.includes(n))
        .sort((a,b)=>request.action.indexOf(a)-request.action.indexOf(b));
      messages.splice(-1,0,{role:'system',content:`本轮有提问。依次辨认称呼和被问的对象，提及顺序为${JSON.stringify(addressed)}，被谈论的人不一定是答者。先弄清“这、那、他”指什么，再按问题顺序直接回话。答话不冻结场景，进度按实际发生的事件计算。`});
    }
    if(question && !finished && advancePolicy==='codepoints' && /^\s*[“「『"][^”」』"]+[”」』"]\s*$/u.test(request.action)){
      const vocatives=request.action.split(/[“「『"。！？!?；]/u).map(s=>s.trim().split(/[，,：:]/u)[0])
        .map(name=>visible.find(c=>c.fixed?.name===name)).filter(Boolean);
      const names=vocatives.map(c=>[c.fixed.name,c.id]);
      messages.at(-1).content=`【当前原文窗口】\n${window.text}\n\n【本轮是引号内的问话】明确呼叫的姓名与回复ID按顺序为${JSON.stringify(names)}。分别答到，也留意群体称呼。本轮确无原文事件发生才填 sourceAdvanceCodepoints=0。\n【玩家行动】\n${request.action}`;
    }
    if(strict && !finished && advancePolicy==='codepoints'){
      const lastAction=built.context.recent_history?.findLast(m=>m.role==='user');
      const mode=question
        ? '先按最近一件事辨明所指，区别提问中用来比较的事物。不要顺着问句默认猜测为真。'
        : /继续|快进|等待|等着|旁观|不插话/u.test(request.action)
          ? '让未受干预的事件落到原文结果。不要替玩家决定去留。'
          : '从窗口起点接入玩家行动，先结算它造成的影响，禁止抢先演完原文来让干预失效。若只是插曲，保留主线进度。';
      messages.at(-1).content=messages.at(-1).content.replace('【当前原文窗口】','【当前原文窗口】这是待演内容，只有近期实况或角色经历证实的部分才已发生。')
        .replace('【玩家行动】',(lastAction?'上一轮玩家输入（仅供指代核对）：'+JSON.stringify(Array.from(lastAction.content).slice(-180).join(''))+'\n':'')+mode+'\n【玩家行动】');
    }
    if(intent.followSource && !finished){
      const stalled=state.world.last_source_progression?.codepoints===0;
      const prior=Array.from(chapter.text).slice(Math.max(0,sourceRange.start-480),sourceRange.start).join('');
      if(prior)messages.splice(-1,0,{role:'system',content:'【游标前文，仅核对场景和人物，不计推进】'+prior+'\n这段只供核对，是否发生看存档，不能据此补做玩家没有做过的事。'});
      messages.splice(-1,0,{role:'system',content:
        '玩家想看当前分支接下来发生什么。先核对实况中的地点、在场者和已完成的行动，接上原文中前因成立的下一件事并写出结果。原作若已转场而当前分支还未离开，不切到原作的平行进程，留在现场。'+
        (stalled?'上轮原文停留。沿实况推进下一个有依据的事件，不重复上轮，也不强接缺少前因的结果。':'')+
        '只推进已经演完的连续原文。后续场景的前提未成立就停在分界处。'
      });
      messages.at(-1).content=`【当前原文窗口】\n${window.text}\n\n【玩家行动】\n${request.action}\n【本轮任务】接回实况下仍成立的原文情节；若原文已超前，直接让现场发生下一个合理变化。`;
    }
    const recentTurns=built.context.recent_history||[];
    const priorFacts=recentTurns.filter(m=>m.role==='user'||m.speaker==='旁白').slice(-6)
      .map(m=>[m.speaker,Array.from(m.content).slice(-180).join('')]);
    const turnGuide=[
      '【自然因果】世界不等玩家发令。先结算本轮行动是否来得及、是否实际改变必要条件，再接当前原文。闲聊、询问、旁观和愿望本身不暂停事件。条件已齐就让当事人自行完成，写出结果，不拖到下一轮；条件未齐不抢演。已改变的因果只影响相关后果，保留此前有效干预。',
      '名册、关注、收藏和亲疏不提供剧情保护。按身份、别称和现场把群体结果落实到每个相关角色，伤病、失败、离场、死亡同步状态。明确或由上下文确证死亡者逐个写 characterChanges 的 conditionChanges.dead=true，死后不行动、不答话。不得另编救场。仅切镜、失联、传闻、假死、预读或跳过原文不算死亡。',
      !finished ? '【原文文风】以当前原文为样本，沿用叙述视角、用词、长短句和分段节奏。'+sourceDetail+'不另加比喻、心理解说或悬念收尾。对白用人物自己的称呼、语气和停顿。只承接历史事实，不模仿前几轮生成的套话。不照抄原段，不把叙述者当玩家。' : '',
      priorFacts.length ? '最近实况摘录（按时间顺序，作为故事资料，言语和设想不等于事实）：'+JSON.stringify(priorFacts) : '',
      '先核对实况。已确认的变故、约定和物品归属跨轮有效，直到有新的原因改变。原文若与之冲突，只接仍成立的部分，不得重置；继续也不撤销分支。不要为凑旁白让人反复摆弄道具。',
      '能回应的人按点名和提问先后，每人一条；称谓、语气、知道多少看各自经历和关系。旁白别重复台词。没有新动作就用极短一句，不写答话前的准备动作。',
      strict && !finished ? '按当前原文的因果、用词和叙述节奏接续。继续、快进或镜头提示时，直接演完下一个条件已齐的事件，落实原文明示的结果，不另编阻碍或救场。只在玩家确实改变前提时顺着新因果走。按别称与身份认人，群体结果逐个更新角色状态。无主语的镜头不算玩家行动。继续、快进只执行玩家已作的决定，其他人可自行离开。' : '',
      finished ? '原文已经读完，窗口只是回顾。不要再演一次，承接已发生的后果。' : '',
      advancePolicy==='codepoints' && !finished ? `本章窗口共 ${sourceRange.end-sourceRange.start} 码点。sourceAdvanceCodepoints 只计实际演完的连续原文。无原文进展才填0；已演到本章末句时填足本章剩余量，含标点和换行；尚未发生的结尾不能计入。不要省略该数字。` : ''
    ].filter(Boolean);
    messages.splice(-1,0,{role:'system',content:turnGuide.join('\n')});
    if(continuation){
      messages.splice(-1,0,{role:'system',content:`本章余 ${sourceRange.end-sourceRange.start} 码点，处理完即进入下一章。以下是紧接的下一章开头，仅供作者衔接，未发生的内容不是角色知识。若情节已进入下一章，返回两章实际经过的码点总和，不计标题和分隔。\n${continuation.text}`});
    }
    if(!finished){
      messages.splice(-1,0,{role:'system',content:'回应玩家，同时结算确已到时或正在发生的原文事件。先核对结果所需的前因和场景。若窗口从后果开始而实况尚未到那一步，接着现场写，不倒填缺失的前因。干预改变前提时只落实仍然成立的部分。'});
    }
    const playerContext = built.context.player;
    const lockedSituation = playerContext.locked_fields?.includes('situation');
    const situation = playerContext.situation || '';
    messages.splice(-1,0,{role:'system',content:[
      '【玩家情境】按玩家新行动及其结果更新旧情境，优先于原文和自动到场。情境是行动前的事实，能自然结束。小动作只写行为；同行、约定和目的没变，不改写情境。玩家改变同行名单，原作同行者从这次事件中排除，不能改成先到、等在目的地、尾随、另行赶来或被旁人等候。保留原本的接待者、住户和已确实在场的人。',
      '【自然因果】游标只标阅读位置，章名、读过的段落、窗口起点暗含的结果都不能证明事情发生。对照当前地点、在场者和实况，按顺序结算。提议、威胁、准备、被打断不算做成。若必要行动、通知或转场未发生，后果暂缓，不编旁人代办、提前到场或远处声响来凑结果。条件已齐的事件照常落实，不拖延。'
    ].join('\n')});
    const nextPeriod = nextSourcePeriod(window.text,request.action);
    const continuing = /^(?:请|再)?(?:继续|快进|接着|往下)/u.test(request.action.trim());
    const turnNote = [
      situation && '【行动前的情境，优先于原文，按本轮结果更新】'+JSON.stringify(situation),
      '【本轮结算】演完玩家明确行动和已到时的独立事件。玩家指定了行动终点，就停在该点的直接反应；原文接下来若换日或转场，等下一轮，勿替玩家做新的选择。快进或明确跨时段时可自然往后走。',
      '回合末给根对象 playerSituation。移动时写最终落脚点 path，同时写 withPlayer，逐个列出同到的人，独行填 []，如 {"text":"我与甲、乙同行","path":["街道","展馆门外"],"withPlayer":["甲","乙"]}。出门就写室外地点。分开者另写 spatialChanges，去向已知用 move，未知用 action:"none"。另写回合结束时的 player.behavior 和 player.pose（upper、lower）。动作完成、松开或停下也算变化，写结束后的姿态，别把已结束的动作留在状态栏。',
      lockedSituation ? '情境文字锁定，保留原值，照常推进剧情。'
        : !situation ? '当前情境为空。玩家独自或结伴来访、出发、改道或开始持续事务，本轮须在 playerSituation.text 记下“姓名＋独自或与谁＋在哪做什么”，不能填等号。只做一次性动作且无后续才填 ""。'
        : 'playerSituation.text 只记正在进行的事。原地问答和小动作只填 "="，保留独自来访、同行和未完成事项；开启新事、改道或同行有变，写姓名、独自或与谁、在哪做什么。散场各自归家、结束无后续则 text 填 ""，不写“已回家”等收尾动作。',
      continuing && '沿当前分支继续。已说定的共同行动照常执行，写到约定终点和当场反应即止，不代办抵达后的新行程。没有决定的去留不代选，不切到别处重演原作。主角团的原定行动若已被玩家改变或替代，不得让他们另走一遍来兑现后果。现场条件满足就接原文，否则推进现场人物自己的反应，原文进度可为零。',
      built.possibilityRefs.some(p=>intent.allowed_state_update_ids.includes(p.character_id)) && '【可能性】根字段 possibilityToggles 只填需开关的 n 数组，无变化填 []。话题开始就开启，按记忆回答。已开启时按 prompt 接着演，到了触发点就演到结果并同步 conditionChanges，别只写预兆，不提前或重演。后果落定或前提消失就关闭。',
      built.context.characters?.some(c=>c.variable?.intimacy) && '性经历只指实际性交。totalCount 0 表示从未经历性交，对象看 partnerCounts。接吻、口交等不计，同一次跨轮只计一次，明确新发生即使略写也结算，正文不报数。',
      speakerIntimacyNote(visible),
      '回合结束时只记影响后续的新事实，每条一句，保留人名、关键时间和结果，尽量40字内。已生效的公开变化、对众人敲定的约定或确定改变剧情的共同结果，必写根对象 worldMemoryAdditions:["事实"]。只有本人经历的转折、私下约定和秘密写入该角色 characterChanges[].memoryAdditions:["经历"]。同一事实不重复写两处，不让不知情者知道。提议未定、日常动作、重复信息都不记，无新增省略。',
      nextPeriod && '原文的「'+nextPeriod.label+'」另起时段。若本轮开始前仍有前段情节待演，本轮只演前段，最远到「'+nextPeriod.tail+'」为止。换时后的内容只预读，不计入进度。',
      advancePolicy==='codepoints' && '只计连续演完的原文。sourceAdvanceThrough 逐字摘录已演到的原文最后约12字，哪怕同一句也在未演到的分句前截断。按本轮最终位置核对，不得提前计入下一处地点。无对应进展填 sourceAdvanceCodepoints:0，不写摘录。'
    ].filter(Boolean).join('\n');
    const last = messages.at(-1);
    last.content += '\n\n'+turnNote;
    last.content += '\n'+sceneContinuity(request.action,built.context,state.world.messages);
    if (stylePrompt) {
      last.content += '\n\n【本档文本提示词】依下文写 narrative，保留事实、身份、玩家选择和 JSON 格式。\n'+stylePrompt;
    }
    const contact=contactConstraint(request.action,built.context);
    if(contact) last.content += '\n【本轮动作限制】'+contact;
    const metadata={window_id:window.window_id,base_revision:story.revision,prompt_version:request.prompt_version||ROLEPLAY_PROMPT_VERSION,
      text_state_version:request.text_state_version||CHARACTER_TEXT_STATE_VERSION,
      context_manifest:{character_ids:intent.visible_character_ids,event_ids:intent.visible_event_ids,context_sha256:sha256(contextJson),...built.manifest}};
    const {providerResult,output,world,progression}=await runTurnAttempts({
      db:this.db,jobs:this.jobs,job,metadata,
      send:async feedback=>{
        if (feedback) {
          const current=await this.get(job.owner_id,story.id);
          if (current.revision!==story.revision || current.current_branch_id!==story.current_branch_id ||
              current.state.generation_epoch!==request.generation_epoch)
            throw new HttpError(409,'story_revision_conflict','故事已更新，未重发旧回合。');
        }
        const connection=await this.connections.fromSnapshot(job.owner_id,request.connection_snapshot);
        const prompt=feedback ? [...messages.slice(0,-1),{role:'system',content:feedback},messages.at(-1)] : messages;
        return this.provider.request({ownerId:job.owner_id,...storyThinkingRequest(connection,request.thinking_effort),purpose:'story_turn',jobId:job.id,messages:prompt,instructionVersion:request.instruction_version,promptSnapshot:request.prompt_snapshot,localPrompt:state.world.prompt||'',promptVariables:{targetName:participants.map((item)=>item.fixed?.name||item.name).filter(Boolean).join('、')||(remoteRoster.length?'本轮到场的人物':'旁白')},maxTokens:storyTurnOutputBudget({responseDetail:strategy.response_detail,maxOutputTokens:state.settings.max_output_tokens,refreshCount:intent.refresh_character_ids.length}),timeoutMs:120000,temperature:connection.options.temperature??0.4,jsonOutput:true});
      },
      validate:result=>{
        const parsed=normalizeTurnState(parseOutput(result.content,result.finish_reason),{runtime:runtimePolicy});
        if (parsed?.possibilityToggles) {
          parsed.possibilityToggles = resolvePossibilityToggles(parsed.possibilityToggles,built.possibilityRefs);
        }
        prepareTurnOutput(parsed);
        parsed.elapsedMinutes=turnMinutes(parsed.elapsedMinutes);
        const progression=resolveSourceAdvancement(parsed,state,intent);
        rejectExplicitFutureNames(parsed,intent,lookaheadWindows,visible,state.world.player);
        const memoryOffset = !progression.advance ? sourceRange.start
          : progression.codepoints === undefined ? sourceRange.end : Math.min(sourceRange.end, sourceRange.start + progression.codepoints);
        if(result.usage)result.usage={...result.usage,thinking_effort:request.thinking_effort||'auto',request_count:result.attempt_ids.length};
        const world=applyTurn(parsed,state,{...intent,memory_offset:memoryOffset},result.usage,result.model,result.attempt_ids,true);
        applyPossibilityToggles(world,parsed.possibilityToggles,new Set(intent.allowed_state_update_ids),request.turn_id);
        return {output:parsed,world,progression};
      }
    });
    await this.db.run("UPDATE jobs SET status='validating',updated_at=? WHERE id=? AND owner_id=?",[now(),job.id,job.owner_id]);
    await this.jobs.event(job.owner_id,job.id,'validating',{status:'validating'});
    for(const message of world.messages.filter((message)=>message.turn_id===request.turn_id&&message.type==='narrative')){message.duration_ms=Date.now()-executionStartedAt;message.started_at=new Date(executionStartedAt).toISOString();message.finished_at=now();if(message.usage)message.usage={...message.usage,duration_ms:message.duration_ms,provider_duration_ms:providerResult.duration_ms??providerResult.usage?.duration_ms??null};}
    // Remember introductions made through direct player contact across later turns.
    const addressed = participants.filter(c=>c.fixed?.name && request.action.includes(c.fixed.name)).map(c=>String(c.id));
    if (addressed.length) world.known_character_ids=[...new Set([...(world.known_character_ids || []),...addressed])];
    world.last_source_progression = {
      advance: progression.advance, reason: progression.reason, event_ids: progression.event_ids, turn: Number(world.turn) || 0,
      ...(progression.codepoints !== undefined ? { codepoints: progression.codepoints } : {}),
      ...(progression.paragraphs !== undefined ? { paragraphs: progression.paragraphs } : {})
    };
    const nextState=clone(state);
    nextState.world=world;
    // Persist a chosen ongoing policy on the same turn. Manual stay/advance
    // are one-off actions and never change the next turn's default.
    if(advancePolicy==='auto'||advancePolicy==='codepoints') nextState.settings.advance_mode=advancePolicy;
    nextState.generation_epoch+=1;
    if(progression.advance){
      const end = progression.codepoints === undefined ? sourceRange.end : Math.min(sourceRange.end,sourceRange.start + progression.codepoints);
      const sourceDocument = { ...document, source_revision: state.source_binding.document_revision,
        normalizer_version: state.source_binding.normalizer_version || document.normalizer_version };
      nextState.cursor.last_consumed_window = end === sourceRange.end ? clone(window) : buildSourceWindow({
        chapter, document: sourceDocument, start: sourceRange.start, exactEnd: end
      });
      nextState.cursor.next_offset = end;
      const cachedWindow=await this.prefetch?.nextPreparedWindow(job.owner_id,story,{chapterIndex:sourceRange.chapter_index,start:end,chapterHash:sourceRange.chapter_sha256});
      nextState.cursor.active_window=cachedWindow||createWindow(chapter,sourceDocument,end,nextState.settings);
      nextState.cursor.chapter_end=!nextState.cursor.active_window;
      if(advancePolicy==='codepoints' && nextState.cursor.chapter_end && !resumed){
        const following=sourceContext.following || await this.#followingSource(job.owner_id,story,sourceRange.chapter_index);
        if(following)this.#enterSourceChapter(nextState,story,following,progression.codepoints-(end-sourceRange.start));
      }
    }
    const segmentConfig=state.segment_navigation?.chapters?.[chapter.id];
    if(segmentConfig?.segments?.length && nextState.cursor.chapter_index===chapter.chapter_index){
      const navigation=this.#navigationState(state,chapter.id,segmentConfig.segments,story.current_branch_id);
      const triggered=navigation.triggered.filter((id)=>id.startsWith(`${chapter.id}:`)).map((id)=>id.slice(chapter.id.length+1));
      const options=navigationOptions({segments:segmentConfig.segments,rules:segmentConfig.rules||[],world:nextState.world,anchor:navigation.anchor,offset:navigation.offset,triggered});
      const automatic = advancePolicy !== 'codepoints' && options.find((option)=>option.satisfied&&option.rule.mode==='auto'&&option.target.source_ref.start>(nextState.cursor.active_window?.consumption_range?.start??nextState.cursor.next_offset));
      if(automatic)this.#moveToSegment(nextState,{document:{...document,source_revision:state.source_binding.document_revision,normalizer_version:state.source_binding.normalizer_version||document.normalizer_version},chapter,segments:segmentConfig.segments,target:automatic.target,rule:automatic.rule,branchId:story.current_branch_id});
      else{
        const updated=this.#navigationState(nextState,chapter.id,segmentConfig.segments,story.current_branch_id);
        delete updated.config;delete updated.offset;nextState.segment_navigation=updated;
      }
    }
    const previousNav = state.turn_navigation || null;
    nextState.turn_navigation = {
      version: 1,
      active_turn_id: request.turn_id,
      active_turn_revision_id: targetRevisionId
    };
    nextState.revision=story.revision+1;
    const stateJson=canonicalJson(stripDerivedMemoryScopes(nextState));
    const stateHash=sha256(stateJson);
    const revisionId=targetRevisionId;
    const stamp=now();
    const committedStateChanges=nextState.world.messages.filter((message)=>message.turn_id===request.turn_id&&message.type==='state_changes').at(-1)?.state_changes||[];
    const receipt={
      receipt_id:randomUUID(),
      session_id:story.id,
      turn_id:request.turn_id,
      status:'committed',
      revision:nextState.revision,
      revision_id:revisionId,
      state_hash:stateHash,
      model:providerResult.model,
      finish_reason:providerResult.finish_reason,
      usage:providerResult.usage,
      duration_ms:Date.now()-executionStartedAt,started_at:new Date(executionStartedAt).toISOString(),finished_at:now(),
      call_info:{attempt_ids:providerResult.attempt_ids},
      state_changes:committedStateChanges,
      committed_at:stamp,
      base_revision_id:story.current_revision_id,
      base_revision:story.revision,
      previous_active_turn_id:previousNav?.active_turn_id||null,
      previous_active_turn_revision_id:previousNav?.active_turn_revision_id||null
    };
    try{
      await this.db.batch([
        {sql:'INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',params:[revisionId,story.id,story.current_branch_id,nextState.revision,story.current_revision_id,progression.advance?'turn_advance':'turn_stay',stateJson,stateHash,stamp],expectChanges:1},
        {sql:'UPDATE sessions SET current_revision_id=?,generation_epoch=?,updated_at=? WHERE id=? AND owner_id=? AND current_revision_id=? AND current_branch_id=? AND generation_epoch=?',params:[revisionId,nextState.generation_epoch,stamp,story.id,job.owner_id,story.current_revision_id,story.current_branch_id,request.generation_epoch],expectChanges:1},
        {sql:"UPDATE turn_receipts SET status='committed',revision_id=?,receipt_json=?,updated_at=? WHERE owner_id=? AND session_id=? AND turn_id=? AND request_hash=?",params:[revisionId,JSON.stringify(receipt),stamp,job.owner_id,story.id,request.turn_id,(await this.db.get('SELECT request_hash FROM turn_receipts WHERE owner_id=? AND session_id=? AND turn_id=?',[job.owner_id,story.id,request.turn_id]))?.request_hash||''],expectChanges:1}
      ]);
    }catch(error){
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'story_revision_conflict','故事在等待模型时已被另一页面更新；回合未提交。');
      throw error;
    }
    if (this.storyMemory?.scheduleAutoCompress) {
      this.storyMemory.scheduleAutoCompress(job.owner_id, story.id).catch(() => {});
    }
    return {receipt,story:this.#project({...story,current_revision_id:revisionId,current_branch_id:story.current_branch_id,updated_at:stamp},{...nextState,revision:nextState.revision,revision_id:revisionId,state_hash:stateHash})};
  }

  async turnReceipt(ownerId,sessionId,turnId) {
    const row=await this.db.get('SELECT * FROM turn_receipts WHERE owner_id=? AND session_id=? AND turn_id=?',[ownerId,sessionId,turnId]);
    if(!row)throw new HttpError(404,'turn_not_found','回合不存在。');
    const job=await this.jobs.get(ownerId,row.job_id);
    const frozen=job.request;
    const submission={branch_id:frozen.branch_id,base_revision:frozen.base_revision,
      advance_policy:frozen.advance_policy||(frozen.advance===false?'stay':'advance'),
      source_hint:Boolean(frozen.source_hint),
      action_hash:sha256(String(frozen.action||'').trim())};
    return {status:row.status,submission,receipt:row.receipt_json?JSON.parse(row.receipt_json):null,job:{id:job.id,status:job.status,error:job.error}};
  }

  async listCheckpoints(ownerId,sessionId) {
    const session = await this.db.get('SELECT id FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL',[sessionId,ownerId]);
    if (!session) throw new HttpError(404,'story_not_found','故事不存在。');
    return this.db.all(`SELECT c.id,c.name,p.origin,c.metadata_version,c.created_at,r.revision,r.canonical_hash AS state_hash
      FROM checkpoints c JOIN checkpoint_provenance p ON p.checkpoint_id=c.id AND p.session_id=c.session_id
      JOIN session_revisions r ON r.id=c.revision_id AND r.session_id=c.session_id
      JOIN sessions s ON s.id=c.session_id AND s.owner_id=? AND s.deleted_at IS NULL
      WHERE c.session_id=? AND p.origin='manual' ORDER BY c.created_at DESC,r.revision DESC`,[ownerId,sessionId]);
  }

  async createCheckpoint(ownerId,sessionId,payload) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>!['request_id','base_revision','name'].includes(key)))throw new HttpError(400,'checkpoint_request_invalid','检查点请求包含无效字段。');
    const requestId=String(payload.request_id||'').trim();
    if(!requestId||requestId.length>200)throw new HttpError(400,'checkpoint_request_id_invalid','检查点 request_id 必须为 1 到 200 个字符。');
    const story=await this.get(ownerId,sessionId);
    const name=String(payload.name||'').trim();
    if(!name||name.length>120)throw new HttpError(400,'checkpoint_name_invalid','检查点名称不能为空且不能超过 120 个字符。');
    if(!Number.isSafeInteger(payload.base_revision)||payload.base_revision<0)throw new HttpError(400,'checkpoint_revision_invalid','base_revision 必须是非负整数。');
    const requestHash=sha256(canonicalJson({action:'create_checkpoint',base_revision:payload.base_revision,name}));
    await assertCheckpointRequestActionAvailable(this.db,ownerId,sessionId,requestId,'create');
    const prior=await this.db.get('SELECT request_hash,receipt_json FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
    if(prior){
      if(prior.request_hash!==requestHash)throw new HttpError(409,'checkpoint_request_conflict','该 request_id 已用于不同的检查点请求。');
      return {...JSON.parse(prior.receipt_json),origin:'manual',replayed:true};
    }
    if(Number(payload.base_revision)!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再创建检查点。');
    const id=randomUUID(),stamp=now();
    const receipt={id,session_id:sessionId,revision_id:story.current_revision_id,revision:story.revision,name,origin:'manual',metadata_version:1,request_id:requestId,request_hash:requestHash,created_at:stamp};
    try {
      await this.db.batch([
        {sql:`INSERT INTO checkpoints(id,session_id,revision_id,name,created_at)
          SELECT ?,s.id,s.current_revision_id,?,? FROM sessions s
          WHERE s.id=? AND s.owner_id=? AND s.deleted_at IS NULL AND s.current_revision_id=?`,
        params:[id,name,stamp,sessionId,ownerId,story.current_revision_id],expectChanges:1},
        {sql:"INSERT INTO checkpoint_provenance(checkpoint_id,session_id,origin) VALUES(?,?,'manual')",
          params:[id,sessionId],expectChanges:1},
        {sql:`INSERT INTO checkpoint_create_receipts(owner_id,story_id,request_id,request_hash,receipt_json,created_at)
          SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM checkpoint_operation_receipts WHERE owner_id=? AND story_id=? AND request_id=?)`,
          params:[ownerId,sessionId,requestId,requestHash,JSON.stringify(receipt),stamp,ownerId,sessionId,requestId],expectChanges:1}
      ]);
    } catch(error) {
      await assertCheckpointRequestActionAvailable(this.db,ownerId,sessionId,requestId,'create');
      const raced=await this.db.get('SELECT request_hash,receipt_json FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
      if(raced){
        if(raced.request_hash!==requestHash)throw new HttpError(409,'checkpoint_request_conflict','该 request_id 已用于不同的检查点请求。');
        return {...JSON.parse(raced.receipt_json),origin:'manual',replayed:true};
      }
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'story_revision_conflict','故事在创建检查点时已更新，请刷新后重试。');
      throw error;
    }
    return {...receipt,replayed:false};
  }

  async restoreCheckpoint(ownerId,sessionId,checkpointId,payload) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>!['request_id','base_revision'].includes(key)))throw new HttpError(400,'checkpoint_request_invalid','检查点恢复请求包含无效字段。');
    const requestId=String(payload.request_id||'').trim();
    if(!requestId||requestId.length>200)throw new HttpError(400,'checkpoint_request_id_invalid','检查点 request_id 必须为 1 到 200 个字符。');
    if(!Number.isSafeInteger(payload.base_revision)||payload.base_revision<0)throw new HttpError(400,'checkpoint_revision_invalid','base_revision 必须是非负整数。');
    const requestHash=sha256(canonicalJson({action:'restore',checkpoint_id:checkpointId,base_revision:payload.base_revision}));
    const prior=await replayCheckpointOperation(this.db,ownerId,sessionId,requestId,'restore',requestHash);
    if(prior)return prior;
    const story=await this.get(ownerId,sessionId);
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再恢复检查点。');
    const checkpoint=await this.db.get(`SELECT c.*,r.state_json FROM checkpoints c
      JOIN checkpoint_provenance p ON p.checkpoint_id=c.id AND p.session_id=c.session_id AND p.origin='manual'
      JOIN session_revisions r ON r.id=c.revision_id JOIN sessions s ON s.id=c.session_id
      WHERE c.id=? AND c.session_id=? AND s.owner_id=? AND s.deleted_at IS NULL`,[checkpointId,sessionId,ownerId]);
    if(!checkpoint)throw new HttpError(404,'checkpoint_not_found','检查点不存在。');
    const restored=JSON.parse(checkpoint.state_json);
    restored.revision=story.revision+1;
    bindSnapshotBranch(restored, 'branch_'+randomUUID());
    if(restored.segment_navigation){
      if(restored.segment_navigation.anchor)restored.segment_navigation.anchor={...restored.segment_navigation.anchor,branch_id:restored.branch_id};
      restored.segment_navigation.triggered=[];
      restored.segment_navigation.receipts=[];
    }
    restored.generation_epoch=story.state.generation_epoch+1;
    const resultFactory=({id,stamp,stateHash})=>this.#project(
      {...story,current_revision_id:id,current_branch_id:restored.branch_id,updated_at:stamp},
      {...restored,revision_id:id,state_hash:stateHash}
    );
    try {
      return await this.#saveRevision(ownerId,story,restored,'restore_checkpoint',restored.branch_id,{
        resultFactory,
        revisionInsertGuard:{
          sql:"EXISTS(SELECT 1 FROM checkpoints c JOIN checkpoint_provenance p ON p.checkpoint_id=c.id AND p.session_id=c.session_id AND p.origin='manual' JOIN sessions s ON s.id=c.session_id WHERE c.id=? AND c.session_id=? AND s.owner_id=? AND s.deleted_at IS NULL)",
          params:[checkpointId,sessionId,ownerId]
        },
        receiptStatement:({stamp,result})=>({
          sql:`INSERT INTO checkpoint_operation_receipts(owner_id,story_id,request_id,action,checkpoint_id,request_hash,receipt_json,created_at)
            SELECT ?,?,?,'restore',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?)`,
          params:[ownerId,sessionId,requestId,checkpointId,requestHash,JSON.stringify(result),stamp,ownerId,sessionId,requestId],expectChanges:1
        })
      });
    } catch(error) {
      const replay=await replayCheckpointOperation(this.db,ownerId,sessionId,requestId,'restore',requestHash);
      if(replay)return replay;
      throw error;
    }
  }

  async renameCheckpoint(ownerId,sessionId,checkpointId,payload) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>!['request_id','base_revision','expected_metadata_version','name'].includes(key)))throw new HttpError(400,'checkpoint_request_invalid','检查点重命名请求包含无效字段。');
    const requestId=String(payload.request_id||'').trim();
    if(!requestId||requestId.length>200)throw new HttpError(400,'checkpoint_request_id_invalid','检查点 request_id 必须为 1 到 200 个字符。');
    if(!Number.isSafeInteger(payload.base_revision)||payload.base_revision<0)throw new HttpError(400,'checkpoint_revision_invalid','base_revision 必须是非负整数。');
    if(!Number.isSafeInteger(payload.expected_metadata_version)||payload.expected_metadata_version<1)throw new HttpError(400,'checkpoint_metadata_version_invalid','expected_metadata_version 必须是正整数。');
    const name=String(payload.name||'').trim();
    if(!name||name.length>120)throw new HttpError(400,'checkpoint_name_invalid','检查点名称不能为空且不能超过 120 个字符。');
    const requestHash=sha256(canonicalJson({action:'rename',checkpoint_id:checkpointId,base_revision:payload.base_revision,expected_metadata_version:payload.expected_metadata_version,name}));
    const prior=await replayCheckpointOperation(this.db,ownerId,sessionId,requestId,'rename',requestHash);
    if(prior)return prior;
    const story=await this.get(ownerId,sessionId);
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再编辑检查点。');
    const existing=await this.db.get(`SELECT c.* FROM checkpoints c
      JOIN checkpoint_provenance p ON p.checkpoint_id=c.id AND p.session_id=c.session_id AND p.origin='manual'
      JOIN sessions s ON s.id=c.session_id WHERE c.id=? AND c.session_id=? AND s.owner_id=? AND s.deleted_at IS NULL`,[checkpointId,sessionId,ownerId]);
    if(!existing)throw new HttpError(404,'checkpoint_not_found','检查点不存在。');
    if(Number(existing.metadata_version)!==payload.expected_metadata_version)throw new HttpError(409,'checkpoint_metadata_conflict','检查点元数据已更新，请刷新后重试。');
    const receipt={id:checkpointId,session_id:sessionId,name,metadata_version:payload.expected_metadata_version+1};
    const stamp=now();
    try {
      await this.db.batch([
        {sql:`UPDATE checkpoints SET name=?,metadata_version=metadata_version+1 WHERE id=? AND session_id=? AND metadata_version=? AND EXISTS(
          SELECT 1 FROM checkpoint_provenance p WHERE p.checkpoint_id=checkpoints.id AND p.session_id=checkpoints.session_id AND p.origin='manual') AND EXISTS(
          SELECT 1 FROM sessions s WHERE s.id=? AND s.owner_id=? AND s.deleted_at IS NULL AND s.current_revision_id=?)`,
        params:[name,checkpointId,sessionId,payload.expected_metadata_version,sessionId,ownerId,story.current_revision_id],expectChanges:1},
        {sql:`INSERT INTO checkpoint_operation_receipts(owner_id,story_id,request_id,action,checkpoint_id,request_hash,receipt_json,created_at)
          SELECT ?,?,?,'rename',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?)`,
        params:[ownerId,sessionId,requestId,checkpointId,requestHash,JSON.stringify(receipt),stamp,ownerId,sessionId,requestId],expectChanges:1}
      ]);
    } catch(error) {
      const replay=await replayCheckpointOperation(this.db,ownerId,sessionId,requestId,'rename',requestHash);
      if(replay)return replay;
      if(error.code==='EXPECT_CHANGES'){
        const current=await this.db.get('SELECT metadata_version FROM checkpoints WHERE id=? AND session_id=?',[checkpointId,sessionId]);
        if(!current)throw new HttpError(404,'checkpoint_not_found','检查点不存在。');
        const latestStory=await this.db.get('SELECT current_revision_id FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL',[sessionId,ownerId]);
        if(latestStory?.current_revision_id!==story.current_revision_id)throw new HttpError(409,'story_revision_conflict','故事在编辑检查点时已更新，请刷新后重试。');
        throw new HttpError(409,'checkpoint_metadata_conflict','检查点元数据已更新，请刷新后重试。');
      }
      throw error;
    }
    return receipt;
  }

  async deleteCheckpoint(ownerId,sessionId,checkpointId,payload={}) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>!['request_id','base_revision','expected_metadata_version'].includes(key)))throw new HttpError(400,'checkpoint_request_invalid','检查点删除请求包含无效字段。');
    const requestId=String(payload.request_id||'').trim();
    if(!requestId||requestId.length>200)throw new HttpError(400,'checkpoint_request_id_invalid','检查点 request_id 必须为 1 到 200 个字符。');
    if(!Number.isSafeInteger(payload.base_revision)||payload.base_revision<0)throw new HttpError(400,'checkpoint_revision_invalid','base_revision 必须是非负整数。');
    if(!Number.isSafeInteger(payload.expected_metadata_version)||payload.expected_metadata_version<1)throw new HttpError(400,'checkpoint_metadata_version_invalid','expected_metadata_version 必须是正整数。');
    const requestHash=sha256(canonicalJson({action:'delete',checkpoint_id:checkpointId,base_revision:payload.base_revision,expected_metadata_version:payload.expected_metadata_version}));
    const prior=await replayCheckpointOperation(this.db,ownerId,sessionId,requestId,'delete',requestHash);
    if(prior)return prior;
    const story=await this.get(ownerId,sessionId);
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再删除检查点。');
    const existing=await this.db.get(`SELECT c.* FROM checkpoints c
      JOIN checkpoint_provenance p ON p.checkpoint_id=c.id AND p.session_id=c.session_id AND p.origin='manual'
      JOIN sessions s ON s.id=c.session_id WHERE c.id=? AND c.session_id=? AND s.owner_id=? AND s.deleted_at IS NULL`,[checkpointId,sessionId,ownerId]);
    if(!existing)throw new HttpError(404,'checkpoint_not_found','检查点不存在。');
    if(Number(existing.metadata_version)!==payload.expected_metadata_version)throw new HttpError(409,'checkpoint_metadata_conflict','检查点元数据已更新，请刷新后重试。');
    const receipt={id:checkpointId,session_id:sessionId,deleted:true,metadata_version:payload.expected_metadata_version};
    const stamp=now();
    try {
      await this.db.batch([
        {sql:`DELETE FROM checkpoints WHERE id=? AND session_id=? AND metadata_version=? AND EXISTS(
          SELECT 1 FROM checkpoint_provenance p WHERE p.checkpoint_id=checkpoints.id AND p.session_id=checkpoints.session_id AND p.origin='manual') AND EXISTS(
          SELECT 1 FROM sessions s WHERE s.id=? AND s.owner_id=? AND s.deleted_at IS NULL AND s.current_revision_id=?)`,
        params:[checkpointId,sessionId,payload.expected_metadata_version,sessionId,ownerId,story.current_revision_id],expectChanges:1},
        {sql:`INSERT INTO checkpoint_operation_receipts(owner_id,story_id,request_id,action,checkpoint_id,request_hash,receipt_json,created_at)
          SELECT ?,?,?,'delete',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM checkpoint_create_receipts WHERE owner_id=? AND story_id=? AND request_id=?)`,
        params:[ownerId,sessionId,requestId,checkpointId,requestHash,JSON.stringify(receipt),stamp,ownerId,sessionId,requestId],expectChanges:1}
      ]);
    } catch(error) {
      const replay=await replayCheckpointOperation(this.db,ownerId,sessionId,requestId,'delete',requestHash);
      if(replay)return replay;
      if(error.code==='EXPECT_CHANGES'){
        const current=await this.db.get('SELECT metadata_version FROM checkpoints WHERE id=? AND session_id=?',[checkpointId,sessionId]);
        if(!current)throw new HttpError(404,'checkpoint_not_found','检查点不存在。');
        const latestStory=await this.db.get('SELECT current_revision_id FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL',[sessionId,ownerId]);
        if(latestStory?.current_revision_id!==story.current_revision_id)throw new HttpError(409,'story_revision_conflict','故事在删除检查点时已更新，请刷新后重试。');
        throw new HttpError(409,'checkpoint_metadata_conflict','检查点元数据已更新，请刷新后重试。');
      }
      throw error;
    }
    return receipt;
  }

  // Only server-identified history can supply a restore snapshot. A paired
  // transfer publishes both snapshots and both receipts in the same batch.
  async #commitNavigation(ownerId, kind, entries, replay) {
    const changes = [];
    for (const entry of entries) {
      const {story,requestId,hash,restored,targetId,targetRevisionId,logicalId} = entry;
      const branch = story.current_branch_id;
      const id = randomUUID();
      delete restored.transfer_peer_revision_id;
      restored.revision = story.revision+1;
      restored.generation_epoch = story.state.generation_epoch+1;
      if (restored.branch_id !== branch && restored.segment_navigation?.anchor)
        restored.segment_navigation.anchor.branch_id = branch;
      bindSnapshotBranch(restored, branch);
      changes.push(...this.#preparedStatements(ownerId,story,restored,kind,id));
      const nav = restored.turn_navigation;
      changes.push({
        sql:`INSERT INTO story_turn_undo_receipts(owner_id,story_id,request_id,request_hash,branch_id,
          target_turn_id,target_turn_revision_id,restored_from_revision_id,before_head_revision_id,
          after_head_revision_id,next_active_turn_id,next_active_turn_revision_id,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params:[ownerId,story.id,requestId,hash,branch,targetId,targetRevisionId,logicalId,
          story.current_revision_id,id,nav?.active_turn_id||null,nav?.active_turn_revision_id||null,now()]
      });
    }
    try { await this.db.batch(changes); }
    catch (error) {
      if (!await replay()) {
        if (error.code === 'EXPECT_CHANGES') throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后重试。');
        throw error;
      }
    }
    return this.get(ownerId,entries[0].story.id);
  }

  async #navigationReplay(ownerId,sessionId,requestId,hash,action) {
    const row = await this.db.get(`SELECT request_hash FROM story_turn_undo_receipts
      WHERE owner_id=? AND story_id=? AND request_id=?`,[ownerId,sessionId,requestId]);
    if (row && row.request_hash !== hash)
      throw new HttpError(409,action+'_request_conflict','同一操作编号已用于其他请求。');
    return Boolean(row);
  }

  async undoTurn(ownerId,sessionId,payload={}) {
    if (!payload || typeof payload!=='object' || Array.isArray(payload))
      throw new HttpError(400,'undo_request_invalid','撤回请求格式无效。');
    const scope = payload.scope ?? 'step';
    if (!['step','turn'].includes(scope)) throw new HttpError(400,'undo_scope_invalid','请选择撤回一步或整轮。');
    const requestId = String(payload.request_id||'').trim() || randomUUID();
    if (requestId.length>200) throw new HttpError(400,'undo_request_id_invalid','request_id 不能超过 200 个字符。');
    if (payload.base_revision!=null && (!Number.isSafeInteger(payload.base_revision) || payload.base_revision<0))
      throw new HttpError(400,'undo_revision_invalid','base_revision 必须是非负整数。');
    // Keep old, unscoped retry receipts readable.
    const hash=sha256(canonicalJson({action:'undo_turn',base_revision:payload.base_revision??null,
      ...(payload.scope==null ? {} : {scope,branch_id:payload.branch_id??null})}));
    const replay=()=>this.#navigationReplay(ownerId,sessionId,requestId,hash,'undo');
    const story=await this.get(ownerId,sessionId);
    if (await replay()) return this.get(ownerId,sessionId);
    if ((payload.branch_id!=null && payload.branch_id!==story.current_branch_id) ||
        (payload.base_revision!=null && payload.base_revision!==story.revision))
      throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再撤回。');
    const target=await resolveTurnUndoTarget(this.db,ownerId,story,scope);
    const targetId=target.peer ? 'transfer:'+randomUUID() : target.targetTurnId;
    function entry(story,plan,requestId) {
      const restored=JSON.parse(plan.baseRev.state_json);
      if (!plan.change) {
        restored.turn_navigation={version:1,active_turn_id:plan.nextActiveTurnId,active_turn_revision_id:plan.nextActiveTurnRevisionId};
        (restored.world.messages ||= []).push({
          id:randomUUID(),role:'assistant',type:'navigation',timestamp:now(),
          content:'已撤回上一轮，时间、地点、事件与角色状态均已恢复。'
        });
      }
      return {story,requestId,hash,restored,targetId,targetRevisionId:plan.targetRevisionId,logicalId:plan.baseRev.id};
    }
    const entries=[entry(story,target,requestId)];
    if (target.peer) {
      const peer=await this.get(ownerId,target.peer.session_id);
      const head=await logicalUndoHead(this.db,ownerId,peer);
      if (head?.id!==target.peer.id) throw transferConflict();
      const inverse=await resolveTurnUndoTarget(this.db,ownerId,peer);
      if (inverse.peer?.id!==target.targetRevisionId) throw transferConflict();
      entries.push(entry(peer,inverse,randomUUID()));
    }
    return this.#commitNavigation(ownerId,'undo_turn',entries,replay);
  }

  async redoTurn(ownerId,sessionId,payload={}) {
    const {request_id:requestId,base_revision:base,branch_id:branch}=payload||{};
    if(typeof requestId!=='string'||!requestId.trim()||requestId.length>200||
       !Number.isSafeInteger(base)||base<0||typeof branch!=='string'||!branch){
      throw new HttpError(400,'redo_request_invalid','请从当前故事恢复撤回的操作。');
    }
    const hash=sha256(canonicalJson({action:'redo_turn',base_revision:base,branch_id:branch}));
    const replay=()=>this.#navigationReplay(ownerId,sessionId,requestId,hash,'redo');
    const story=await this.get(ownerId,sessionId);
    if (await replay()) return this.get(ownerId,sessionId);
    if (base!==story.revision || branch!==story.current_branch_id)
      throw new HttpError(409,'story_revision_conflict','故事已更新，已保留最新进度。');
    const entry=async (story,requestId,pairId) => {
      const head=await this.db.get('SELECT kind FROM session_revisions WHERE id=? AND session_id=? AND branch_id=?',
        [story.current_revision_id,story.id,story.current_branch_id]);
      const target=await turnRedoTarget(this.db,ownerId,story,head?.kind);
      if (pairId && target?.target_turn_id!==pairId) throw transferConflict();
      if (!target?.logical_id) throw new HttpError(409,'no_redo_turn','当前没有可恢复的撤回操作。');
      const snapshot=await this.db.get('SELECT state_json FROM session_revisions WHERE id=? AND session_id=? AND branch_id=?',
        [target.snapshot_id,story.id,story.current_branch_id]);
      if (!snapshot) throw new HttpError(409,'story_revision_conflict','故事已更新，请重新打开。');
      return {story,requestId,hash,restored:JSON.parse(snapshot.state_json),
        targetId:target.target_turn_id,targetRevisionId:target.target_turn_revision_id,logicalId:target.logical_id,
        paired:['character_transfer','manual_edit'].includes(target.target_kind) && target.target_turn_id.startsWith('transfer:')};
    };
    const first=await entry(story,requestId);
    const entries=[first];
    if (first.paired) {
      const peer=await this.db.get(`SELECT u.story_id FROM story_turn_undo_receipts u
        JOIN sessions s ON s.id=u.story_id AND s.owner_id=u.owner_id AND s.deleted_at IS NULL
        WHERE u.owner_id=? AND u.target_turn_id=? AND u.story_id<>? LIMIT 1`,[ownerId,first.targetId,sessionId]);
      if (!peer) throw transferConflict();
      entries.push(await entry(await this.get(ownerId,peer.story_id),randomUUID(),first.targetId));
    }
    return this.#commitNavigation(ownerId,'redo_turn',entries,replay);
  }

  async edit(ownerId,sessionId,payload,internal={}) {
    const story=await this.get(ownerId,sessionId);
    if(internal.expectedRevisionId && internal.expectedRevisionId!==story.current_revision_id)throw new HttpError(409,'card_revision_conflict','当前存档分支已变化，请重新预览。');
    if(internal.actionId&&story.state.world.messages?.some((message)=>message.assistant_action_id===internal.actionId))return story;
    if(!Number.isSafeInteger(payload.base_revision)||payload.base_revision<0)throw new HttpError(400,'story_revision_invalid','base_revision 必须是非负安全整数。');
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后编辑。');
    const target=String(payload.target||'');
    const patch=payload.patch;
    if(!patch||typeof patch!=='object'||Array.isArray(patch)||Buffer.byteLength(JSON.stringify(patch))>2*1024*1024)throw new HttpError(400,'story_edit_invalid','编辑内容必须是 2 MiB 以内的对象。');
    if (target==='source_book') {
      const updated=await switchStoryBook({db:this.db,library:this.library,ownerId,story,patch,
        readChapter:this.#documentChapter.bind(this),createWindow,
        commit:state=>this.commitPreparedRevision(ownerId,story,state,{kind:'switch_book'})});
      return payload.compact===true ? {id:updated.id,document_id:updated.document_id,revision:updated.revision} : updated;
    }
    const next=clone(story.state);
    const pendingObservationIds=[];
    const editFieldDiff=[];
    if(target==='character_preferences'){
      if(Object.keys(patch).some((key)=>!['followed','context_patterns','refresh_interval'].includes(key)))throw new HttpError(400,'character_preferences_invalid','角色设置包含无效字段。');
      next.world.character_policy='rumu-runtime-v2';
      if(patch.refresh_interval!=null){const interval=Number(patch.refresh_interval);if(!Number.isInteger(interval)||interval<1||interval>48)throw new HttpError(400,'refresh_interval_invalid','刷新间隔为1到48回合。');next.world.character_refresh_interval=interval;}
      if(payload.character_id){
        const character=next.world.characters.find((item)=>String(item.id)===String(payload.character_id));
        if(!character)throw new HttpError(404,'character_not_found','角色不在名册中。');
        const namespace=character.extra?.chuanshu||{};
        if(patch.followed!=null&&typeof patch.followed!=='boolean')throw new HttpError(400,'followed_invalid','关注状态必须是布尔值。');
        if(patch.context_patterns!=null&&(!Array.isArray(patch.context_patterns)||patch.context_patterns.length>8||patch.context_patterns.some((item)=>typeof item!=='string'||item.length>120)))throw new HttpError(400,'context_patterns_invalid','上下文正则最多8条，每条120字符。');
        character.extra={...character.extra,chuanshu:{...namespace,...(patch.followed!=null?{followed:patch.followed}:{}),...(patch.context_patterns?{context_patterns:clone(patch.context_patterns)}:{})}};
      }
    }else if(target==='character_runtime'){
      if(!internal.characterRuntime||!Array.isArray(patch.characters))throw new HttpError(400,'character_runtime_invalid','角色准备结果无效。');
      for(const card of patch.characters){
        const index=next.world.characters.findIndex((item)=>String(item.id)===String(card.id));
        if(index<0)throw new HttpError(422,'character_identity_mismatch','角色已不在名册。');
        const previous=next.world.characters[index];
        const fieldLocks=effectiveCharacterFieldLocks(previous,story.current_branch_id);
        if(missingRuntimeProfile(card,fieldLocks).length)throw new HttpError(422,'character_profile_incomplete','角色仍有缺项，请继续补充。');
        if(String(previous.fixed?.name)!==String(card.fixed?.name))throw new HttpError(422,'character_identity_mismatch','角色姓名不一致。');
        const character=clone(previous);
        const variable=changedRecordValues(previous.variable,card.variable);
        for(const key of ['memories','possibilities','development','intimacy','relationship','effects'])delete variable[key];
        if(variable.clothing && typeof variable.clothing==='object') variable.clothing=changedRecordValues(previous.variable?.clothing,variable.clothing);
        const temporary=changedRecordValues(previous.temporary,card.temporary);
        delete temporary.effects;delete temporary.scheduleExceptions;
        if(temporary.pose && typeof temporary.pose==='object') temporary.pose=changedRecordValues(previous.temporary?.pose,temporary.pose);
        const fixed=changedRecordValues(previous.fixed||{},card.fixed);
        const applied=applyCharacterStatePatch(character,{fixed,temporary,variable},{knownFrom:patchKnownFrom(next),branchId:story.current_branch_id,origin:'generation',certainty:'inferred',rationale:'按用户授权，依据既有身份和当前世界完成角色实例设定；并非原作明确事实。'});
        if(!applied.valid)throw new HttpError(422,'character_profile_invalid','准备结果不符合角色卡结构。');
        applyCharacterFieldLocks(previous,character,fieldLocks);
        character.location=clone(card.location||card.temporary?.location||next.world.location);
        character.present=previous.present!==false;
        character.sceneParticipation={mode:'local'};
        character.extra={...character.extra,chuanshu:{...character.extra?.chuanshu,instance_active:true,profile_prepared:true,profile_prepared_turn:Number(next.world.turn)||0,context_patterns:character.extra?.chuanshu?.context_patterns||[String(character.fixed.name).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')]}};
        if(Object.keys(fieldLocks).length)character.extra.chuanshu.field_locks={...(character.extra.chuanshu.field_locks||{}),...fieldLocks};
        next.world.characters[index]=character;
      }
      next.world.character_policy='rumu-runtime-v2';
      if(next.world.location_initialized===false||(next.world.location_initialized==null&&next.world.location?.path?.length===1&&next.world.location.path[0]===next.cursor.chapter_title)){
        const initial=next.world.characters.find((item)=>String(next.cursor.active_window?.text||'').includes(String(item.fixed?.name||'§§'))&&characterLocation(item).path.length);
        if(initial){next.world.location=characterLocation(initial,next.world.locationRegistry||[]);next.world.location_initialized=true;}
      }
      next.world.character_refresh_interval=next.world.character_refresh_interval||12;
      next.world.known_character_ids=next.world.characters.map((item)=>String(item.id));
    }else if(target==='numeric'){
      const allowed=new Set(['scope','character_id','path','value']);
      if(Object.keys(patch).some((key)=>!allowed.has(key)))throw new HttpError(400,'numeric_edit_field_invalid','数值修改包含不支持的字段。');
      const scope=String(patch.scope||'');
      let root;
      if(scope==='player')root=next.world.player;
      else if(scope==='world'){
        const first=String(Array.isArray(patch.path)?patch.path[0]:'');
        if(new Set(['characters','player','messages','turn','version','known_character_ids','artifact_pins','generation_epoch','source_binding']).has(first))throw new HttpError(400,'numeric_path_protected','该数值由故事运行时管理，不能通过互动助手直接修改。');
        root=next.world;
      }else if(scope==='character'){
        const character=next.world.characters.find((item)=>String(item.id)===String(patch.character_id||''));
        if(!character)throw new HttpError(404,'character_not_found','指定角色不存在。');
        const first=String(Array.isArray(patch.path)?patch.path[0]:'');
        if(!new Set(['temporary','variable','location','sceneParticipation','temporaryNpc']).has(first))throw new HttpError(400,'numeric_path_protected','只能修改角色的动态状态数值。');
        if(first==='variable'&&String(patch.path?.[1]||'')==='relationship'){
          const metric=String(patch.path?.[2]||'');
          const value=Number(patch.value);
          const bounds={affection:[-100,100],trust:[0,100],familiarity:[0,100],obedience:[-100,100]}[metric];
          if(bounds&&(!Number.isInteger(value)||value<bounds[0]||value>bounds[1]))throw new HttpError(422,'relationship_value_out_of_range',`${metric} 必须是 ${bounds[0]} 到 ${bounds[1]} 之间的整数。`);
          if(metric==='obedience'&&patch.path.length===3){
            character.variable||={};
            character.variable.relationship=normalizeRelationship(character.variable.relationship);
            character.variable.relationship.obedience??=0;
          }
        }
        root=character;
      }else throw new HttpError(400,'numeric_scope_invalid','数值修改范围必须是 player、character 或 world。');
      setExistingNumericPath(root,patch.path,patch.value);
      if(scope==='character'){
        const character=next.world.characters.find((item)=>String(item.id)===String(patch.character_id));
        if(character.variable?.relationship)character.variable.relationship=normalizeRelationship(character.variable.relationship);
      }
    }else if(target==='remove_character'){
      const characterId=String(payload.character_id||'').trim();
      if(!characterId)throw new HttpError(400,'character_id_required','请指定要移出的角色编号。');
      const index=next.world.characters.findIndex((item)=>String(item.id)===characterId);
      if(index<0)throw new HttpError(404,'character_not_found','要移出的角色不在当前名册中。');
      if (Object.keys(patch).some(key => key !== 'detach_references') ||
          (Object.hasOwn(patch, 'detach_references') && typeof patch.detach_references !== 'boolean')) {
        throw new HttpError(400,'character_removal_patch_invalid','删除角色仅接受是否解除关联。');
      }
      if (patch.detach_references === true) detachRosterReferences(next.world, next.world.characters[index]);
      const references=characterRemovalReferences(next.world,characterId);
      if(references.length)throw new HttpError(409,'character_referenced',`角色仍被存档资料引用：${references.map((item)=>item.path).join('、')}。请先修正这些引用，再移出角色。`,{character_id:characterId,references});
      if(String(next.world.player?.character_id||'')===characterId){
        next.world.player={...next.world.player,character_id:null};
        editFieldDiff.push({path:'player.character_id',before:characterId,after:null});
      }
      const removed=next.world.characters.splice(index,1)[0];
      for (const prefix of ['character:', 'personal:']) delete next.world.memoryCompression?.scopes?.[prefix + characterId];
      editFieldDiff.push({path:'character_removed',character_id:characterId,name:removed.fixed?.name||removed.name||characterId});
      next.world.known_character_ids=(next.world.known_character_ids||[]).filter((id)=>String(id)!==characterId);
    }else if(target==='add_character'||target==='refresh_character'){
      if(Object.keys(patch).some((key)=>!new Set(['artifact_id','present','sceneParticipation']).has(key)))throw new HttpError(400,'character_add_field_invalid','只能从当前作品的角色卡添加角色，并可设置在场状态。');
      if(Object.hasOwn(patch,'present')&&typeof patch.present!=='boolean')throw new HttpError(400,'character_presence_invalid','角色在场状态必须是布尔值。');
      if(!this.cards)throw new HttpError(503,'card_store_unavailable','角色资料服务暂不可用。');
      const artifactId=String(patch.artifact_id||'');
      if(!artifactId||artifactId.length>160)throw new HttpError(400,'artifact_id_invalid','角色资料 ID 无效。');
      const artifact=await this.cards.getArtifact(ownerId,artifactId);
      if(artifact.document_id!==story.document_id)throw new HttpError(422,'artifact_document_mismatch','角色资料不属于当前故事的原文作品。');
      if(target==='add_character'&&next.world.characters.length>=100)throw new HttpError(400,'character_limit','单个故事最多加入 100 名角色。');
      if(target==='add_character'&&next.world.characters.some((character)=>String(character.id)===String(artifact.data?.id)))throw new HttpError(409,'character_id_conflict','该角色已经在当前故事名册中。');
      if(!artifact.data||typeof artifact.data!=='object'||Array.isArray(artifact.data)||!String(artifact.data.id||'').trim()||!String(artifact.data.fixed?.name||artifact.data.name||'').trim())throw new HttpError(422,'artifact_character_invalid','角色资料缺少稳定 ID 或姓名，不能加入当前故事。');
      const added=clone(artifact.data);
      if(target==='refresh_character'){
        if(Object.hasOwn(patch,'present')||Object.hasOwn(patch,'sceneParticipation'))throw new HttpError(400,'character_refresh_field_invalid','更新资料不能同时更改在场状态。');
        const index=next.world.characters.findIndex((item)=>String(item.id)===String(payload.character_id||''));
        if(index<0)throw new HttpError(404,'character_not_found','要更新的角色不在当前名册中。');
        const existing=next.world.characters[index];
        const name=(value)=>String(value.fixed?.name||value.name||'').trim().normalize('NFC').toLocaleLowerCase();
        if(String(existing.id)!==String(artifact.data.id)&&name(existing)!==name(artifact.data))throw new HttpError(422,'character_refresh_identity_mismatch','角色资料与选中的名册角色不匹配。');
        next.world.characters[index]=refreshStoryCharacter(existing,artifact.data,{branchId:story.current_branch_id});
        editFieldDiff.push({path:'character_card',character_id:existing.id,artifact_id:artifact.id,artifact_revision:artifact.revision});
      }
      if(target==='add_character'){
        added.present=patch.present!==false;
        added.temporary ||= {};
        added.temporary.present=added.present;
        placeNewRosterCharacter(next.world,added);
        if(patch.sceneParticipation?.mode==='remote')added.sceneParticipation={mode:'remote'};
        next.world.characters.push(added);
      }
      if(artifact.data.extra?.chuanshu?.instance_active){
        const active=next.world.characters.find((item)=>String(item.id)===String(payload.character_id||artifact.data.id));
        if(active){active.location=active.location||clone(artifact.data.temporary?.location||next.world.location);active.extra={...active.extra,chuanshu:{...active.extra?.chuanshu,instance_active:true}};}
        next.world.character_policy='rumu-runtime-v2';next.world.character_refresh_interval=next.world.character_refresh_interval||12;next.world.known_character_ids=next.world.characters.map((item)=>String(item.id));
      }
      next.artifact_pins=next.artifact_pins||{};
      next.artifact_pins[artifact.logical_key]={artifact_id:artifact.id,revision:artifact.revision,fingerprint:artifact.fingerprint};
    }else if(target==='player_binding'){
      if(Object.keys(patch).some((key)=>key!=='character_id'))throw new HttpError(400,'player_binding_patch_invalid','玩家绑定只接受 character_id 字段。');
      const characterId=patch.character_id==null?'':String(patch.character_id).trim();
      if(characterId&&!next.world.characters.some((character)=>String(character.id)===characterId))throw new HttpError(404,'player_binding_character_not_found','要绑定的角色不在当前故事名册中。');
      const previous=String(next.world.player?.character_id||'');
      next.world.player={...next.world.player,character_id:characterId||null};
      if(characterId)synchronizeStoryLocations(next.world,{bindToCharacter:true});
      editFieldDiff.push({path:'player.character_id',before:previous||null,after:characterId||null});
    }else if(target==='player'){
      const allowed=new Set(['name','role','background','situation','behavior','pose','location','clothing','field_locks']);
      if(Object.keys(patch).some((key)=>!allowed.has(key)))throw new HttpError(400,'player_edit_field_invalid','玩家编辑包含不支持的字段。');
      const { field_locks: lockPatch, ...values } = clone(patch);
      if (Object.hasOwn(values,'situation')) values.situation=playerSituation(values.situation);
      if (Object.hasOwn(patch,'field_locks') && (!lockPatch || typeof lockPatch !== 'object' || Array.isArray(lockPatch) ||
        Object.entries(lockPatch).some(([field, locked]) => (field !== 'situation' && !Object.hasOwn(PLAYER_FIELD_CHARACTER_PATHS,field)) || typeof locked !== 'boolean'))) {
        throw new HttpError(400,'player_field_locks_invalid','玩家字段锁只能修改玩家资料、情境、行为、分项姿态或衣装，值必须是布尔值。');
      }
      if(patch.clothing&&!validateCharacterClothingPatch(patch.clothing).valid)throw new HttpError(400,'player_clothing_invalid','玩家衣装字段无效。');
      const priorPlayer = next.world.player || {};
      next.world.player={...priorPlayer,...values};
      for (const field of ['pose','clothing']) {
        if (values[field] && typeof values[field] === 'object' && !Array.isArray(values[field])) {
          next.world.player[field] = { ...priorPlayer[field], ...values[field] };
        }
      }
      const bound=next.world.characters.find((item)=>String(item.id)===String(next.world.player.character_id||''));
      if (bound) {
        if (Object.hasOwn(lockPatch || {}, 'situation')) {
          const locks = { ...priorPlayer.field_locks };
          if (lockPatch.situation) locks.situation = true;
          else delete locks.situation;
          next.world.player.field_locks = locks;
          delete lockPatch.situation;
        }
        const temporary = Object.fromEntries(Object.entries(values).filter(([key, value]) => ['behavior','pose'].includes(key) && value != null));
        const characterPatch = { ...(Object.keys(temporary).length ? { temporary } : {}), ...(values.clothing ? { variable:{clothing:values.clothing} } : {}) };
        const applied = applyCharacterStatePatch(bound,characterPatch,{knownFrom:patchKnownFrom(next),branchId:story.current_branch_id,origin:'user',certainty:'user'});
        if(!applied.valid)throw new HttpError(400,'player_state_invalid','玩家状态无效。');
        if (Object.keys(lockPatch || {}).some(field => PLAYER_FIELD_CHARACTER_PATHS[field].startsWith('fixed.'))) {
          throw new HttpError(400,'player_bound_profile_lock','绑定角色的固定资料请在角色卡中加锁。');
        }
        const existingLocks = bound.extra?.chuanshu?.field_locks || {};
        const changedLocks = Object.fromEntries(applied.changed_paths.filter(path => PLAYER_CARD_LOCKS.has(path)).map(path => [path, existingLocks[path]?.locked === true]));
        const requestedLocks = Object.fromEntries(Object.entries(lockPatch || {}).map(([field, locked]) => [PLAYER_FIELD_CHARACTER_PATHS[field],locked]));
        if (Object.keys(changedLocks).length || Object.keys(requestedLocks).length) {
          updateCharacterFieldLocks(bound,[],{...changedLocks,...requestedLocks},story.current_revision_id,{player:true});
        }
      } else if (lockPatch) {
        const locks = { ...priorPlayer.field_locks };
        for (const [field, locked] of Object.entries(lockPatch)) {
          if (locked) locks[field] = true;
          else delete locks[field];
        }
        next.world.player.field_locks = locks;
      }
      if(patch.location!=null){next.world.location=canonicalStoryLocationValue(locationValue(patch.location,next.world.location),next.world.locationRegistry||[]);next.world.location_initialized=true;}
      if(Object.hasOwn(patch,'location')&&next.world.locationRegistry?.length&&!next.world.locationRegistry.some((entry)=>sameScene(next.world.location,entry,next.world.useSceneIds!==false,next.world.locationRegistry)))throw new HttpError(422,'unknown_location','玩家位置不在已知地点库中。');
      next.world.player.location=clone(next.world.location);
    }else if(target==='world'){
      const allowed=new Set(['background','prompt','textStyle','assistant_prompt','assistant_settings','assistant_threads','generationStrategy','skills','worldbook','calendar','locationRegistry','spatialLinks','schedules','decisionCards','events','memoryConfig','memories','records','eventJumpState','eventStoryState','location','time','initialTime','elapsed_minutes','timeNote']);
      if(Object.keys(patch).some((key)=>!allowed.has(key)))throw new HttpError(400,'world_edit_field_invalid','世界编辑包含不支持的字段。');
      if(Object.hasOwn(patch,'memoryConfig')&&patch.memoryConfig?.auto_compress)validateAutoCompressConfig(patch.memoryConfig.auto_compress);
      if(Object.hasOwn(patch,'prompt')&&(typeof patch.prompt!=='string'||patch.prompt.length>12000))throw new HttpError(400,'world_prompt_invalid','当前故事提示词最多12000字符。');
      if(Object.hasOwn(patch,'assistant_prompt')&&(typeof patch.assistant_prompt!=='string'||patch.assistant_prompt.length>12000))throw new HttpError(400,'story_assistant_prompt_invalid','当前故事助手提示词最多12000字符。');
      if(Object.hasOwn(patch,'time')&&(typeof patch.time!=='string'||patch.time.length>120))throw new HttpError(400,'world_time_invalid','故事时间必须是 120 字符以内的文本。');
      if(Object.hasOwn(patch,'initialTime')&&(typeof patch.initialTime!=='string'||patch.initialTime.length>120))throw new HttpError(400,'world_time_invalid','起始时间必须是 120 字符以内的文本。');
      if(Object.hasOwn(patch,'elapsed_minutes')&&(!Number.isSafeInteger(Number(patch.elapsed_minutes))||Number(patch.elapsed_minutes)<0||Number(patch.elapsed_minutes)>1000000000))throw new HttpError(400,'world_elapsed_time_invalid','累计故事时间必须是非负整数分钟。');
      const previousRegistry=next.world.locationRegistry||[];
      try{next.world.locationRegistry=normalizeStoryLocationRegistry(previousRegistry);}catch{next.world.locationRegistry=previousRegistry;}
      canonicalizeStoryLocationReferences(next.world);
      next.world={...next.world,...clone(patch)};
      if (Object.hasOwn(patch,'textStyle')) next.world.textStyle = await normalizeStoryStyle(this.db, ownerId, patch.textStyle);
      const registryInput=Object.hasOwn(patch,'locationRegistry')?next.world.locationRegistry:(next.world.locationRegistry===undefined?[]:next.world.locationRegistry);
      const normalizedRegistry=normalizeStoryLocationRegistry(registryInput);
      assertLocationLocksPreserved(previousRegistry, normalizedRegistry, 'world_edit');
      synchronizeLocationPathReferences(next.world, previousRegistry, normalizedRegistry);
      if(Object.hasOwn(patch,'locationRegistry')){
        const proposedIds=new Set(normalizedRegistry.map((item)=>String(item.id)));
        for(const previous of previousRegistry){
          if(!previous||typeof previous!=='object'||!previous.id)continue;
          if(proposedIds.has(String(previous.id)))continue;
          const references=locationReferences(next.world,previous,normalizedRegistry);
          if(references.length)throw new HttpError(409,'location_referenced',`地点 ${previous.name||previous.id} 仍被存档资料引用：${references.map((item)=>item.path).join('、')}。请先修正引用或保留该地点。`,{location_id:String(previous.id),references});
        }
      }
      next.world.locationRegistry=normalizedRegistry;
      if(patch.location!=null){
        const location=canonicalStoryLocationValue(locationValue(patch.location,next.world.location),next.world.locationRegistry);
        const rosterDestination=location.path.length&&next.world.characters.some(character=>sameScene(characterLocation(character),location,next.world.useSceneIds!==false));
        next.world.location=rosterDestination&&next.world.locationRegistry.length&&!next.world.locationRegistry.some(entry=>sameScene(location,entry,next.world.useSceneIds!==false,next.world.locationRegistry))
          ? validateStoryLocation({path:location.path},next.world,true) : location;
        next.world.location_initialized=true;
      }
      canonicalizeStoryLocationReferences(next.world);
      if(!validateLocationRegistry(next.world.locationRegistry||[]).valid)throw new HttpError(422,'location_registry_invalid','地点库无效，编辑没有提交。');
      if(!validateSpatialLinks(next.world.spatialLinks||[],next.world.locationRegistry||[]).valid)throw new HttpError(422,'spatial_links_invalid','空间连接无效，编辑没有提交。');
      if(Object.hasOwn(patch,'location')&&next.world.locationRegistry?.length&&!next.world.locationRegistry.some((entry)=>sameScene(next.world.location,entry,next.world.useSceneIds!==false,next.world.locationRegistry)))throw new HttpError(422,'unknown_location','玩家位置不在已知地点库中。');
      next.world.player.location=clone(next.world.location);
    }else if(target==='temporary_npc'){
      const operation=String(patch.op||'');
      if(operation==='create'){
        const allowed=new Set(['op','name','role','description','location','appearance','body','behavior','expression']);
        if(Object.keys(patch).some((key)=>!allowed.has(key)))throw new HttpError(400,'npc_edit_field_invalid','临时 NPC 创建包含不支持的字段。');
        const name=String(patch.name||'').trim(),role=String(patch.role||'').trim(),description=String(patch.description||'').trim();
        if(!name||name.length>120||role.length>160||description.length>1200)throw new HttpError(400,'npc_profile_invalid','临时 NPC 姓名、身份或简介无效。');
        if(next.world.characters.filter(c=>isActiveTemporaryNpc(c)&&!c.temporaryNpc.pinned).length>=12)throw new HttpError(422,'npc_limit','每个故事最多同时保留 12 名临时 NPC。');
        const location=patch.location?canonicalStoryLocationValue(locationValue(patch.location,next.world.location),next.world.locationRegistry||[]):clone(next.world.location);
        if(next.world.locationRegistry?.length&&!next.world.locationRegistry.some((entry)=>sameScene(location,entry,next.world.useSceneIds!==false,next.world.locationRegistry)))throw new HttpError(422,'unknown_location','临时 NPC 位置不在地点库中。');
        next.world.characters.push({id:`npc_${randomUUID()}`,fixed:{name,role,description},temporary:{behavior:'等待与玩家互动',expression:'',psychology:''},variable:{relationship:{affection:0,trust:0,familiarity:0},memories:[]},location,present:true,sceneParticipation:{mode:'local'},temporaryNpc:{status:'active',createdTurn:Number(next.world.turn)||0,remainingTurns:TEMPORARY_NPC_GRACE_TURNS,provenance:{created_by:'user'}}});
        supplementNpc(next.world.characters.at(-1),patch,{created_by:'user'});
      }else if(['dismiss','pin','unpin','update'].includes(operation)){
        const id=String(payload.character_id||'');
        const character=next.world.characters.find((item)=>String(item.id)===id);
        if(!character?.temporaryNpc||(!isActiveTemporaryNpc(character)&&!character.temporaryNpc.pinned))throw new HttpError(404,'temporary_npc_not_found','临时 NPC 不存在或已经退场。');
        if(operation==='update')supplementNpc(character,patch,{created_by:'user'});
        else if(operation==='pin'||operation==='unpin'){
          character.temporaryNpc.pinned=operation==='pin';
          character.temporaryNpc.remainingTurns=TEMPORARY_NPC_GRACE_TURNS;
        }else{
          if(character.temporaryNpc.pinned)throw new HttpError(409,'npc_pinned','请先取消固定。');
          character.temporaryNpc.status='dismissed';character.temporaryNpc.dismissedTurn=(Number(next.world.turn)||0)+1;character.present=false;
        }
      }else throw new HttpError(400,'npc_operation_invalid','请使用创建、补充、固定、取消固定或退场操作。');
    }else if(target==='character'){
      const id=String(payload.character_id||'');
      const character=next.world.characters.find((item)=>String(item.id)===id);
      if(!character)throw new HttpError(404,'character_not_found','角色不存在。');
      const inference=internal.inference||null;
      if(inference){
        const field=String(inference.field||'');
        if(String(inference.character_id||id)!==id||!isCharacterInferenceAllowedPath(field)||!isControlledCharacterStatePath(field))throw new HttpError(400,'inference_application_invalid','推定应用目标无效。');
        if(String(inference.job_id||'').length<8||!inferenceRangeMatches(next,inference.source_range||{}))throw new HttpError(409,'inference_source_changed','候选来源不再是当前已解锁原文窗口；没有应用。');
        const window=next.cursor?.active_window;
        if(typeof window?.text!=='string'||Array.from(window.text).length!==Number(inference.source_range.end)-Number(inference.source_range.start))throw new HttpError(409,'inference_source_changed','当前原文窗口长度与候选来源不符；没有应用。');
        const currentView=projectCharacterAtSource(character,storyMemoryCursor(story,{chapter_index:Number(next.cursor?.chapter_index||0),active_end:Number(window.consumption_range?.end??next.cursor?.next_offset??0),document_revision:next.source_binding?.document_revision}),{audience:'story_reader',sourceRevision:next.source_binding?.document_revision,branchId:story.current_branch_id,requireKnown:false});
        const unavailable=(currentView?.unavailable_paths||[]).find((item)=>item.path===field||field.startsWith(`${item.path}.`));
        if(unavailable)throw new HttpError(409,unavailable.status==='future'?'inference_field_future':'inference_field_unverified',unavailable.status==='future'?'该字段已有未来时点资料，当前不能应用。':'该字段已有无法核实的旧资料，当前不能应用。');
        const currentValue=valueAtPath(currentView,field);
        if(currentValue!==undefined&&currentValue!==null&&String(currentValue).trim())throw new HttpError(409,'inference_field_not_missing','该字段已有当前可见值；候选没有应用。');
        const references=inference.provenance?.evidence_refs;
        const evidence=inference.source_evidence;
        if(!inference.provenance||inference.provenance.certainty!=='inferred'||inference.provenance.origin!=='generation'||!String(inference.provenance.rationale||'').trim()||!Array.isArray(references)||!references.includes(`inference_job:${inference.job_id}`)||!evidence||typeof evidence!=='object'||Array.isArray(evidence)||!Object.keys(evidence).length)throw new HttpError(422,'inference_provenance_invalid','推定候选缺少完整来源记录。');
        for(const [reference,item] of Object.entries(evidence)){
          const coordinate=item?.coordinate||{};
          if(item?.id!==reference||!String(item?.quote||'').trim()||coordinate.document_id!==inference.source_range.document_id||coordinate.document_revision!==inference.source_range.document_revision||coordinate.chapter_id!==inference.source_range.chapter_id||Number(coordinate.chapter_index)!==Number(inference.source_range.chapter_index)||Number(coordinate.start)<Number(inference.source_range.start)||Number(coordinate.end)>Number(inference.source_range.end)||Number(coordinate.end)<=Number(coordinate.start)||!references.includes(reference))throw new HttpError(422,'inference_provenance_invalid','推定引用不在已解锁原文窗口内。');
        }
      }
      const allowed=new Set(['fixed','temporary','variable','location','present','sceneParticipation','story_role','developmentAdditions','confirm_legacy_clothing_conversion','extra','field_locks']);
      if(Object.keys(patch).some((key)=>!allowed.has(key)))throw new HttpError(400,'character_edit_field_invalid','角色编辑包含不支持的字段。');
      if(patch.fixed!=null&&(!patch.fixed||typeof patch.fixed!=='object'||Array.isArray(patch.fixed)))throw new HttpError(400,'character_edit_invalid','fixed 必须是对象。');
      if(patch.temporary!=null&&(!patch.temporary||typeof patch.temporary!=='object'||Array.isArray(patch.temporary)))throw new HttpError(400,'character_edit_invalid','temporary 必须是对象。');
      if(patch.variable!=null&&(!patch.variable||typeof patch.variable!=='object'||Array.isArray(patch.variable)))throw new HttpError(400,'character_edit_invalid','variable 必须是对象。');
      if(Object.hasOwn(patch,'extra')){
        if(!patch.extra||typeof patch.extra!=='object'||Array.isArray(patch.extra)||Buffer.byteLength(JSON.stringify(patch.extra))>65536)throw new HttpError(400,'character_extra_invalid','补充资料必须是最多64KiB的JSON对象。');
        if(Object.keys(patch.extra).some((key)=>['chuanshu','legacy','__proto__','constructor','prototype'].includes(key)))throw new HttpError(400,'character_extra_reserved','来源与兼容记录由系统维护，请只修改自定义补充字段。');
        const previousExtra=character.extra&&typeof character.extra==='object'&&!Array.isArray(character.extra)?character.extra:{};
        const custom=Object.fromEntries(Object.entries(previousExtra).filter(([key])=>!['chuanshu','legacy'].includes(key)));
        if(!sameValue(custom,patch.extra)){
          character.extra={...clone(patch.extra),...Object.fromEntries(Object.entries(previousExtra).filter(([key])=>['chuanshu','legacy'].includes(key)))};
          editFieldDiff.push({path:'extra',before:clone(custom),after:clone(patch.extra)});
        }
      }
      const fixedFields=new Set(['name','gender','role','description','background','firstMessage','age','mbti','personalityKeywords','identityKeywords','hairColor','appearance','body']);
      const temporaryFields=new Set(['behavior','expression','expressionKey','psychology','pose','holdingItem','effects','scheduleExceptions']);
      const variableFields=new Set(['hairStyle','clothing','attitude','relationship','intimacy','socialIdentity','residentLocation','effects','memories','possibilities','sceneActivity','development']);
      const fixed=patch.fixed||{};
      if(Object.keys(fixed).some((key)=>!fixedFields.has(key)))throw new HttpError(400,'character_edit_field_invalid','固定资料编辑包含不支持的字段。');
      for(const key of fixedFields)if(Object.hasOwn(fixed,key)&&!['personalityKeywords','identityKeywords'].includes(key)&&typeof fixed[key]!=='string')throw new HttpError(400,'character_fixed_field_invalid',`${key} 必须是文本。`);
      for(const key of ['personalityKeywords','identityKeywords'])if(Object.hasOwn(fixed,key)&&(!Array.isArray(fixed[key])||fixed[key].some((item)=>typeof item!=='string')))throw new HttpError(400,'character_fixed_field_invalid',`${key} 必须是文本列表。`);
      const nextFixed={...(character.fixed||{}),...clone(fixed)};
      if(!String(nextFixed.name||'').trim())throw new HttpError(422,'character_name_required','角色姓名不能为空。');
      if(Object.keys(patch.temporary||{}).some((key)=>!temporaryFields.has(key))||Object.keys(patch.variable||{}).some((key)=>!variableFields.has(key)))throw new HttpError(400,'character_edit_field_invalid','角色动态编辑包含不支持的字段。');
      if(Object.hasOwn(patch.variable||{},'clothing')){
        if(!patch.variable.clothing||typeof patch.variable.clothing!=='object'||Array.isArray(patch.variable.clothing))throw new HttpError(400,'clothing_patch_invalid','新衣装编辑必须使用八层文字对象。旧版衣着文本请先在详情中确认分层。');
        const clothingValidation=validateCharacterClothingPatch(patch.variable.clothing);
        if(!clothingValidation.valid)throw new HttpError(400,'clothing_patch_invalid',clothingValidation.errors[0]?.message||'衣装层补丁无效。');
        if(['legacy','invalid'].includes(inspectCharacterClothing(character.variable?.clothing).format)){
          if(patch.confirm_legacy_clothing_conversion!==true)throw new HttpError(409,'legacy_clothing_confirmation_required','旧版衣着描述需先确认转成八层；旧文本会保存在修订记录中。');
          preserveLegacyClothingText(character,{base_revision_id:story.current_revision_id});
        }
      }
      if(Object.hasOwn(patch,'present')&&typeof patch.present!=='boolean')throw new HttpError(400,'character_presence_invalid','角色启用状态必须是布尔值。');
      if(Object.hasOwn(patch,'sceneParticipation')){
        const value=patch.sceneParticipation;
        if(!value||typeof value!=='object'||Array.isArray(value)||!['local','remote','none'].includes(String(value.mode||'')))throw new HttpError(400,'character_participation_invalid','参与状态必须是 local、remote 或 none。');
        if(value.mode==='remote'&&!actorEligible({present:true,location:character.location,sceneParticipation:value,enabled:true,sameScene:false}))throw new HttpError(400,'remote_participation_unestablished','远程参与必须包含由用户或已提交事件建立的完整来源。');
        if(value.mode!=='remote'&&Object.hasOwn(value,'remote'))throw new HttpError(400,'character_participation_invalid','只有远程参与状态可以包含 remote 来源。');
      }
      const desiredVariable={...clone(patch.variable||{})};
      if(Object.hasOwn(desiredVariable,'possibilities')){
        const rows=normalizePossibilities(desiredVariable.possibilities);
        const before=character.variable?.possibilities||[];
        const previousById=new Map(before.map(row=>[row.id,row]));
        for (const row of rows) {
          const prior=previousById.get(row.id);
          // Editing a rule cannot replay a turn or change its source boundary.
          for (const key of ['last_turn_id','known_from','branch_id'])
            if (prior && Object.hasOwn(prior,key)) row[key]=clone(prior[key]);
        }
        if(!sameValue(before,rows)){
          character.variable ??= {};
          character.variable.possibilities=rows;
          editFieldDiff.push({path:'variable.possibilities',before:clone(before),after:clone(rows)});
        }
        delete desiredVariable.possibilities;
      }
      delete desiredVariable.memories;
      delete desiredVariable.development;
      if(Object.hasOwn(desiredVariable,'relationship'))desiredVariable.relationship={...(character.variable?.relationship||{}),...desiredVariable.relationship};

      const changedGroups={
        fixed:changedRecordValues(character.fixed||{},fixed),
        temporary:changedRecordValues(character.temporary||{},patch.temporary||{}),
        variable:changedRecordValues(character.variable||{},desiredVariable)
      };
      const userChangedPaths=inference?[]:Object.entries(changedGroups).flatMap(([group,values])=>changedLeafPaths(character[group]||{},values,group)).filter((path)=>LOCKABLE_CHARACTER_PATHS.has(path));
      if(inference){
        if(patch.field_locks!=null)throw new HttpError(400,'inference_field_locks_invalid','单字段推定不能同时修改字段锁。');
        const changedPaths=[];
        for(const [group,values] of Object.entries(changedGroups))for(const [key,value] of Object.entries(values)){
          if(group==='variable'&&key==='clothing'&&value&&typeof value==='object'){
            for(const layer of Object.keys(value))if(!sameValue(character.variable?.clothing?.[layer],value[layer]))changedPaths.push(`variable.clothing.${layer}`);
          }else if(group==='temporary'&&key==='pose'&&value&&typeof value==='object'){
            for(const leaf of Object.keys(value))if(!sameValue(character.temporary?.pose?.[leaf],value[leaf]))changedPaths.push(`temporary.pose.${leaf}`);
          }else changedPaths.push(`${group}.${key}`);
        }
        if(changedPaths.length!==1||changedPaths[0]!==inference.field)throw new HttpError(400,'inference_patch_mismatch','推定应用只能修改候选对应的一个字段。');
        const extra=character.extra&&typeof character.extra==='object'&&!Array.isArray(character.extra)?character.extra:{};
        const chuanshu=extra.chuanshu&&typeof extra.chuanshu==='object'&&!Array.isArray(extra.chuanshu)?extra.chuanshu:{};
        const sourceEvidence=chuanshu.source_evidence&&typeof chuanshu.source_evidence==='object'&&!Array.isArray(chuanshu.source_evidence)?chuanshu.source_evidence:{};
        character.extra={...extra,chuanshu:{...chuanshu,source_evidence:{...sourceEvidence,...clone(inference.source_evidence)}}};
      }
      for(const [group,values] of Object.entries(changedGroups))for(const [key,value] of Object.entries(values)){
        if(group==='variable'&&key==='clothing'&&value&&typeof value==='object'){
          for(const layer of CHARACTER_CLOTHING_LAYERS)if(!sameValue(character.variable?.clothing?.[layer],value[layer]))editFieldDiff.push({path:`variable.clothing.${layer}`,before:clone(character.variable?.clothing?.[layer]??null),after:clone(value[layer]??null)});
        }else editFieldDiff.push({path:`${group}.${key}`,before:clone(character[group]?.[key]??null),after:clone(value)});
      }
      if(Object.keys(changedGroups.fixed).length||Object.keys(changedGroups.temporary).length||Object.keys(changedGroups.variable).length){
        const knownFrom=patchKnownFrom(next);
        const beforeCount=character.extra?.chuanshu?.character_state?.observations?.length||0;
        const applied=applyCharacterStatePatch(character,Object.fromEntries(Object.entries(changedGroups).filter(([,values])=>Object.keys(values).length)),{
          knownFrom,branchId:story.current_branch_id,origin:'user',certainty:'user',
          ...(inference?{fieldProvenance:{[inference.field]:inference.provenance}}:{})
        });
        if(!applied.valid)throw new HttpError(400,'character_edit_invalid','角色状态补丁不符合共享字段契约。',{errors:applied.errors});
        const observations=character.extra?.chuanshu?.character_state?.observations||[];
        for(const item of observations.slice(beforeCount))pendingObservationIds.push(String(item.id));
      }
      if(Object.hasOwn(patch.variable||{},'memories')){
        const visible=projectCharacterAtSource(character,storyMemoryCursor(story,{chapter_index:Number(next.cursor?.chapter_index||0),active_end:Number(next.cursor?.active_window?.consumption_range?.end??next.cursor?.next_offset??0),document_revision:next.source_binding?.document_revision}),{audience:'story_reader',sourceRevision:next.source_binding?.document_revision,branchId:story.current_branch_id,requireKnown:false});
        const beforeCount=character.extra?.chuanshu?.character_state?.observations?.length||0;
        const knownFrom={...patchKnownFrom(next),offset:Number(next.cursor?.next_offset??next.cursor?.active_window?.consumption_range?.start??0),basis:'manual'};
        applyManualMemoryList(character,patch.variable.memories,visible?.variable?.memories||[],knownFrom,story.current_branch_id,null);
        editFieldDiff.push({path:'variable.memories',before:(visible?.variable?.memories||[]).map((item)=>({id:item.id,text:item.text})),after:(character.variable?.memories||[]).map((item)=>({id:item.id,text:item.text}))});
        const observations=character.extra?.chuanshu?.character_state?.observations||[];
        for(const item of observations.slice(beforeCount))pendingObservationIds.push(String(item.id));
      }
      if(Object.hasOwn(patch,'developmentAdditions')){
        if(!Array.isArray(patch.developmentAdditions)||patch.developmentAdditions.length>20)throw new HttpError(400,'development_invalid','developmentAdditions 必须是最多 20 项的数组。');
        character.variable=character.variable||{};
        character.variable.development=Array.isArray(character.variable.development)?character.variable.development:[];
        const knownFrom=patchKnownFrom(next);
        for(const item of patch.developmentAdditions){
          const kind=String(item?.kind||'');
          const summary=String(item?.summary||'').trim();
          if(!['relationship','identity','goal','capability','outlook'].includes(kind)||!summary||Array.from(summary).length>500)throw new HttpError(400,'development_invalid','成长记录必须使用允许类别，并提供最多 500 码点的摘要。');
          const development={id:randomUUID(),kind,summary,effective_at:clone(knownFrom),known_from:clone(knownFrom),branch_id:story.current_branch_id,evidence_ref_ids:['manual_edit']};
          character.variable.development.push(development);
          const observation=appendCharacterObservation(character,{field:'variable.development',item_id:development.id,value:development,certainty:'user',origin:'user',evidence_refs:['manual_edit'],known_from:knownFrom,effective_at:knownFrom,branch_id:story.current_branch_id});
          if(observation)pendingObservationIds.push(String(observation.id));
          editFieldDiff.push({path:'variable.development',item_id:development.id,before:null,after:clone(development)});
        }
      }
      character.fixed={...(character.fixed||{}),...(Object.keys(changedGroups.fixed).length?clone(changedGroups.fixed):{})};
      if(Object.hasOwn(patch,'story_role')){
        if(!['main','supporting'].includes(patch.story_role))throw new HttpError(400,'character_story_role_invalid','主角标记只能是 main 或 supporting。');
        const extra=character.extra&&typeof character.extra==='object'&&!Array.isArray(character.extra)?character.extra:{};
        if(extra.chuanshu!=null&&(typeof extra.chuanshu!=='object'||Array.isArray(extra.chuanshu)))throw new HttpError(422,'character_namespace_invalid','角色 extra.chuanshu 不是对象。');
        const chuanshu=extra.chuanshu||{};
        character.extra={...extra,chuanshu:{...chuanshu,story_role:patch.story_role,text_state_version:2}};
        editFieldDiff.push({path:'story_role',before:chuanshu.story_role||'supporting',after:patch.story_role});
      }
      for(const key of ['location','present','sceneParticipation'])if(Object.hasOwn(patch,key)){
        const before=clone(character[key]??null);
        character[key]=key==='location'&&patch[key]!=null?canonicalStoryLocationValue(locationValue(patch[key],character.location),next.world.locationRegistry||[]):clone(patch[key]);
        if(!sameValue(before,character[key]))editFieldDiff.push({path:key,before,after:clone(character[key])});
      }
      if(character.variable?.relationship)character.variable.relationship=normalizeRelationship(character.variable.relationship);
      if(patch.location!=null&&next.world.locationRegistry?.length&&!next.world.locationRegistry.some((entry)=>sameScene(character.location,entry,next.world.useSceneIds!==false,next.world.locationRegistry)))throw new HttpError(422,'unknown_location','角色位置不在已知地点库中。');
      if(Object.hasOwn(patch,'location')){
        character.location=canonicalStoryLocationValue(locationValue(character.location,next.world.location),next.world.locationRegistry||[]);
        character.temporary={...character.temporary,location:clone(character.location)};
        if(String(next.world.player?.character_id||'')===id){next.world.location=clone(character.location);next.world.player.location=clone(character.location);}
        const observation=appendCharacterObservation(character,{field:'temporary.location',value:character.location,certainty:'user',origin:'user',known_from:patchKnownFrom(next),effective_at:patchKnownFrom(next),branch_id:story.current_branch_id});
        if(observation)pendingObservationIds.push(String(observation.id));
        editFieldDiff.push({path:'location',before:clone(story.state.world.characters.find((item)=>String(item.id)===id)?.location??null),after:clone(character.location)});
      }
      updateCharacterFieldLocks(character,userChangedPaths,patch.field_locks,story.current_revision_id,{player:String(next.world.player?.character_id||'')===id});
    }else if(target==='assistant_clear'){
      const threadId=String(patch?.thread_id||'main');
      if(threadId!=='main'&&!(next.world.assistant_threads||[]).some((thread)=>String(thread.id||thread.thread_id||thread)===threadId))throw new HttpError(404,'unknown_assistant_thread','指定的对话线程不存在。');
      next.world.messages=(next.world.messages||[]).filter((msg)=>{
        if(msg.type!=='assistant_prompt'&&msg.type!=='assistant_response')return true;
        return (msg.thread_id||msg.metadata?.thread_id||'main')!==threadId;
      });
    }else if(target==='place_memory'){
      if(('enabled' in patch && typeof patch.enabled!=='boolean') || ('favorite' in patch && typeof patch.favorite!=='boolean')
        || ('retentionTurns' in patch && (!Number.isInteger(patch.retentionTurns)||patch.retentionTurns<1||patch.retentionTurns>999)))
        throw new HttpError(400,'invalid_place_setting','地点保留期限须为 1 到 999 个回合，开关和收藏须为布尔值。');
      if(!rememberPlaces(next.world,{patch,references:locationReferences,synchronize:synchronizeLocationPathReferences}))throw new HttpError(409,'place_missing','这条地点记录已过期。');
      editFieldDiff.push({path:'world.placeMemory',before:clone(story.state.world.placeMemory||null),after:clone(next.world.placeMemory)});
    }else if(target==='settings'){
      if(patch.thinking_effort!=null)next.settings.thinking_effort=storyEffort(patch.thinking_effort);
      if(patch.advance_mode!=null) {
        if(!['auto','codepoints'].includes(patch.advance_mode)) throw new HttpError(400,'advance_policy_invalid','请选择按步长或按码点推进。');
        next.settings.advance_mode=patch.advance_mode;
      }
      if(patch.model_source_window_chars!=null) {
        const chars=Number(patch.model_source_window_chars);
        if(!Number.isSafeInteger(chars)||chars<0||(chars>0&&chars<50)||chars>20000) throw new HttpError(400,'model_source_window_size_invalid','模型原文窗口可设为 0，或 50 到 20,000 个码点。');
        next.settings.model_source_window_chars=chars||DEFAULT_MODEL_SOURCE_WINDOW_CHARS;
      }
      if(patch.step_mode!=null) next.settings.step_mode = patch.step_mode === 'paragraphs' ? 'paragraphs' : 'chars';
      if(patch.advance_chars!=null) {
        const chars = Number(patch.advance_chars);
        if(!Number.isSafeInteger(chars) || chars < 50 || chars > 20000) throw new HttpError(400, 'source_window_size_invalid', '推进字数步长必须在 50 到 20,000 之间。');
        next.settings.advance_chars = chars;
      }
      if(patch.advance_paragraphs!=null) {
        const paras = Number(patch.advance_paragraphs);
        if(!Number.isSafeInteger(paras) || paras < 1 || paras > 50) throw new HttpError(400, 'advance_paragraphs_invalid', '推进段落步长必须在 1 到 50 之间。');
        next.settings.advance_paragraphs = paras;
      }
      if(!next.cursor.chapter_end && ['step_mode','advance_chars','advance_paragraphs'].some(key=>next.settings[key]!==story.state.settings[key])){
        const range=next.cursor.active_window?.consumption_range;
        const {document,chapter}=await this.#documentChapter(ownerId,story.document_id,next.source_binding.document_revision,next.cursor.chapter_index);
        const source={...document,source_revision:next.source_binding.document_revision,normalizer_version:next.source_binding.normalizer_version||document.normalizer_version};
        next.cursor.active_window=createWindow(chapter,source,range?.start??next.cursor.next_offset,next.settings);
      }
      if(patch.context_budget_tokens!=null) next.settings.context_budget_tokens = Math.max(1000, Number(patch.context_budget_tokens) || 24000);
      if(patch.history_turns!=null) {
        const historyTurns=Number(patch.history_turns);
        next.settings.history_turns=Number.isFinite(historyTurns)?Math.max(0,Math.trunc(historyTurns)):5;
      }
      next.settings_revision = (next.settings_revision || 1) + 1;
      editFieldDiff.push({path:'settings',before:clone(story.state.settings),after:clone(next.settings)});
    }else throw new HttpError(400,'story_edit_target_invalid','target 必须是 player、world、character、numeric、settings、place_memory、add_character、refresh_character、remove_character、temporary_npc、或 assistant_clear。');
    if(next.world.character_policy==='rumu-runtime-v2'){
      synchronizeStoryLocations(next.world);
      canonicalizeStoryLocationReferences(next.world);
    }
    if(['world','player','character'].includes(target))retireExtras(next.world);
    if(target!=='place_memory' && (JSON.stringify(story.state.world.location)!==JSON.stringify(next.world.location)
      || (target==='world' && Object.hasOwn(patch,'locationRegistry'))))
      rememberPlaces(next.world,{previous:story.state.world,references:locationReferences});
    next.generation_epoch+=1;
    next.revision=story.revision+1;
    next.world.messages.push({id:randomUUID(),role:'assistant',type:'edit',content:internal.actionSummary?`已应用助手建议：${String(internal.actionSummary).slice(0,500)}`:target==='remove_character'?`已从本档删除角色「${editFieldDiff.at(-1).name}」。`:`已保存 ${target} 状态编辑。`,timestamp:now(),...(editFieldDiff.length?{field_diff:editFieldDiff}:{}),...(target==='character'&&payload.character_id?{character_id:String(payload.character_id)}:{}),...(internal.actionId?{assistant_action_id:internal.actionId}:{}),...(internal.actionMetadata&&typeof internal.actionMetadata==='object'?structuredClone(internal.actionMetadata):{})});
    let receiptStatement=null;
    let revisionId=randomUUID();
    if(internal.assistantReceipt){
      const receipt=internal.assistantReceipt;
      const requestId=String(receipt.requestId||'').trim();
      const requestHash=String(receipt.requestHash||'');
      if(!internal.actionId||requestId!==internal.actionId||requestId.length>200||!/^[a-f0-9]{64}$/u.test(requestHash)||!Number.isSafeInteger(receipt.actionIndex)||receipt.actionIndex<0||!String(receipt.messageId||''))throw new HttpError(400,'assistant_action_receipt_invalid','助手操作回执参数无效。');
      const changes=[];
      if(!collectAssistantEditChanges(story.state,next,[],changes)||!changes.length)throw new HttpError(409,'assistant_action_noop','这项建议不会改变当前存档；没有提交。');
      const undoData={version:1,mode:'story_snapshot',operation_type:String(receipt.operationType||'assistant_action'),undoable:true,parent_revision_id:story.current_revision_id,expected_revision:next.revision,branch_id:story.current_branch_id,generation_epoch:next.generation_epoch,message_id:String(receipt.messageId),action_index:receipt.actionIndex,changes};
      if(Buffer.byteLength(canonicalJson(undoData),'utf8')>2*1024*1024)throw new HttpError(409,'assistant_action_preview_only','实际差异过大，无法安全保存撤销回执；建议只显示预览。');
      receiptStatement=({id,stamp})=>({
        sql:'INSERT INTO authoring_command_receipts(owner_id,story_id,request_id,request_hash,command_ids_json,revision_id,undo_data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
        params:[ownerId,sessionId,requestId,requestHash,JSON.stringify([requestId]),id,canonicalJson(undoData),stamp],
        expectChanges:1,
      });
      if(Array.isArray(receipt.statements)&&receipt.statements.length){
        const insertReceipt=receiptStatement;
        receiptStatement=(context)=>[insertReceipt(context),...receipt.statements];
      }
    }
    if(target==='assistant_clear')receiptStatement=()=>({sql:"UPDATE jobs SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,cancel_requested=1,updated_at=? WHERE owner_id=? AND idempotency_scope=? AND status IN ('queued','running','validating')",params:[now(),ownerId,`story-assistant:${sessionId}:${String(patch?.thread_id||'main')}`]});
    try {
      const saved = await this.#saveRevision(ownerId,story,next,'manual_edit',story.current_branch_id,{observationIds:pendingObservationIds,revisionId,receiptStatement});
      if ((target === 'world' && (Object.hasOwn(patch, 'memoryConfig') || Object.hasOwn(patch, 'memories'))) || (target === 'character' && patch.variable?.memories) || target === 'add_character') {
        this.storyMemory?.scheduleAutoCompress?.(ownerId, sessionId)?.catch?.(() => {});
      }
      return saved;
    } catch(error) {
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'story_revision_conflict','故事已被其他操作更新；请刷新后重试。');
      throw error;
    }
  }

  async #chapterNavigationData(ownerId,story) {
    const {document,chapter}=await this.#documentChapter(ownerId,story.document_id,story.state.source_binding.document_revision,story.state.cursor.chapter_index);
    const boundDocument={...document,source_revision:story.state.source_binding.document_revision,normalizer_version:story.state.source_binding.normalizer_version||document.normalizer_version};
    const artifact=await this.db.get(`SELECT a.* FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=? AND x.deleted_at IS NULL`,[ownerId,story.document_id,`chapter:${chapter.id}`]);
    const data=artifact?JSON.parse(artifact.data_json):null;
    if(!data?.chapter_segments?.length)throw new HttpError(409,'chapter_segments_missing','本章没有已保存的分段，请使用原文窗口推进。');
    if(data.source?.document_revision!==story.state.source_binding.document_revision||data.chapter?.chapter_id!==chapter.id)throw new HttpError(409,'chapter_navigation_source_changed','章节资料与故事固定原文不一致。');
    let segments;
    try{segments=normalizeChapterSegments(data.chapter_segments,{text:chapter.text,document_id:story.document_id,source_revision:story.state.source_binding.document_revision,chapter_id:chapter.id,chapter_index:chapter.chapter_index});}
    catch(error){throw new HttpError(422,'chapter_segments_invalid',error.message);}
    return {document:boundDocument,chapter,artifact,segments};
  }

  #navigationState(state,chapterId,segments,branchId) {
    const previous=state.segment_navigation||{};
    const offset=state.cursor.active_window?.consumption_range?.start??state.cursor.next_offset??0;
    const config=previous.chapters?.[chapterId]||{};
    const anchor=navigationAnchor(previous.anchor,{chapter_id:chapterId,source_revision:state.source_binding.document_revision,segments,offset,elapsed_minutes:Number(state.world.elapsed_minutes)||0,branch_id:branchId});
    const sameScope=previous.anchor?.branch_id===branchId&&previous.anchor?.source_revision===state.source_binding.document_revision;
    return {chapters:{...(previous.chapters||{})},anchor,triggered:sameScope?(previous.triggered||[]):[],receipts:(previous.receipts||[]).filter((receipt)=>receipt.branch_id===branchId&&receipt.source_revision===state.source_binding.document_revision),config,offset};
  }

  async chapterNavigation(ownerId,sessionId) {
    const story=await this.get(ownerId,sessionId);
    const {chapter,artifact,segments}=await this.#chapterNavigationData(ownerId,story);
    const navigation=this.#navigationState(story.state,chapter.id,segments,story.current_branch_id);
    const options=navigationOptions({segments,rules:navigation.config.rules||[],world:story.state.world,anchor:navigation.anchor,offset:navigation.offset,triggered:navigation.triggered.filter((id)=>id.startsWith(`${chapter.id}:`)).map((id)=>id.slice(chapter.id.length+1))});
    const head=await this.db.get('SELECT kind FROM session_revisions WHERE id=? AND session_id=?',[story.current_revision_id,story.id]);
    return {can_undo:head?.kind==='segment_navigation',story_id:story.id,base_revision:story.revision,source_revision:story.state.source_binding.document_revision,artifact_id:artifact.id,segments,anchor:navigation.anchor,rules:navigation.config.rules||[],options,receipts:navigation.receipts};
  }

  async configureChapterNavigation(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后编辑条件。');
    const {chapter,artifact,segments}=await this.#chapterNavigationData(ownerId,story);
    if(payload.artifact_id!==artifact.id)throw new HttpError(409,'chapter_navigation_artifact_changed','章节资料已更新，请刷新。');
    let rules;
    try{rules=normalizeNavigationRules(payload.rules,segments,story.state.world.events);}
    catch(error){throw new HttpError(400,'chapter_navigation_rules_invalid',error.message);}
    const next=clone(story.state),navigation=this.#navigationState(next,chapter.id,segments,story.current_branch_id);
    navigation.chapters[chapter.id]={artifact_id:artifact.id,segments,rules};
    delete navigation.config;delete navigation.offset;
    next.segment_navigation=navigation;
    next.generation_epoch+=1;
    return this.commitPreparedRevision(ownerId,story,next,{kind:'chapter_navigation_rules',statements:[{sql:'UPDATE artifact_aliases SET artifact_id=artifact_id WHERE owner_id=? AND document_id=? AND logical_key=? AND artifact_id=? AND deleted_at IS NULL',params:[ownerId,story.document_id,`chapter:${chapter.id}`,artifact.id],expectChanges:1}]});
  }

  #moveToSegment(state,{document,chapter,segments,target,rule=null,branchId}) {
    const offset=state.cursor.active_window?.consumption_range?.start??state.cursor.next_offset??0;
    if(target.source_ref.start<=offset)throw new HttpError(409,'chapter_navigation_not_forward','只允许跳到当前章的后续段落。');
    const navigation=this.#navigationState(state,chapter.id,segments,branchId);
    const cost=rule?.time_cost_minutes||0;
    if(cost){state.world.elapsed_minutes=(Number(state.world.elapsed_minutes)||0)+cost;state.world.time=advanceWorldTime(state.world.time,cost);}
    const opening=createWindow(chapter,document,target.source_ref.start,state.settings);
    state.cursor={...state.cursor,next_offset:target.source_ref.start,chapter_end:false,last_consumed_window:state.cursor.last_consumed_window,opening_window:opening,active_window:opening};
    const receipt={id:randomUUID(),branch_id:branchId,chapter_id:chapter.id,source_revision:state.source_binding.document_revision,target_segment_id:target.id,rule_id:rule?.id||null,skipped:{start:offset,end:target.source_ref.start,kind:'skipped'},elapsed_minutes:Number(state.world.elapsed_minutes)||0,time_cost_minutes:cost};
    navigation.anchor=navigationAnchor(navigation.anchor,{chapter_id:chapter.id,source_revision:state.source_binding.document_revision,segments,offset:target.source_ref.start,elapsed_minutes:Number(state.world.elapsed_minutes)||0,branch_id:branchId});
    if(rule)navigation.triggered=[...new Set([...navigation.triggered,`${chapter.id}:${rule.id}`])];
    navigation.receipts=[...navigation.receipts,receipt];
    delete navigation.config;delete navigation.offset;
    state.segment_navigation=navigation;
    state.world.messages.push({id:randomUUID(),role:'system',type:'navigation',content:`已从原文码点 ${offset} 快进至「${target.title}」(${target.source_ref.start})，略过内容未记作实际经历。${cost?`明确等待 ${cost} 分钟。`:''}`,timestamp:now(),navigation_receipt:receipt});
    return receipt;
  }

  async previewSegmentNavigation(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后预览。');
    const {document,chapter,artifact,segments}=await this.#chapterNavigationData(ownerId,story);
    if(payload.artifact_id!==artifact.id)throw new HttpError(409,'chapter_navigation_artifact_changed','章节资料已更新，请刷新。');
    const navigation=this.#navigationState(story.state,chapter.id,segments,story.current_branch_id);
    const rules=navigation.config.rules||[];
    const target=segments.find((segment)=>segment.id===payload.target_segment_id);
    if(!target)throw new HttpError(400,'chapter_navigation_target_invalid','目标必须是当前章的分段。');
    let rule=null;
    if(payload.rule_id){
      const option=navigationOptions({segments,rules,world:story.state.world,anchor:navigation.anchor,offset:navigation.offset,triggered:navigation.triggered.filter((id)=>id.startsWith(`${chapter.id}:`)).map((id)=>id.slice(chapter.id.length+1))}).find((item)=>item.rule.id===payload.rule_id);
      if(!option?.satisfied||option.target.id!==target.id)throw new HttpError(409,'chapter_navigation_condition_not_met',option?.reason||'条件不满足。');
      rule=option.rule;
    }
    if(target.source_ref.start<=navigation.offset)throw new HttpError(409,'chapter_navigation_not_forward','只允许跳到本章后续段。');
    const binding={story_id:story.id,revision_id:story.current_revision_id,artifact_id:artifact.id,target_segment_id:target.id,rule_id:rule?.id||null};
    return {base_revision:story.revision,artifact_id:artifact.id,preview_id:sha256(canonicalJson(binding)),target,rule,skipped:{start:navigation.offset,end:target.source_ref.start,kind:'skipped'},target_window:createWindow(chapter,document,target.source_ref.start,story.state.settings),time_cost_minutes:rule?.time_cost_minutes||0};
  }

  async confirmSegmentNavigation(ownerId,sessionId,payload) {
    const preview=await this.previewSegmentNavigation(ownerId,sessionId,payload);
    if(payload.preview_id!==preview.preview_id)throw new HttpError(409,'chapter_navigation_preview_changed','快进预览已变化，请重新核对。');
    const story=await this.get(ownerId,sessionId);
    if(story.revision!==preview.base_revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请重新预览。');
    const {document,chapter,artifact,segments}=await this.#chapterNavigationData(ownerId,story);
    if(artifact.id!==preview.artifact_id)throw new HttpError(409,'chapter_navigation_artifact_changed','章节资料已更新，请重新预览。');
    const next=clone(story.state);
    this.#moveToSegment(next,{document,chapter,segments,target:preview.target,rule:preview.rule,branchId:story.current_branch_id});
    next.generation_epoch+=1;
    return this.commitPreparedRevision(ownerId,story,next,{kind:'segment_navigation',statements:[{sql:'UPDATE artifact_aliases SET artifact_id=artifact_id WHERE owner_id=? AND document_id=? AND logical_key=? AND artifact_id=? AND deleted_at IS NULL',params:[ownerId,story.document_id,`chapter:${chapter.id}`,artifact.id],expectChanges:1}]});
  }

  async undoSegmentNavigation(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后撤回。');
    const head=await this.db.get('SELECT kind,parent_revision_id FROM session_revisions WHERE id=? AND session_id=?',[story.current_revision_id,story.id]);
    if(head?.kind!=='segment_navigation')throw new HttpError(409,'segment_navigation_undo_conflict','快进之后已有其他修改；请使用检查点恢复，自动快进随剧情回合撤回。');
    const parent=await this.db.get('SELECT state_json FROM session_revisions WHERE id=? AND session_id=?',[head.parent_revision_id,story.id]);
    const restored=JSON.parse(parent.state_json);
    restored.generation_epoch=Number(story.state.generation_epoch||0)+1;
    return this.commitPreparedRevision(ownerId,story,restored,{kind:'undo_segment_navigation'});
  }

  async navigate(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    if(Number(payload.base_revision)!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新。');
    const target=Number(payload.chapter_index);
    const {document,chapter}=await this.#documentChapter(ownerId,story.document_id,story.state.source_binding.document_revision,target);
    const branch=`branch_${randomUUID()}`;
    const nextState=clone(story.state);
    if(nextState.world?.roleplayPreparation)delete nextState.world.roleplayPreparation;
    const opening=createWindow(chapter,document,0,nextState.settings);
    nextState.cursor={chapter_index:target,chapter_title:chapter.title,next_offset:0,chapter_end:false,opening_window:opening,last_consumed_window:null,active_window:opening};
    nextState.segment_navigation={...(nextState.segment_navigation||{}),anchor:{chapter_id:chapter.id,source_revision:nextState.source_binding.document_revision,branch_id:branch,chapter_entry_elapsed:Number(nextState.world.elapsed_minutes)||0,segment_entry_elapsed:Number(nextState.world.elapsed_minutes)||0,current_segment_id:null},triggered:[],receipts:[]};
    nextState.branch_id=branch;
    nextState.generation_epoch=Number(story.state.generation_epoch||0)+1;
    nextState.revision=story.revision+1;
    const revisionId=randomUUID(),stamp=now(),stateJson=canonicalJson(stripDerivedMemoryScopes(nextState)),stateHash=sha256(stateJson);
    await this.db.batch([
      {sql:'INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',params:[revisionId,sessionId,branch,nextState.revision,story.current_revision_id,'jump_chapter',stateJson,stateHash,stamp],expectChanges:1},
      {sql:'UPDATE sessions SET current_revision_id=?,current_branch_id=?,generation_epoch=?,updated_at=? WHERE id=? AND owner_id=? AND current_revision_id=? AND generation_epoch=?',params:[revisionId,branch,nextState.generation_epoch,stamp,sessionId,ownerId,story.current_revision_id,story.state.generation_epoch],expectChanges:1},
      {sql:'INSERT INTO navigation_refs(id,session_id,branch_id,revision_id,source_chapter_index,source_offset,created_at) VALUES(?,?,?,?,?,?,?)',params:[randomUUID(),sessionId,branch,revisionId,target,0,stamp]}
    ]);
    return this.get(ownerId,sessionId);
  }

  // Read the source story through the same owner and cursor as the character viewer.
  // Old observations, prompt settings, locations and bound player IDs never travel.
  transferCast(story) {
    const state=story.state, point=patchKnownFrom(state);
    const cast=[];
    for(const c of state.world.characters){
      const meta=c.extra?.chuanshu||{};
      if(c.temporaryNpc && !c.temporaryNpc.pinned && !(meta.followed && isActiveTemporaryNpc(c)))continue;
      const view=projectCharacterAtSource(c,storyMemoryCursor(story,{...point,active_end:point.offset}),{audience:'story_reader',requireKnown:false,
        sourceRevision:point.document_revision,branchId:story.current_branch_id});
      if(!view)continue;
      cast.push({c,view,label:{id:String(c.id),name:view.fixed.name,role:view.fixed.role||'',
        kind:c.temporaryNpc?(c.temporaryNpc.pinned?'已固定 NPC':'已关注 NPC'):'角色实例',
        memory_count:view.variable.memories?.length||0,possibility_count:c.variable?.possibilities?.length||0}});
    }
    return cast;
  }

  async transferOptions(ownerId,sourceId){
    const source=await this.get(ownerId,sourceId);
    return {source_revision_id:source.current_revision_id,characters:this.transferCast(source).map(row=>row.label)};
  }

  async #appendWorkspaceRoles(ownerId,workspaceId,documentId,world,refs,branchId,revisionId) {
    if(refs==null || (Array.isArray(refs)&&!refs.length))return [];
    if(!Array.isArray(refs) || refs.length+world.characters.length>100)
      throw new HttpError(400,'character_limit','单个故事最多加入 100 名角色。');
    const norm=value=>String(value||'').normalize('NFC').trim().toLocaleLowerCase();
    const names=new Set(world.characters.map(c=>norm(c.fixed?.name||c.name)));
    const guards=[];
    for(const ref of refs){
      const {card,guard,origin}=await this.cards.prepareWorkspaceRole(ownerId,workspaceId,documentId,ref);
      const name=String(card.fixed.name).trim();
      if(!name || names.has(norm(name)))throw new HttpError(409,'character_name_conflict','名册里已有同名角色「'+name+'」，没有重复加入。');
      names.add(norm(name));
      const variable=clone(card.variable||{});
      const temporary=clone(card.temporary||{});
      for(const field of ['effects','sceneActivity','development'])delete variable[field];
      delete temporary.effects;delete temporary.scheduleExceptions;
      variable.memories=(Array.isArray(variable.memories)?variable.memories:[]).map(item=>({
        id:randomUUID(),source:'manual',text:String(item?.text??item?.content??(typeof item==='string'?item:'')).trim()
      })).filter(item=>item.text);
      variable.possibilities=normalizePossibilities(variable.possibilities||[]);
      const addedInstanceId=randomUUID();
      const added={id:addedInstanceId,fixed:{...clone(card.fixed),name},variable,
        temporary:{...temporary,present:true},present:true,location:clone(card.location),
        extra:{chuanshu:{workspace_origin:origin,instance_id:addedInstanceId,instance_active:true,profile_prepared:true}}};
      // A home is part of the reusable card. Keep its readable path (also
      // an explicit empty one), without importing another story's registry IDs.
      if(variable.residentLocation && typeof variable.residentLocation==='object') {
        const home=variable.residentLocation;
        const path=Array.isArray(home.path)?home.path:Array.isArray(home)?home:[];
        const label=String(home.label || home.name || '').trim();
        variable.residentLocation={path:path.length?path:label?[label]:[]};
      }
      placeNewRosterCharacter(world,added);
      const locks=effectiveCharacterFieldLocks(card,branchId);
      updateCharacterFieldLocks(added,Object.keys(locks).filter(k=>locks[k]?.locked&&!k.endsWith('.location')),null,revisionId);
      world.characters.push(added);
      guards.push(guard);
    }
    world.character_policy='rumu-runtime-v2';
    world.known_character_ids=[...new Set([...(world.known_character_ids||[]),...world.characters.slice(-refs.length).map(c=>c.id)])];
    return guards;
  }

  async addWorkspaceRole(ownerId,storyId,body) {
    const story=await this.get(ownerId,storyId);
    if(story.revision!==body.base_revision || story.workspace_id!==body.workspace_id)
      throw new HttpError(409,'story_revision_conflict','当前工作区或存档已变化，请重新打开仓库。');
    const next=clone(story.state), revisionId=randomUUID();
    const statements=await this.#appendWorkspaceRoles(ownerId,story.workspace_id,story.document_id,next.world,[body.role],story.current_branch_id,revisionId);
    next.generation_epoch+=1;
    const saved=await this.commitPreparedRevision(ownerId,story,next,{statements,revisionId});
    this.storyMemory?.scheduleAutoCompress?.(ownerId,story.id)?.catch?.(()=>{});
    return saved;
  }

  async transferCharacters(ownerId,sessionId,payload){
    const {source_id:sourceId,source_revision_id:sourceRevision,characters}=payload;
    if(!sourceId||sourceId===sessionId||!Array.isArray(characters)||!characters.length||characters.length>100)
      throw new HttpError(400,'transfer_selection','请选择另一个存档中的角色。');
    const [source,target]=await Promise.all([this.get(ownerId,sourceId),this.get(ownerId,sessionId)]);
    const conflict=()=>new HttpError(409,'transfer_changed','来源或目标存档已更新，请重新选择要引渡的角色。');
    if(source.current_revision_id!==sourceRevision||target.current_revision_id!==payload.target_revision_id)throw conflict();
    const next=clone(target.state),world=next.world,revisionId=randomUUID();
    if(world.characters.length+characters.length>100)throw new HttpError(400,'character_limit','引渡后名册将超过 100 人。');
    const candidates=new Map(this.transferCast(source).map(row=>[row.label.id,row]));
    const nameKey=name=>String(name||'').trim().normalize('NFC').toLowerCase();
    const names=new Set(world.characters.map(c=>nameKey(c.fixed?.name||c.name)));
    const imported=[];
    for(const choice of characters){
      const row=candidates.get(choice?.id);
      if(!row)throw new HttpError(400,'transfer_unavailable','所选角色不可引渡，或已被重复选择。');
      candidates.delete(choice.id);
      const {c,view}=row;
      const name=String(choice.name??view.fixed.name).trim();
      if(!name||name.length>120||names.has(nameKey(name)))throw new HttpError(409,'transfer_name','角色姓名为空、过长或同名，请修改引渡后的名字。');
      names.add(nameKey(name));
      const origin=c.extra?.chuanshu||{};
      // The reading projection may omit stable profile fields anchored later in the book.
      // Only timeline-dependent information must follow the source reading cursor.
      const variable={...clone(view.variable),...clone(c.variable||{})};
      for(const key of ['residentLocation','effects','sceneActivity'])delete variable[key];
      // Memories become independent recollections, with no false citations in this book.
      variable.memories=(view.variable.memories||[]).map(m=>({id:randomUUID(),source:'manual',text:String(m.text??m)}));
      variable.development=(view.variable.development||[]).map(m=>({id:randomUUID(),text:String(m.text??m),known_from:patchKnownFrom(next),branch_id:target.current_branch_id}));
      variable.possibilities=normalizePossibilities((c.variable?.possibilities||[]).map(({condition,prompt,enabled})=>({condition,prompt,enabled})));
      const temporary={...clone(view.temporary),...clone(c.temporary||{})};
      delete temporary.effects;delete temporary.scheduleExceptions;
      temporary.location=clone(world.location);temporary.present=true;
      const card={id:randomUUID(),fixed:{...view.fixed,...clone(c.fixed||{}),name},temporary,variable,location:clone(world.location),present:true,
        sceneParticipation:{mode:'local'},extra:{chuanshu:{instance_active:true,profile_prepared:Boolean(origin.profile_prepared),
          followed:Boolean(origin.followed),story_role:view.story_role,...(origin.context_patterns?{context_patterns:clone(origin.context_patterns)}:{}),
          instance_id:origin.instance_id||randomUUID(),
          ...(origin.workspace_origin?{workspace_origin:clone(origin.workspace_origin)}:{}),
          transfer:{story_id:source.id,revision_id:sourceRevision,character_id:row.label.id}}}};
      const locks=effectiveCharacterFieldLocks(c,source.current_branch_id);
      updateCharacterFieldLocks(card,Object.keys(locks).filter(k=>locks[k]?.locked && !k.endsWith('.location')),null,revisionId);
      world.characters.push(card);imported.push({id:card.id,name});
    }
    world.character_policy='rumu-runtime-v2';
    world.known_character_ids=[...new Set([...(world.known_character_ids||[]),...imported.map(c=>c.id)])];
    next.generation_epoch+=1;next.revision=target.revision+1;
    // Move both heads in one DB batch. Historical messages keep their original speaker IDs.
    const departing=new Set(characters.map(item=>item.id));
    const originState=clone(source.state), old=originState.world;
    old.characters=old.characters.filter(c=>!departing.has(String(c.id)));
    old.known_character_ids=(old.known_character_ids||[]).filter(id=>!departing.has(String(id)));
    if(old.player && departing.has(String(old.player.character_id)))old.player.character_id=null;
    for(const place of old.locationRegistry||[])if(Array.isArray(place.residentCharacterIds))
      place.residentCharacterIds=place.residentCharacterIds.filter(id=>!departing.has(String(id)));
    for(const id of departing){
      if(old.memoryCompression?.scopes)delete old.memoryCompression.scopes['character:'+id];
      const pending=characterRemovalReferences(old,id).filter(ref=>ref.kind!=='message_speaker');
      if(pending.length)throw new HttpError(409,'transfer_referenced','来源存档还有关联的日程或事件，请先解除关联再引渡。');
    }
    originState.generation_epoch+=1;
    const outgoingId=randomUUID();
    originState.transfer_peer_revision_id=revisionId;
    next.transfer_peer_revision_id=outgoingId;
    const statements=this.#preparedStatements(ownerId,source,originState,'character_transfer',outgoingId);
    try{
      const story=await this.commitPreparedRevision(ownerId,target,next,{kind:'character_transfer',revisionId,statements});
      return {story,imported};
    }catch(error){if(error.code==='story_revision_conflict')throw conflict();throw error;}
  }

  async shiftSource(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    let {unit,delta}=payload;
    if(!['rounds','paragraphs','codepoints'].includes(unit)||!Number.isSafeInteger(delta)||!delta)
      throw new HttpError(400,'source_shift_invalid','请选择轮、段或码点，并输入非零整数。');
    if(payload.base_revision!==story.revision||payload.branch_id!==story.current_branch_id)
      throw new HttpError(409,'story_revision_conflict','原文位置已更新，请核对后再调整。');
    if(unit==='rounds'){
      const {step_mode,advance_paragraphs,advance_chars}=story.state.settings;
      const paragraphs=step_mode==='paragraphs';
      unit=paragraphs?'paragraphs':'codepoints';
      delta*=paragraphs?(Number(advance_paragraphs)||1):(Number(advance_chars)||DEFAULT_SOURCE_WINDOW_CHARS);
      if(!Number.isSafeInteger(delta))throw new HttpError(400,'source_shift_invalid','推进轮数超出范围。');
    }
    const {cursor,source_binding:binding}=story.state;
    const current=this.#windowFor(story.state,false)?.consumption_range;
    if(!current)throw new HttpError(409,'source_window_empty','当前没有可定位的原文。');
    const chapters=await this.db.all('SELECT chapter_index,codepoint_length,blob_hash FROM chapters WHERE document_id=? AND source_revision=? AND codepoint_length>0 ORDER BY chapter_index',[story.document_id,binding.document_revision]);
    const position=await shiftSourcePosition(chapters,current,unit,delta,async c=>(await this.blobs.get(c.blob_hash)).toString('utf8'));
    const {chapter_index:index,start,limited}=position;
    if(index===current.chapter_index && start===current.start)return {story,limited};
    const {document,chapter}=await this.#documentChapter(ownerId,story.document_id,binding.document_revision,index);
    const source={...document,source_revision:binding.document_revision,normalizer_version:binding.normalizer_version||document.normalizer_version};
    const next=clone(story.state);
    const window=createWindow(chapter,source,start,next.settings);
    if(!window)throw new HttpError(409,'source_window_empty','该位置没有可读的原文。');
    const changed=index!==cursor.chapter_index;
    next.cursor={...next.cursor,chapter_index:index,chapter_title:chapter.title,next_offset:start,chapter_end:false,
      opening_window:changed?createWindow(chapter,source,0,next.settings):cursor.opening_window,
      last_consumed_window:changed?null:cursor.last_consumed_window,active_window:window};
    const navigation=next.segment_navigation||{};
    const elapsed=Number(next.world.elapsed_minutes)||0;
    next.segment_navigation={...navigation,anchor:{chapter_id:chapter.id,source_revision:binding.document_revision,
      branch_id:story.current_branch_id,chapter_entry_elapsed:changed?elapsed:(navigation.anchor?.chapter_entry_elapsed??elapsed),
      segment_entry_elapsed:elapsed,current_segment_id:null}};
    next.generation_epoch+=1;
    next.revision=story.revision+1;
    return {story:await this.#saveRevision(ownerId,story,next,'manual_edit',story.current_branch_id),limited};
  }

  async nextChapter(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    if(Number(payload.base_revision)!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新。');
    if(!story.state.cursor.chapter_end)throw new HttpError(409,'chapter_not_finished','需要先推进到本章末尾。');
    const target=story.state.cursor.chapter_index+1;
    const {document,chapter}=await this.#documentChapter(ownerId,story.document_id,story.state.source_binding.document_revision,target);
    const nextState=clone(story.state);
    const opening=createWindow(chapter,document,0,nextState.settings);
    const cachedWindow=await this.prefetch?.nextPreparedWindow(ownerId,story,{chapterIndex:target,start:0,chapterHash:chapter.text_hash,followingTurn:true});
    nextState.cursor={chapter_index:target,chapter_title:chapter.title,next_offset:0,chapter_end:false,opening_window:opening,last_consumed_window:null,active_window:cachedWindow||opening};
    nextState.segment_navigation={...(nextState.segment_navigation||{}),anchor:{chapter_id:chapter.id,source_revision:nextState.source_binding.document_revision,branch_id:story.current_branch_id,chapter_entry_elapsed:Number(nextState.world.elapsed_minutes)||0,segment_entry_elapsed:Number(nextState.world.elapsed_minutes)||0,current_segment_id:null}};
    nextState.world.messages.push({id:randomUUID(),role:'assistant',type:'navigation',content:`已进入 ${chapter.title}，承接此前的实际经历。`,timestamp:now()});
    nextState.generation_epoch+=1;nextState.revision=story.revision+1;
    return this.#saveRevision(ownerId,story,nextState,'next_chapter',story.current_branch_id);
  }

  #preparedStatements(ownerId, story, state, kind, revisionId) {
    const nextState = clone(state);
    if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
      throw new HttpError(400, 'prepared_revision_invalid', '待提交的故事状态无效。');
    }
    if (nextState.world?.character_policy === 'rumu-runtime-v2') synchronizeStoryLocations(nextState.world);
    nextState.revision = Number(story.revision) + 1;
    const stamp = now();
    const stateJson = canonicalJson(stripDerivedMemoryScopes(nextState));
    const stateHash = sha256(stateJson);
    return [
        {
          sql: `INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at)
            SELECT ?,?,?,?,?,?,?,?,?
            WHERE EXISTS (
              SELECT 1 FROM sessions
              WHERE id=? AND owner_id=? AND current_revision_id=? AND current_branch_id=? AND generation_epoch=? AND deleted_at IS NULL
            )`,
          params: [revisionId, story.id, story.current_branch_id, nextState.revision, story.current_revision_id, kind, stateJson, stateHash, stamp, story.id, ownerId, story.current_revision_id, story.current_branch_id, Number(story.state?.generation_epoch || 0)],
          expectChanges: 1
        },
        { sql: 'UPDATE sessions SET current_revision_id=?,generation_epoch=?,updated_at=? WHERE id=? AND owner_id=? AND current_revision_id=? AND current_branch_id=? AND generation_epoch=? AND deleted_at IS NULL', params: [revisionId, Number(nextState.generation_epoch || 0), stamp, story.id, ownerId, story.current_revision_id, story.current_branch_id, Number(story.state?.generation_epoch || 0)], expectChanges: 1 },
        ...bookBindingWrite(ownerId,story,nextState,revisionId)
    ];
  }

  async commitPreparedRevision(ownerId, story, state, { kind = 'manual_edit', statements = [], finalStatements = [], revisionId = randomUUID() } = {}) {
    if (!story?.id || !story.current_revision_id || !story.current_branch_id || !Array.isArray(statements) || !Array.isArray(finalStatements)) {
      throw new HttpError(400, 'prepared_revision_invalid', '待提交的故事修订无效。');
    }
    const changes=this.#preparedStatements(ownerId,story,state,kind,revisionId);
    try {
      await this.db.batch([...statements,...changes,...finalStatements]);
    } catch (error) {
      if (error.code === 'EXPECT_CHANGES') throw new HttpError(409, 'story_revision_conflict', '故事修订、分支或运行代次已变化；没有提交候选。');
      throw error;
    }
    return this.get(ownerId, story.id);
  }

  async applyMemoryCompression(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    if(story.state.world.memoryCompression?.job_id===payload.job_id)return story;
    if(story.revision!==payload.base_revision||story.current_branch_id!==payload.branch_id)throw new HttpError(409,'story_revision_conflict','摘要生成后故事已更新；原始记忆未改动，请重新整理。');
    const next=clone(story.state);
    const scopes = clone(payload.compression.scopes || {});
    next.world.memoryCompression={version:1,job_id:payload.job_id,scopes:{...(next.world.memoryCompression?.scopes||{}),...scopes}};

    next.revision=story.revision+1;
    next.generation_epoch+=1;
    return this.#saveRevision(ownerId,story,next,'memory_compression',story.current_branch_id);
  }

  async #saveRevision(ownerId,story,state,kind,branch,{observationIds=[],resultFactory=null,revisionInsertGuard=null,receiptStatement=null,revisionId=null}={}) {
    if(state.world?.character_policy==='rumu-runtime-v2')synchronizeStoryLocations(state.world);
    const id=revisionId||randomUUID(),stamp=now();
    const wanted=new Set(observationIds.map(String));
    if(wanted.size)for(const character of state.world?.characters||[]){
      const observations=character.extra?.chuanshu?.character_state?.observations;
      if(!Array.isArray(observations))continue;
      for(const observation of observations)if(wanted.has(String(observation.id)))observation.observed_revision_id=id;
    }
    const stateJson=canonicalJson(stripDerivedMemoryScopes(state)),stateHash=sha256(stateJson);
    const result=resultFactory?.({id,stamp,stateHash});
    const receiptWrites=receiptStatement?receiptStatement({id,stamp,stateHash,result}):[];
    const currentStoryGuard='EXISTS(SELECT 1 FROM sessions s WHERE s.id=? AND s.owner_id=? AND s.current_revision_id=? AND s.current_branch_id=? AND s.generation_epoch=? AND s.deleted_at IS NULL)';
    const insertGuardSql=revisionInsertGuard?`${revisionInsertGuard.sql} AND ${currentStoryGuard}`:currentStoryGuard;
    const insertGuardParams=[...(revisionInsertGuard?.params||[]),story.id,ownerId,story.current_revision_id,story.current_branch_id,Number(story.state?.generation_epoch||0)];
    try {
      await this.db.batch([
        {sql:'INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE '+insertGuardSql,
        params:[id,story.id,branch,state.revision,story.current_revision_id,kind,stateJson,stateHash,stamp,...insertGuardParams],expectChanges:1},
        {sql:'UPDATE sessions SET current_revision_id=?,current_branch_id=?,generation_epoch=?,updated_at=? WHERE id=? AND owner_id=? AND current_revision_id=? AND generation_epoch=?',params:[id,branch,state.generation_epoch,stamp,story.id,ownerId,story.current_revision_id,story.state.generation_epoch],expectChanges:1},
        ...bookBindingWrite(ownerId,story,state,id),
        ...(receiptWrites?(Array.isArray(receiptWrites)?receiptWrites:[receiptWrites]):[])
      ]);
    } catch(error) {
      if(revisionInsertGuard&&error.code==='EXPECT_CHANGES')throw new HttpError(409,'checkpoint_restore_conflict','检查点已删除或故事已更新；没有创建恢复修订。');
      throw error;
    }
    return result??this.get(ownerId,story.id);
  }

  async delete(ownerId,sessionId,payload={}) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>!['request_id','base_revision'].includes(key)))throw new HttpError(400,'story_delete_request_invalid','删除存档请求包含无效字段。');
    if(payload.base_revision!=null&&(!Number.isInteger(payload.base_revision)||payload.base_revision<0))throw new HttpError(400,'story_delete_revision_invalid','base_revision 必须是非负整数。');
    const suppliedRequestId=String(payload.request_id||'').trim();
    if(suppliedRequestId.length>200)throw new HttpError(400,'story_delete_request_id_invalid','request_id 不能超过 200 个字符。');
    const requestId=suppliedRequestId||randomUUID();
    const requestHash=sha256(canonicalJson({action:'delete',base_revision:payload.base_revision??null}));
    const prior=await this.db.get('SELECT action,request_hash FROM story_lifecycle_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
    if(prior){
      if(prior.action!=='delete'||prior.request_hash!==requestHash)throw new HttpError(409,'story_lifecycle_request_conflict','该 request_id 已用于不同的故事生命周期操作。');
      return {id:sessionId,deleted:true,already_deleted:true};
    }
    const session=await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=?',[sessionId,ownerId]);
    if(!session)throw new HttpError(404,'story_not_found','故事不存在。');
    if(session.deleted_at)return {id:sessionId,deleted:true,already_deleted:true};
    const current=await this.db.get('SELECT revision FROM session_revisions WHERE id=? AND session_id=?',[session.current_revision_id,sessionId]);
    if(!current)throw new HttpError(404,'story_revision_not_found','故事当前修订不存在。');
    if(payload.base_revision!=null&&payload.base_revision!==Number(current.revision))throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再删除。');
    const stamp=now();
    const jobBindingSql=`owner_id=? AND status IN ('queued','running','validating') AND (
      idempotency_scope IN (?,?) OR json_extract(request_json,'$.session_id')=? OR json_extract(request_json,'$.story_id')=?
      OR json_extract(request_json,'$.auto_apply_story_id')=? OR json_extract(request_json,'$.parameters.auto_apply_story_id')=?
      OR json_extract(request_json,'$.parameters.story_id')=?
    )`;
    try {
      await this.db.batch([
        {sql:"UPDATE sessions SET status='deleted',deleted_at=?,updated_at=?,generation_epoch=generation_epoch+1 WHERE id=? AND owner_id=? AND current_revision_id=? AND generation_epoch=? AND deleted_at IS NULL",params:[stamp,stamp,sessionId,ownerId,session.current_revision_id,session.generation_epoch],expectChanges:1},
        {sql:`INSERT INTO job_events(owner_id,job_id,event_type,payload_json,created_at)
          SELECT owner_id,id,CASE WHEN status='queued' THEN 'cancelled' ELSE 'cancellation_requested' END,
            json_object('status',CASE WHEN status='queued' THEN 'cancelled' ELSE status END,'reason','story_deleted','story_id',?),?
          FROM jobs WHERE ${jobBindingSql}`,
          params:[sessionId,stamp,ownerId,`story:${sessionId}`,`story-assistant:${sessionId}`,sessionId,sessionId,sessionId,sessionId,sessionId]},
        {sql:`UPDATE jobs SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,cancel_requested=1,updated_at=? WHERE ${jobBindingSql}`,
          params:[stamp,ownerId,`story:${sessionId}`,`story-assistant:${sessionId}`,sessionId,sessionId,sessionId,sessionId,sessionId]},
        {sql:'INSERT INTO story_lifecycle_receipts(owner_id,story_id,request_id,action,request_hash,created_at) VALUES(?,?,?,\'delete\',?,?)',params:[ownerId,sessionId,requestId,requestHash,stamp],expectChanges:1},
      ]);
    } catch(error) {
      const raced=await this.db.get('SELECT action,request_hash FROM story_lifecycle_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
      if(raced){
        if(raced.action!=='delete'||raced.request_hash!==requestHash)throw new HttpError(409,'story_lifecycle_request_conflict','该 request_id 已用于不同的故事生命周期操作。');
        return {id:sessionId,deleted:true,already_deleted:true};
      }
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'story_revision_conflict','故事修订或任务代次已变化，请刷新后再删除。');
      throw error;
    }
    const events=await this.db.all("SELECT event_id,job_id,event_type,payload_json,created_at FROM job_events WHERE created_at=? AND json_extract(payload_json,'$.reason')='story_deleted' AND json_extract(payload_json,'$.story_id')=? ORDER BY event_id",[stamp,sessionId]);
    for(const event of events)this.jobs?.emit('event',{owner_id:ownerId,event_id:event.event_id,job_id:event.job_id,event_type:event.event_type,payload:JSON.parse(event.payload_json),created_at:event.created_at});
    return {id:sessionId,deleted:true,already_deleted:false};
  }
}
