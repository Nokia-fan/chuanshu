import { rememberPlaces } from './place-memory.mjs';
import { readStoryInstructions } from './story-instructions.mjs';
import { runTurnAttempts, prepareTurnOutput } from './turn-attempts.mjs';
import { normalizePossibilities, applyPossibilityToggles } from './character-details.mjs';
import { resolveTurnUndoTarget } from './story-turn-navigation.mjs';
import { normalizeChapterSegments, normalizeNavigationRules, navigationAnchor, navigationOptions } from '../../shared/domain/chapter-segment-navigation.mjs';
import { snapshotStoryTime } from '../../shared/domain/story-time.mjs';
import { normalizeTurnState } from '../../shared/domain/story-turn-state.mjs';
import { validateCard } from '../../shared/domain/card-adapter.mjs';
import { canonicalStoryLocation, characterLocation, synchronizeStoryLocations } from '../../shared/domain/story-location-state.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { CHARACTER_TEXT_STATE_VERSION, ROLEPLAY_PROMPT_VERSION } from '../../shared/schema/versions.mjs';
import { buildStoryContext, normalizeGenerationStrategy } from './story-context.mjs';
import { buildSourceWindow, DEFAULT_SOURCE_WINDOW_CHARS, shiftSourcePosition } from '../../shared/domain/source-window.mjs';
import { projectCharacterAtSource, stampRuntimeFieldUpdates } from '../../shared/domain/character-visibility.mjs';
import { applyCharacterFieldLocks, effectiveCharacterFieldLocks, refreshStoryCharacter } from '../../shared/domain/character-card-refresh.mjs';
import { selectCharacterContext } from '../../shared/domain/character-context-policy.mjs';
import { isCreativeInferencePath, missingCharacterProfile, REQUIRED_PROFILE_PATHS } from '../../shared/domain/character-profile-contract.mjs';
import { actorEligible } from '../../shared/domain/character-state-projection.mjs';
import { applyCharacterStatePatch } from '../../shared/domain/character-state-patch.mjs';
import { appendCharacterObservation } from '../../shared/domain/character-state-patch.mjs';
import { applyIntimacyCount, hasIntimacyTurnReceipt } from '../../shared/domain/intimacy-turn-state.mjs';
import { isCharacterInferenceAllowedPath, isControlledCharacterStatePath, validateCharacterClothingPatch, inspectCharacterClothing, CHARACTER_CLOTHING_LAYERS } from '../../shared/domain/character-state-schema.mjs';
import { validateTurnElapsedMinutes, applyClothingLayerUpdate } from '../../shared/domain/story-turn-policy.mjs';
import {
  applyEffectLifecycle,
  applyRelationshipDelta,
  evaluatePresenceSchedule,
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

function updateCharacterFieldLocks(character, changedPaths, explicitLocks, revisionId) {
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
    } else delete locks[path];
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
    const value = values[key] ?? values[section]?.[key];
    if (typeof value !== 'string' || !value.trim() || character.extra?.chuanshu?.field_locks?.[section+'.'+key]?.locked) continue;
    const display=key==='expression' && /^neutral$/i.test(value.trim())?'神色平静':value.trim();
    (character[section]??={})[key] = Array.from(display).slice(0,limit).join('');
    if (section==='fixed' && evidence) (character.temporaryNpc.fieldSources??={})[key]=evidence;
  }
}

function temporaryInScene(c,world) {
  return isActiveTemporaryNpc(c) && sameScene(c.location||world.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]);
}
function retireExtras(world) {
  const retired = new Map();
  world.characters = world.characters.filter(c => {
    if(inStoryCast(c,world)) return true;
    // Explicit author references must keep resolving, including in older saves.
    c.present=false;
    if(c.temporaryNpc.status==='active')c.temporaryNpc.status='expired';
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
  return !c.temporaryNpc || c.temporaryNpc.pinned===true || temporaryInScene(c,world) || String(c.id)===world.player?.character_id;
}

function isActiveTemporaryNpc(character) {
  return character?.temporaryNpc?.status==='active'&&character.present!==false&&Number(character.temporaryNpc.remainingTurns??1)>0;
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

function advanceWorldTime(value, elapsedMinutes) {
  const current = String(value || '');
  const date = new Date(current);
  if (!current || !Number.isFinite(date.getTime())) return current;
  return new Date(date.getTime() + elapsedMinutes * 60000).toISOString();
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
  const beforeTime = Date.parse(String(world.time || ''));
  const afterTime = Date.parse(advanceWorldTime(world.time, elapsed));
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
    const timeDeadline = Date.parse(String(trigger.at_time || event.at_time || ''));
    const hasTimeDeadline = Number.isFinite(timeDeadline) && Number.isFinite(afterTime) && timeDeadline <= afterTime;
    return hasElapsedDeadline || hasTimeDeadline;
  });
}

function resolveSourceAdvancement(output, state, intent) {
  const policy = intent.advance_policy || (intent.advance === false ? 'stay' : 'advance');
  const dueEvents = objectiveTimeEventsDue(state, output);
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
  if (change.intimacyDelta !== 1) throw new HttpError(422, 'intimacy_delta_invalid', '亲密次数增量只能是 1。');
  if (Object.hasOwn(change.variable || {}, 'intimacy')) throw new HttpError(422, 'intimacy_duplicate', '亲密次数只能通过 intimacyDelta 增加，不能同时直接改写 intimacy 对象。');

  const boundPlayerId = String(world.player?.character_id || '');
  let partnerName = boundPlayerId
    ? String(characterMap.get(boundPlayerId)?.fixed?.name || '').trim()
    : String(world.player?.name || '玩家').trim();
  if (Object.hasOwn(change, 'intimacyPartnerId')) {
    const requestedId = String(change.intimacyPartnerId || '').trim();
    const partnerId = resolveCharacterIdentifier(requestedId);
    const partner = characterMap.get(partnerId);
    const isBoundPlayer = partnerId === boundPlayerId;
    if (!requestedId || !partner || partnerId === String(change.id) || (!participatingIds.has(partnerId) && !isBoundPlayer)) {
      throw new HttpError(422, 'intimacy_partner_invalid', '亲密对象必须是本轮参与的另一角色。');
    }
    partnerName = String(partner.fixed?.name || partner.name || '').trim();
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

const RELATION_KEYS=['affection','trust','familiarity'];
const RELATION_ALIASES={affection:['affection','好感','好感度'],trust:['trust','信任','信任度'],familiarity:['familiarity','熟悉','熟悉度']};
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
    else if(Number.isFinite(value))patch[metric]=Math.min(100,Math.max(metric==='affection'?-100:0,Math.round(value)));
  }
  if(!Object.keys(patch).some(metric=>patch[metric]!==current[metric]))return null;
  return {...current,...patch};
}

// The paged transcript excludes audit rows. Expose just the last turn's three score differences.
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
          const oldIds = new Set(oldItems.map((item) => String(item?.id || item?.text || item)));
          for (const item of newGroup[key]) {
            if (oldIds.has(String(item?.id || item?.text || item))) continue;
            result.push({ character_id: String(character.id), display_name: name, path, item_id: item?.id || null, after: clone(item), turn_id: intent.turn_id });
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
  const patch={};
  for (const layer of CHARACTER_CLOTHING_LAYERS) {
    if (!value || !Object.hasOwn(value,layer)) continue;
    const part=validateCharacterClothingPatch({[layer]:value[layer]});
    if (part.valid) Object.assign(patch,part.patch);
  }
  return patch;
}

function turnPose(value) {
  const pose={};
  for(const key of ['upper','lower']) if(typeof value?.[key]==='string') pose[key]=value[key].slice(0,400);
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
  const objects=new Set(['profile','temporary','variable','pose','clothing','relationship','relationshipDelta','relationship_delta']);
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
  const arrivalIds=new Set(intent.arrival_character_ids||[]);
  const sceneEligibleIds=new Set([...participatingIds,...arrivalIds]);
  const allowedStateUpdateIds=new Set(intent.allowed_state_update_ids||intent.visible_character_ids||[]);
  const oldWorld=clone(world);
  const strategy=normalizeGenerationStrategy(world.generationStrategy);
  const npcAliases=new Map();
  const enteringHere=[];
  for(const [index,change] of npcChanges.entries()){
    if(!change || typeof change!=='object')continue;
    if(change.op==='create' && world.characters.filter(c=>isActiveTemporaryNpc(c)&&!c.temporaryNpc.pinned).length>=12) continue;
    if(change.op==='create'){
      const alias=String(change.alias||('npc_'+(index+1)));
      const name=String(change.name||'').trim();
      if(!/^npc_[a-zA-Z0-9_-]{1,48}$/u.test(alias)||npcAliases.has(alias)||characterMap.has(alias))continue;
      if(!name||name.length>120||String(change.role||'').length>160||String(change.description||'').length>1200)continue;
      if(world.characters.some((character)=>inStoryCast(character,world)&&String(character.fixed?.name||'').toLocaleLowerCase()===name.toLocaleLowerCase()))continue;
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
        temporaryNpc:{status:'active',createdTurn,remainingTurns:5,provenance:{source_quote:evidence.source_quote,action_quote:evidence.action_quote}},
      };
      if(!change.location)enteringHere.push(character);
      supplementNpc(character,change,evidence);
      world.characters.push(character);characterMap.set(id,character);npcAliases.set(alias,id);visibleIds.add(id);participatingIds.add(id);sceneEligibleIds.add(id);allowedStateUpdateIds.add(id);
    }else if(change.op==='update'){
      const ref=change.id||change.character_id||change.name;
      const id=npcAliases.get(ref)||resolveCharacterId(ref);
      const character=characterMap.get(id);
      if(!visibleIds.has(id)||!isActiveTemporaryNpc(character)||strategy.npc_policy==='disabled')continue;
      const evidence=optionalTurnValue(()=>validateNpcEvidence(change,intent,strategy));
      if(evidence)supplementNpc(character,change,evidence);
    }else if(change.op==='dismiss'){
      const id=String(change.id||'');
      const character=characterMap.get(id);
      if(!character||!visibleIds.has(id)||!isActiveTemporaryNpc(character)||character.temporaryNpc.pinned)continue;
      character.temporaryNpc.status='dismissed';character.temporaryNpc.dismissedTurn=(Number(world.turn)||0)+1;character.present=false;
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
  proposed=combineCharacterRows(proposed);
  const temporaryKeys=new Set(['behavior','expression','expressionKey','psychology','pose','holdingItem','effects','scheduleExceptions','location']);
  const variableKeys=new Set(['hairStyle','clothing','attitude','relationship','intimacy','socialIdentity','residentLocation','effects','sceneActivity']);
  const provenanceByChange=new Map();
  for(const change of proposed){
    const characterId=String(change.id||'');
    if(!characterMap.has(characterId)||!allowedStateUpdateIds.has(characterId)) continue;
    change.temporary=turnFields({...change.profile,...change.temporary},temporaryKeys);
    delete change.profile;
    const relationship=relationshipPatch(change,characterMap.get(characterId));
    change.variable=turnFields(change.variable,variableKeys);
    delete change.variable.relationship;
    change.nextRelationship=relationship;
    if(change.temporary.pose) change.temporary.pose=turnPose(change.temporary.pose);
    for(const group of [change.variable,change.temporary]) {
      for (const key of ['effects','scheduleExceptions']) {
        if (!Array.isArray(group[key])) delete group[key];
        else group[key]=group[key].filter(item=>item && typeof item==='object'&&!Array.isArray(item));
      }
    }
    if(change.memoryAdditions!=null&&!Array.isArray(change.memoryAdditions))change.memoryAdditions=[];
    if((change.memoryAdditions||[]).length>4)change.memoryAdditions=change.memoryAdditions.slice(0,4);
    if(change.developmentAdditions!=null&&!Array.isArray(change.developmentAdditions))change.developmentAdditions=[];
    if((change.developmentAdditions||[]).length>2)change.developmentAdditions=change.developmentAdditions.slice(0,2);
    // Relationship numbers are merged independently from appearance and behavior below.
    if (Object.hasOwn(change,'intimacyDelta')) delete change.variable.intimacy;
    optionalTurnValue(()=>prepareIntimacyDelta(change,characterMap.get(characterId),world,intent,participatingIds,characterMap,resolveCharacterIdentifier));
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
  const validReplies = [];
  for(const reply of combineReplyRows(replies)) {
    const replyId = String(reply.id || '');
    if(replyId && replyId === String(world.player?.character_id || '')) {
      continue;
    }
    if(characterMap.has(replyId)) {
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
    if(spatialIds.has(id))continue;
    if(!['stay','move','remote','none'].includes(move.action))continue;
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
  const player = output.player || {};
  const playerPatch = {};
  if(typeof player.behavior==='string') world.player.behavior=playerPatch.behavior=player.behavior.slice(0,500);
  const pose=turnPose(player.pose);
  if(Object.keys(pose).length) {playerPatch.pose=pose;world.player.pose={...world.player.pose,...pose};}
  world.elapsed_minutes=(Number(world.elapsed_minutes)||0)+Math.floor(elapsed);
  if (elapsed>0) world.time=advanceWorldTime(world.time,elapsed);
  const arrival=playerDestination(output,world,intent,movements,proposed,spatialChanges,participatingIds);
  if(arrival){
    world.location=clone(arrival.location);
    world.player.location=clone(world.location);
    world.location_initialized=true;
  }
  if(typeof output.world?.timeNote==='string')world.timeNote=output.world.timeNote.slice(0,300);

  // A new arrival with no independent location belongs to the resulting scene.
  for(const c of enteringHere)c.location=clone(world.location);
  const playerClothing=turnWardrobe(player.clothing);
  if(Object.keys(playerClothing).length)world.player.clothing={...world.player.clothing,...playerClothing};
  if(boundPlayerId){
    const bound=characterMap.get(boundPlayerId);
    if(!bound)throw new HttpError(409,'player_binding_invalid','已绑定的玩家角色不在名册中；回合没有提交。');
    const observationCursor={document_revision:intent.document_revision||null,chapter_index:Number(intent.source_range?.chapter_index??state.cursor?.chapter_index??0),offset:Number(intent.source_range?.end??state.cursor?.active_end??state.cursor?.next_offset??0),turn_id:intent.turn_id};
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
    if(character.temporaryNpc && /^neutral$/i.test(String(temp.expression||'').trim()))temp.expression='神色平静';
    const variable={...(change.variable||{})};
    const provenance=provenanceByChange.get(change);
    const observationCursor={document_revision:intent.document_revision||null,chapter_index:Number(intent.source_range?.chapter_index??state.cursor?.chapter_index??0),offset:Number(intent.source_range?.end??state.cursor?.active_end??state.cursor?.next_offset??0),turn_id:intent.turn_id};
    if(change.nextRelationship){
      character.variable.relationship=change.nextRelationship;
      appendCharacterObservation(character,{field:'variable.relationship',value:character.variable.relationship,certainty:'explicit',origin:'turn',evidence_refs:[`player_action:${intent.turn_id}`],known_from:observationCursor,effective_at:{...observationCursor,turn_id:intent.turn_id},branch_id:intent.branch_id,observed_revision_id:intent.observed_revision_id});
    }
    if(Object.hasOwn(variable,'intimacy'))variable.intimacy={...(character.variable.intimacy||{}),...variable.intimacy};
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
    for(const item of additions){
      const text=typeof item==='string'?item:String(item?.text||'');
      if(!text.trim()||Array.from(text).length>240)continue;
      if(!existing.some((memory)=>String(memory?.text??memory)===text)){
        const memory={id:randomUUID(),text,time:now(),turn_id:intent.turn_id,source_window:intent.window_id,known_from:observationCursor,effective_at:{...observationCursor,turn_id:intent.turn_id},branch_id:intent.branch_id};
        existing.push(memory);
        appendCharacterObservation(character,{field:'variable.memories',item_id:memory.id,value:memory,certainty:'explicit',origin:'turn',evidence_refs:[`player_action:${intent.turn_id}`],known_from:observationCursor,effective_at:memory.effective_at,branch_id:intent.branch_id,observed_revision_id:intent.observed_revision_id});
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
      character.sceneParticipation=sameScene(character.location,world.location,world.useSceneIds!==false,world.locationRegistry||[])
        ? {mode:'local'}
        : {mode:'none'};
    }else if(movement.action==='none'){
      character.sceneParticipation={mode:'none'};
      if(character.temporaryNpc&&!character.temporaryNpc.pinned)character.present=false;
    }
  }
  for(const id of arrivalIds){
    const character=characterMap.get(id);
    const arrived=character&&sameScene(character.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]);
    if(!arrived){
      // 异地未相遇角色不应在当前场景发言，安全剔除其回复，避免画面穿帮与阻断用户提交
      for(let index=validReplies.length-1;index>=0;index--){
        if(String(validReplies[index].id)===id)validReplies.splice(index,1);
      }
    }
  }
  const nextTurn=(Number(world.turn)||0)+1;
  for(const character of world.characters){
    if(!isActiveTemporaryNpc(character)||character.temporaryNpc.pinned||Number(character.temporaryNpc.createdTurn)>=nextTurn)continue;
    character.temporaryNpc.remainingTurns=Math.max(0,Number(character.temporaryNpc.remainingTurns)-1);
    if(character.temporaryNpc.remainingTurns===0){character.temporaryNpc.status='expired';character.present=false;}
  }
  const changesById=new Map(changes.map((change)=>[String(change.id),change]));
  for(const character of world.characters){
    const previous=oldWorld.characters.find((item)=>String(item.id)===String(character.id));
    if(!previous)continue;
    const patch=changesById.get(String(character.id))||{};
    const fromLoc=previous.location||oldWorld.location;
    const toLoc=character.location||world.location;
    character.temporary=character.temporary||{};
    character.variable=character.variable||{};
    character.temporary.effects=applyEffectLifecycle(previous.temporary?.effects,patch.temporary?.effects||patch.profile?.effects||[],{fromLoc,toLoc,idFactory:()=>randomUUID()});
    character.variable.effects=applyEffectLifecycle(previous.variable?.effects,patch.variable?.effects||[],{fromLoc,toLoc,idFactory:()=>randomUUID()});
  }
  const playerMoved=!sameScene(oldWorld.location,world.location,world.useSceneIds!==false,world.locationRegistry||[]);
  if(playerMoved){
    world.sceneHistory=Array.isArray(world.sceneHistory)?world.sceneHistory:[];
    world.sceneHistory.push({location:clone(world.location),turn:Number(world.turn||0)+1,time:world.time||'',source:'turn'});
  }
  world=updateSceneActivity(oldWorld,world,{characterChanges:changes});
  const scheduled=evaluatePresenceSchedule(world,spatialChanges.filter((item)=>item.action==='move').map((item)=>String(item.character_id)));
  world=scheduled.world;
  if(world.character_policy==='rumu-runtime-v2')synchronizeStoryLocations(world);
  const stamp=now();
  world.turn=(Number(world.turn)||0)+1;
  const actionStoryTime=snapshotStoryTime(oldWorld);
  const resultStoryTime=snapshotStoryTime(world);
  world.messages.push({id:randomUUID(),role:'user',type:'action',content:intent.action,turn_id:intent.turn_id,timestamp:stamp,story_time:actionStoryTime});
  const attemptIds=Array.isArray(attemptId)?attemptId:attemptId?[String(attemptId)]:[];
  world.messages.push({id:randomUUID(),role:'assistant',type:'narrative',content:narrative,turn_id:intent.turn_id,timestamp:stamp,story_time:resultStoryTime,...(usage?{usage,model,purpose:'story_turn',...(usage.provider?{provider:usage.provider}:{}),...(attemptIds.length?{attempt_id:attemptIds.at(-1)}:{})}: {})});
  for(const reply of validReplies){
    const character=characterMap.get(String(reply.id));
    const displayName = reply.displayName || String(character?.fixed?.name||character?.name||'路人');
    world.messages.push({id:randomUUID(),role:'assistant',type:'reply',character_id:String(reply.id),speaker_id:String(reply.id),display_name:displayName,content:reply.text,turn_id:intent.turn_id,timestamp:stamp,story_time:resultStoryTime});
  }
  if(intent.character_policy==='rumu-runtime-v2'){
    const additions=Array.isArray(output.worldMemoryAdditions)?output.worldMemoryAdditions.filter((item)=>typeof item==='string'&&item.trim()).slice(0,8):[];
    if(!additions.length&&/救|阻止|改变|杀|死亡|约定|承诺|带走|存活/u.test(intent.action))additions.push(`玩家行动：${intent.action}；实际结果：${narrative}`);
    world.memories=Array.isArray(world.memories)?world.memories:[];
    for(const text of additions){const value=Array.from(text.trim()).slice(0,1200).join('');if(!world.memories.some((item)=>(item.text||item)===value))world.memories.push({id:randomUUID(),text:value,origin:'turn',turn_id:intent.turn_id,branch_id:intent.branch_id,known_from:{chapter_index:intent.source_range.chapter_index,offset:intent.source_range.end,document_revision:intent.document_revision}});}
    for(const id of intent.refresh_character_ids||[]){const character=world.characters.find((item)=>String(item.id)===id);if(character)character.extra={...character.extra,chuanshu:{...character.extra?.chuanshu,last_dynamic_refresh_turn:world.turn}};}
  }
  // A retired extra leaves the live cast. Earlier revisions and dialogue remain intact.
  retireExtras(world);
  rememberPlaces(world,{previous:oldWorld,advance:true,output:arrival
    ? {...output,world:{...output.world,location:{path:world.location.path,description:arrival.description}}}
    : output,references:locationReferences});
  const stateChanges=summarizeCharacterChanges(oldWorld,world,intent);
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
    const player={id:String(payload.player?.id||'player'),name:String(payload.player?.name||'玩家').slice(0,120),role:String(payload.player?.role||'').slice(0,500),background:String(payload.player?.background||'').slice(0,2000),behavior:'',pose:{upper:'',lower:''},location:clone(playerLocation),character_id:null};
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
      segment_navigation:{chapters:{},anchor:{chapter_id:chapter.id,source_revision:document.source_revision,branch_id:branchId,chapter_entry_elapsed:0,segment_entry_elapsed:0,current_segment_id:null},triggered:[],receipts:[]},branch_id:branchId,artifact_pins:pinnedArtifacts,settings:{advance_mode:'auto',step_mode:stepMode,advance_chars:sourceWindowChars,advance_paragraphs:advanceParagraphs,context_budget_tokens:24000,history_turns:5,max_output_tokens:0},settings_revision:1,generation_epoch:0,turn_navigation:{version:1,active_turn_id:null,active_turn_revision_id:null},world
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

  async get(ownerId,id) {
    const session=await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL',[id,ownerId]);
    if(!session)throw new HttpError(404,'story_not_found','故事不存在。');
    const row=await this.db.get('SELECT * FROM session_revisions WHERE id=?',[session.current_revision_id]);
    const state=JSON.parse(row.state_json);
    const derivedScopes = await this.getDerivedMemoryScopes(session.id, session.current_branch_id, state.world?.memoryConfig);
    if (Object.keys(derivedScopes).length) {
      state.world.memoryCompression = {
        version: 1,
        scopes: {
          ...(state.world.memoryCompression?.scopes || {}),
          ...derivedScopes
        }
      };
    }
    return this.#project(session,{...state,revision:row.revision,revision_id:row.id,state_hash:row.canonical_hash});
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
    const descriptors = turns.map((turn) => {
      const indices = turn.turn_id
        ? source.flatMap((message,index) => storyMessageTurnId(message) === turn.turn_id ? [index] : [])
        : [Number(turn.legacy_index)];
      const startIndex = indices.length ? Math.min(...indices) : -1;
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
    return {id:session.id,workspace_id:session.workspace_id,document_id:session.document_id,status:session.status,current_revision_id:session.current_revision_id,current_branch_id:session.current_branch_id,revision:state.revision,revision_id:state.revision_id,state_hash:state.state_hash,updated_at:session.updated_at,state};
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
    const requestedPolicy = payload.advance_policy == null ? (payload.advance === false ? 'stay' : 'advance') : String(payload.advance_policy);
    if (!['auto', 'advance', 'stay'].includes(requestedPolicy)) throw new HttpError(400, 'advance_policy_invalid', '原文推进策略必须是 auto、advance 或 stay。');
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
    const request={instruction_version:(await readStoryInstructions()).version,prompt_snapshot:await this.provider.snapshotPrompts?.(ownerId)||null,session_id:sessionId,turn_id:turnId,action,advance,source_hint:sourceHint,advance_policy:requestedPolicy,window_id:window.window_id,base_revision:base,branch_id:story.current_branch_id,generation_epoch:state.generation_epoch,document_revision:state.source_binding.document_revision,connection_snapshot:connection,workspace_id:story.workspace_id,prompt_version:ROLEPLAY_PROMPT_VERSION,text_state_version:CHARACTER_TEXT_STATE_VERSION};
    const actionHash=sha256(canonicalJson({session_id:sessionId,branch_id:request.branch_id,base_revision:base,action,source_hint:sourceHint,advance_policy:requestedPolicy,window_id:window.window_id,connection_id:connection.id,connection_revision:connection.revision,instruction_version:request.instruction_version,prompt_version:request.prompt_version,text_state_version:request.text_state_version}));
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

  async executeTurn(job) {
    const executionStartedAt=Date.now();
    const request=job.request;
    const story=await this.get(job.owner_id,request.session_id);
    const state=story.state;
    if(state.revision!==request.base_revision||story.current_branch_id!==request.branch_id||state.generation_epoch!==request.generation_epoch)throw new HttpError(409,'story_revision_conflict','故事在模型请求前已更新；原行动保留为失败任务。');
    const {document,chapter}=await this.#documentChapter(job.owner_id,request.session_id?story.document_id:'',state.source_binding.document_revision,state.cursor.chapter_index);
    const advancePolicy = request.advance_policy || (request.advance === false ? 'stay' : 'advance');
    let window=this.#windowFor(state,advancePolicy!=='stay');
    if(!window||!window.text)throw new HttpError(422,'source_window_empty','当前原文窗口为空。');
    if(request.window_id&&request.window_id!==window.window_id)throw new HttpError(409,'story_window_conflict','当前原文窗口已改变；回合未提交。');
    window=clone(window);
    for (const key of ['author_overview','actor_overview','chapter_route','sentence_cards','character_candidates','facts','events']) delete window[key];
    const lookaheadWindows=typeof this.prefetch?.lookaheadForTurn==='function'
      ?await this.prefetch.lookaheadForTurn(job.owner_id,story,window,Number(state.settings.lookahead_rounds??2)):[];
    const sourceRange=window.consumption_range;
    const targetRevisionId=randomUUID();
    const intent={turn_id:request.turn_id,session_id:request.session_id,branch_id:request.branch_id,base_revision:request.base_revision,base_revision_id:story.current_revision_id,observed_revision_id:targetRevisionId,document_revision:state.source_binding.document_revision,advance:advancePolicy==='advance',advance_policy:advancePolicy,action:request.action,window_id:window.window_id,source_range:sourceRange,source_text:window.text,lookahead_windows:lookaheadWindows,source_scene:{id:window.scene_id||window.window_id,label:window.scene_label||state.cursor.chapter_title},generation_epoch:request.generation_epoch,connection_revision:request.connection_snapshot.revision};
    const activeCursor={chapter_index:sourceRange.chapter_index,active_end:sourceRange.end};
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
        const view=clone(character);const historical=projectCharacterAtSource(character,{...activeCursor,document_revision:state.source_binding.document_revision},{audience:'story_reader',requireKnown:false,sourceRevision:state.source_binding.document_revision,branchId:story.current_branch_id});view.variable={...view.variable,memories:historical?.variable?.memories||[],development:historical?.variable?.development||[]};view.context_mode=selection.fullIds.includes(String(character.id))||sameLocation?'full':'silhouette';return view;
      }
      return projectCharacterAtSource(character,{...activeCursor,document_revision:state.source_binding.document_revision},{audience:'actor',sourceText:window.text+'\n'+request.action,knownCharacterIds:state.world.known_character_ids||[],sourceRevision:state.source_binding.document_revision,branchId:story.current_branch_id,sameScene:sameLocation});
    }).filter(Boolean);
    const participants=visible.filter((character)=>runtimePolicy
      ? character.present!==false&&sameScene(character.location,state.world.location,state.world.useSceneIds!==false,state.world.locationRegistry)
      :actorEligible({present:character.present,location:character.location,sceneParticipation:character.sceneParticipation,enabled:!character.temporaryNpc||character.temporaryNpc.status==='active',sameScene:sameScene(character.location||state.world.location,state.world.location,state.world.useSceneIds!==false,state.world.locationRegistry)}));
    intent.known_character_ids=runtimePolicy?cast.map((character)=>String(character.id)):visible.map((character)=>character.id);
    intent.participating_character_ids=participants.map((character)=>String(character.id)).filter((id)=>id!==String(state.world.player?.character_id||''));
    intent.arrival_character_ids=runtimePolicy?visible.filter((character)=>character.context_mode==='full'&&character.present!==false&&!intent.participating_character_ids.includes(String(character.id))&&String(character.id)!==String(state.world.player?.character_id||'')).map((character)=>String(character.id)):[];
    const refreshInterval=Math.max(1,Number(state.world.character_refresh_interval)||12);
    const periodicRefresh=runtimePolicy&&((Number(state.world.turn)||0)+1)%refreshInterval===0?visible.filter((character)=>character.id!==String(state.world.player?.character_id||'')).map((character)=>String(character.id)):[];
    intent.refresh_character_ids=runtimePolicy?periodicRefresh:[];
    intent.allowed_state_update_ids=[...new Set([...intent.participating_character_ids,...intent.arrival_character_ids,...intent.refresh_character_ids])];
    intent.visible_character_ids=intent.allowed_state_update_ids;
    for(const character of visible){character.can_reply=intent.participating_character_ids.includes(String(character.id));character.can_reply_on_arrival=intent.arrival_character_ids.includes(String(character.id));}
    const visibleEvents=eligibleEventsForTurn(state.world.events,activeCursor);
    intent.visible_event_ids=visibleEvents.map((event)=>String(event.id||event.event_id||''));
    const historyLimit=Math.max(0,Math.min(30,Number(state.settings.history_turns??5)))*2;
    const historyMessages=(state.world.messages||[]).filter((message)=>!['assistant_prompt','assistant_response'].includes(message.type));
    const recent=(historyLimit===0?[]:historyMessages.slice(-historyLimit)).map((message)=>({role:message.role,content:message.content}));
    const contextBudget=Math.max(8000,Math.min(400000,Number(state.settings.context_budget_tokens||24000)*3));
    const built=buildStoryContext({world:state.world,cursor:{...activeCursor,active_window:window},action:request.action,sourceText:window.text,recentHistory:recent,visibleCharacters:visible,visibleEvents,budgetChars:contextBudget});
    const contextJson=built.serialized;
    const strategy=normalizeGenerationStrategy(state.world.generationStrategy);
    const fidelityGuidance={strict:'只陈述当前原文、已提交世界或玩家本轮行动明确支持的事实。禁止补充未提供的光线、风、天气、室内状态、声音、触感、物件状态、人物动作或心理推断；没有依据的内容直接省略。角色可以表达不确定，但不得编造新线索。',balanced:'优先贴合当前原文；只允许少量不改变既有事实的动作衔接和中性环境补全，不增加新人物、线索或过去经历。',branching:'允许玩家明确行动造成分支和新结果，但不能引用未提供的后文事实；新增线索和人物仍须按当前策略提供依据。'}[strategy.source_fidelity];
    const pacingGuidance={slow:'留出对话与反应空间，少做跳跃式转场。',balanced:'自然推进对话、行动与场景变化。',fast:'压缩过渡，优先推进当前目标和冲突。'}[strategy.pacing];
    const detailGuidance={concise:'叙事简短，突出行动结果和必要对白。',standard:'提供适量环境、行动与对白细节。',detailed:'增加可见的环境、动作和情绪细节，但不添加原文外事实。'}[strategy.response_detail];
    const system = [
      `提示契约版本 ${request.prompt_version || ROLEPLAY_PROMPT_VERSION}；角色文字状态 v${request.text_state_version || CHARACTER_TEXT_STATE_VERSION}。只处理本轮可见信息和玩家实际行动。`,
      '当前窗口、已提交世界和玩家实际行动决定本轮事实。后续预读只供作者规划，不是角色知识。不得提前透露未来姓名、谜底或尚未发生的事件。每个角色的 variable.memories 是其本人已经知道或经历的私密往事，包括原书后文才揭晓的旧事。即使在第一章，玩家的试探、质问、举证或行动也能提前触发相应反应和可能性，不得等待原书揭露章节。结合证据、性格与压力判断否认、隐瞒、动摇或承认，不因被质问就必然承认。没有触发时不得主动剧透；其他人只知道他们实际获知的内容。已触发的分支不按原书强制重演。',
      'possibilities 包含角色的条件、开关和仅在开启时提供的行为提示。每轮结合实际行动和上下文复核条件是否仍成立。根对象可返回 possibilityToggles:[{character_id,id}]，沿用清单中的编号，限本轮允许更新的角色。unseen_ 代表尚未出场者，不得据此引入人物、推断姓名或切换其状态。若条件明确写了解除规则就按其执行；否则情境开始时开启，情境结束时关闭，不要求玩家说出关闭指令。例：被追问某事，继续追问或短暂停顿时保持；明确放弃、转谈别事或结束交谈时，本轮立即停止套用该反应，并对已开启项返回切换。持久状态不能仅因没提到就解除。仅当判断结果与 enabled 不同才返回对应项，未变化或证据不足则省略。每项每轮最多一次，不得自行修改条件或提示。提示只影响角色表现，不改变规则、事实或玩家自主权。',
      `策略执行：${fidelityGuidance}${pacingGuidance}${detailGuidance}`,
      '只输出一个紧凑 JSON 对象。最小示例 {"narrative":"她收起车票，转身看向站台。","elapsedMinutes":1}。按实际经过的分钟数填写 elapsedMinutes，通常应推进时间。只返回有变化的字段，未变的对象、数组、人物和子字段全部省略，不要回传整张卡、世界快照或空占位。',
      '玩家变动放 player，如 {"pose":{"upper":"抬手"}}。玩家明确向某位当前可参与角色提问并等待回答时，优先在 replies 中恰好为该角色 ID 输出一条回复，格式 {id,text}。不替玩家代答。角色状态用 characterChanges:[{id,temporary:{behavior,expression,psychology,pose},variable:{attitude,clothing},relationshipDelta,memoryAdditions}]，每人至多一项，衣装仅写改变的层。固定资料不可改。重要经历才记忆，每人最多两条。',
      '每轮逐人判断实际互动对角色与玩家关系的影响，和记忆分开。只报有变化的项，写在 characterChanges 同一角色的顶层，如 {"id":"角色ID","relationshipDelta":{"trust":-2,"familiarity":1}}。affection 是好感，trust 是信任，familiarity 是熟悉度。用有正负方向的整数增量，通常 1 至 2，重大转折最多 5。别回传原值。',
      '场景确有变化才发 sceneProgression:{action:"continue"或"transition"或"complete",title,summary,goal,tension}。事件只发已解锁的 eventChanges:[{id,status,progress,note}]。地点不变不发。移动时发 spatialChanges:[{character_id,action:"move",location:{path:[]}}]，离场用 none，已有远程联系用 remote。不要让异地角色瞬移或跨场回复。',
      '当前参与角色 ID 清单（JSON）='+JSON.stringify(intent.participating_character_ids)+'。未移动者省略 spatialChanges。',
      'characterChanges[].id 只能使用本轮允许写入的完整角色 ID 清单（JSON）='+JSON.stringify(intent.allowed_state_update_ids)+'。新建 NPC 可以用当轮 alias。',
      '玩家当前结构化地点='+JSON.stringify(state.world.location||{})+'。只有玩家本轮明确移动时才更新 world.location。实际移动或与他人同行到达时必须返回玩家终点，即使玩家绑定了角色也要写。同行者在 spatialChanges 填相同完整路径和 withPlayer:true，独自离开的角色不要标记同行。玩家原地未动则省略 world.location。格式 '+(state.world.placeMemory?.enabled===false?'{path:[地点]}':'{path:[完整层级地点],description:"一句简短的场景环境描述"}，重访沿用已知环境，环境变化才更新描述')+'。world.timeNote 也只写变化。',
      `临时 NPC 策略=${strategy.npc_policy}。只有 source_and_player 策略允许以当前原文或玩家本轮行动中的逐字引句为依据；source_only 只允许原文引句；disabled 禁止创建。路过的人群只作背景，不逐个建卡。直接与玩家互动、独立答话或持续参与的具体人物，应在首次互动时创建；原文没有姓名就用简短身份称呼，不虚构姓名。先核对 scene_npcs 和名册，已有人物沿用原 ID，不重复创建。表情 expression 只写简短中文可见神态，不用英文标签。新人物在 evidence.source_quote 或 evidence.action_quote 中保留一条有效引句。alias 使用 npc_1 等唯一临时名。临场人物只在 scene_npcs，固定后列入名册。可按需返回 npcChanges:[{op:"create",alias:"npc_1",name,behavior,expression,evidence:{source_quote或action_quote}}]，身份可省。当前原文或策略允许的玩家行动明确补充既有人物长相、体形时，必须在 npcChanges 单独返回 {op:"update",id,appearance:"脸部和眼镜等特征",body:"高矮体形",evidence:{action_quote或source_quote}}，仅填有依据的变化，不能只写在旁白或 characterChanges 里。未固定者离场或5轮后移除，也可用 {op:"dismiss",id}。固定只由玩家操作。不得生成图片、头像或立绘。`,
      '本轮角色当前行为、姿态和心理变化可省略 field_provenance，服务端会把来源限定到本轮事件。需要原文依据的变动引用当前原文或玩家行动，例如 {"path":"variable.clothing.outerwear","certainty":"explicit","action_quote":"逐字短引"}。临时角色变化用 npcChanges，非必要不创建。',
      `当前世界、已解锁规则、场景、地点与角色：${contextJson}`
    ].join('\n');
    const progressionContract=`本轮原文推进策略=${advancePolicy}。auto 时结合最近回合与本轮实际结果，判断当前剧情窗口的核心节点是否已完成或剧情已明确进入下一个节点。只问路、准备、尝试、条件只完成一部分、旁人完成而玩家没有完成，都停留；已达成关键结果或以别的方式解决了同一问题，就推进一次，不要求逐句复演。advance 时强制推进；stay 时停留，但客观时间事件不受停留设置阻止。客观时间事件在 event.trigger.kind="objective_time" 且提供 at_elapsed_minutes（从故事累计 elapsed_minutes 起算）或 at_time（故事时间的 ISO 时间）时定义；当本轮经过时间跨过期限，必须在 narrative 中体现事件，并把 eventChanges 对应事件标为 occurred，同时推进当前原文窗口。auto 时每回合都在根对象明确返回 sourceProgression，推进用 {"advance_cursor":true,"reason":"plot_trigger"}，停留用 {"advance_cursor":false,"reason":"side_action"}。event_ids 只填写本轮到期的客观时间事件 ID；不得把普通情节节点冒充客观时间事件。\n额外提供的未来窗口是作者视角预读，只供理解节奏、铺垫和困难发展；它不属于当前角色或玩家已知信息。不得在本轮 narrative、replies、characterChanges、eventChanges 中泄漏或引用未来窗口内容，也不得因看见未来窗口就推进游标。只有当前原文与玩家行动实际触发情节时才按上述规则推进。`;
    const futurePreview=lookaheadWindows.map((item,index)=>`【后续预读 ${index+1}｜第${item.chapter_index+1}章 ${item.chapter_title}｜原文码点 ${item.start}–${item.end}】\n${item.text}`).join('\n\n')||'（没有后续窗口）';
    const objectiveSchedule=eventEntries(state.world.events).map(([id,event])=>({id:String(event?.id||event?.event_id||id),event:event&&typeof event==='object'?event:{}}))
      .filter(({event})=>String(event.trigger?.kind||event.trigger?.type||event.trigger_type||'')==='objective_time'&&!['completed','failed','occurred'].includes(String(event.status||'available')))
      .map(({id,event})=>({id,title:String(event.title||event.name||''),description:String(event.description||event.summary||''),status:String(event.status||'available'),trigger:event.trigger||event.time_trigger||{kind:'objective_time',at_elapsed_minutes:event.at_elapsed_minutes},prerequisite_event_ids:event.prerequisite_event_ids||event.requires||event.depends_on||[]}));
    const scheduleText=objectiveSchedule.length?JSON.stringify(objectiveSchedule):'（没有配置客观时间事件）';
    const messages=[{role:'system',content:system},{role:'system',content:`${progressionContract}\n\n【作者视角客观时间表，不属于角色知识】\n${scheduleText}\n\n【作者视角后续预读，仅作节奏规划】\n${futurePreview}`},{role:'user',content:`【当前原文窗口】\n${window.text}\n\n【玩家行动】\n${request.action}`}];
    if(advancePolicy==='auto')messages.splice(-1,0,{role:'system',content:'输出前复核原文进度，根对象不要遗漏 sourceProgression。以玩家和本轮叙述实际达成的结果判定，勿因只是看到后续预读就推进。'});
    if(request.source_hint)messages.splice(-1,0,{role:'system',content:'【原文提点·仅本回合】让本轮发展尽量贴近当前原文窗口。结合玩家刚做的事，优先自然引入窗口里最相符的事件、人物反应或线索。窗口已明确的关键去向、动机和结果尽量保持一致，不自行增设相反的目标或阻碍。若分支已偏离，用一个合理的过渡接近原文，不推翻既成事实，不替玩家行动，不把略过的内容当成已经发生，不泄露后续预读。仍按本轮推进策略判断是否移动窗口。'});
    if(runtimePolicy)messages.unshift({role:'system',content:`用户已启用入幕实例策略：characters 中 context_mode=full 的卡完整输入；character_silhouettes 是关注异地角色的画面册，只代表其当前地点、行为、心理，不可跨场对话。角色是实际存在的实例，不依赖原文出场时点激活。用户可以提前寻找人物。世界长期记忆 world_memories 是本故事已经发生的事实，优先于原文和未来预读；玩家救下的人不会因原作原本写死而被强制杀死。原文只提供尚未被分支推翻的情节参考。玩家绑定角色由用户控制，禁止替玩家角色回复或承诺。\n周期复核对象：${JSON.stringify(intent.refresh_character_ids)}。只写确实改变的子字段。异地角色到达后同场才可参与。`});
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
        return this.provider.request({ownerId:job.owner_id,connection,purpose:'story_turn',jobId:job.id,messages:prompt,instructionVersion:request.instruction_version,promptSnapshot:request.prompt_snapshot,localPrompt:state.world.prompt||'',promptVariables:{targetName:participants.map((item)=>item.fixed?.name||item.name).filter(Boolean).join('、')||'旁白'},maxTokens:storyTurnOutputBudget({responseDetail:strategy.response_detail,maxOutputTokens:state.settings.max_output_tokens,refreshCount:intent.refresh_character_ids.length}),timeoutMs:120000,temperature:connection.options.temperature??0.4,jsonOutput:true});
      },
      validate:result=>{
        const parsed=normalizeTurnState(parseOutput(result.content,result.finish_reason),{runtime:runtimePolicy});
        prepareTurnOutput(parsed);
        parsed.elapsedMinutes=turnMinutes(parsed.elapsedMinutes);
        const progression=resolveSourceAdvancement(parsed,state,intent);
        rejectExplicitFutureNames(parsed,intent,lookaheadWindows,visible,state.world.player);
        const world=applyTurn(parsed,state,{...intent},result.usage,result.model,result.attempt_ids,true);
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
    world.last_source_progression={advance:progression.advance,reason:progression.reason,event_ids:progression.event_ids,turn:Number(world.turn)||0};
    const nextState=clone(state);
    nextState.world=world;
    nextState.generation_epoch+=1;
    if(progression.advance){
      nextState.cursor.last_consumed_window=clone(window);
      nextState.cursor.next_offset=sourceRange.end;
      const next=await this.#documentChapter(job.owner_id,story.document_id,state.source_binding.document_revision,state.cursor.chapter_index);
      const cachedWindow=await this.prefetch?.nextPreparedWindow(job.owner_id,story,{chapterIndex:sourceRange.chapter_index,start:sourceRange.end,chapterHash:sourceRange.chapter_sha256});
      nextState.cursor.active_window=cachedWindow||createWindow(next.chapter,next.document,sourceRange.end,nextState.settings);
      nextState.cursor.chapter_end=!nextState.cursor.active_window;
    }
    const segmentConfig=state.segment_navigation?.chapters?.[chapter.id];
    if(segmentConfig?.segments?.length){
      const navigation=this.#navigationState(state,chapter.id,segmentConfig.segments,story.current_branch_id);
      const triggered=navigation.triggered.filter((id)=>id.startsWith(`${chapter.id}:`)).map((id)=>id.slice(chapter.id.length+1));
      const options=navigationOptions({segments:segmentConfig.segments,rules:segmentConfig.rules||[],world:nextState.world,anchor:navigation.anchor,offset:navigation.offset,triggered});
      const automatic=options.find((option)=>option.satisfied&&option.rule.mode==='auto'&&option.target.source_ref.start>(nextState.cursor.active_window?.consumption_range?.start??nextState.cursor.next_offset));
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
    await this.get(ownerId,sessionId);
    return this.db.all(`SELECT c.id,c.name,p.origin,c.metadata_version,c.created_at,r.revision,r.canonical_hash AS state_hash
      FROM checkpoints c JOIN checkpoint_provenance p ON p.checkpoint_id=c.id AND p.session_id=c.session_id
      JOIN session_revisions r ON r.id=c.revision_id
      WHERE c.session_id=? AND p.origin='manual' ORDER BY c.created_at DESC`,[sessionId]);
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
    restored.branch_id=`branch_${randomUUID()}`;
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

  async undoTurn(ownerId,sessionId,payload={}) {
    if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new HttpError(400,'undo_request_invalid','撤回请求格式无效。');
    const suppliedRequestId=String(payload.request_id||'').trim();
    if(suppliedRequestId.length>200)throw new HttpError(400,'undo_request_id_invalid','request_id 不能超过 200 个字符。');
    const requestId=suppliedRequestId||randomUUID();
    if(payload.base_revision!=null&&(!Number.isSafeInteger(payload.base_revision)||payload.base_revision<0))throw new HttpError(400,'undo_revision_invalid','base_revision 必须是非负整数。');
    const requestHash=sha256(canonicalJson({action:'undo_turn',base_revision:payload.base_revision??null}));
    const prior=await this.db.get('SELECT * FROM story_turn_undo_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[ownerId,sessionId,requestId]);
    if(prior){
      if(prior.request_hash!==requestHash)throw new HttpError(409,'undo_request_conflict','该 request_id 已用于不同的撤回请求。');
      return this.get(ownerId,sessionId);
    }
    const story=await this.get(ownerId,sessionId);
    if(payload.base_revision!=null&&Number(payload.base_revision)!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再撤回。');
    const { targetTurnId, targetRevisionId, baseRev, nextActiveTurnId, nextActiveTurnRevisionId } = await resolveTurnUndoTarget(this.db, ownerId, story);
    const baseRevisionId = baseRev.id;
    const restored = JSON.parse(baseRev.state_json);
    restored.revision = story.revision + 1;
    restored.branch_id = story.current_branch_id;
    restored.generation_epoch = story.state.generation_epoch + 1;
    restored.turn_navigation = {
      version: 1,
      active_turn_id: nextActiveTurnId,
      active_turn_revision_id: nextActiveTurnRevisionId
    };
    (restored.world.messages ||= []).push({
      id: randomUUID(),
      role: 'assistant',
      type: 'navigation',
      content: '已撤回上一轮，时间、地点、事件与角色状态均已恢复。',
      timestamp: now()
    });

    const newHeadRevisionId = randomUUID();
    return this.#saveRevision(ownerId, story, restored, 'undo_turn', story.current_branch_id, {
      revisionId: newHeadRevisionId,
      receiptStatement: ({ stamp }) => ({
        sql: `INSERT INTO story_turn_undo_receipts(owner_id, story_id, request_id, request_hash, branch_id, target_turn_id, target_turn_revision_id, restored_from_revision_id, before_head_revision_id, after_head_revision_id, next_active_turn_id, next_active_turn_revision_id, created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [
          ownerId, sessionId, requestId, requestHash, story.current_branch_id,
          targetTurnId, targetRevisionId || story.current_revision_id, baseRevisionId,
          story.current_revision_id, newHeadRevisionId,
          nextActiveTurnId, nextActiveTurnRevisionId, stamp
        ]
      })
    });
  }

  async edit(ownerId,sessionId,payload,internal={}) {
    const story=await this.get(ownerId,sessionId);
    if(internal.actionId&&story.state.world.messages?.some((message)=>message.assistant_action_id===internal.actionId))return story;
    if(!Number.isSafeInteger(payload.base_revision)||payload.base_revision<0)throw new HttpError(400,'story_revision_invalid','base_revision 必须是非负安全整数。');
    if(payload.base_revision!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后编辑。');
    const target=String(payload.target||'');
    const patch=payload.patch;
    if(!patch||typeof patch!=='object'||Array.isArray(patch)||Buffer.byteLength(JSON.stringify(patch))>2*1024*1024)throw new HttpError(400,'story_edit_invalid','编辑内容必须是 2 MiB 以内的对象。');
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
        if(index<0||missingCharacterProfile(card).length)throw new HttpError(422,'character_profile_incomplete','角色完整资料未准备好。');
        const previous=next.world.characters[index];
        if(String(previous.fixed?.name)!==String(card.fixed?.name))throw new HttpError(422,'character_identity_mismatch','角色姓名不一致。');
        const character=clone(previous);
        const variable={...card.variable};
        for(const key of ['memories','possibilities','development','intimacy','relationship','effects'])delete variable[key];
        const temporary={...card.temporary};
        delete temporary.effects;delete temporary.scheduleExceptions;
        const fixed=changedRecordValues(previous.fixed||{},card.fixed);
        const applied=applyCharacterStatePatch(character,{fixed,temporary,variable},{knownFrom:patchKnownFrom(next),branchId:story.current_branch_id,origin:'generation',certainty:'inferred',rationale:'按用户授权，依据既有身份和当前世界完成角色实例设定；并非原作明确事实。'});
        if(!applied.valid)throw new HttpError(422,'character_profile_invalid','准备结果不符合角色卡结构。');
        const fieldLocks=effectiveCharacterFieldLocks(previous,story.current_branch_id);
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
          const bounds={affection:[-100,100],trust:[0,100],familiarity:[0,100]}[metric];
          if(bounds&&(!Number.isInteger(value)||value<bounds[0]||value>bounds[1]))throw new HttpError(422,'relationship_value_out_of_range',`${metric} 必须是 ${bounds[0]} 到 ${bounds[1]} 之间的整数。`);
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
      const references=characterRemovalReferences(next.world,characterId);
      if(references.length)throw new HttpError(409,'character_referenced',`角色仍被存档资料引用：${references.map((item)=>item.path).join('、')}。请先修正这些引用，再移出角色。`,{character_id:characterId,references});
      if(String(next.world.player?.character_id||'')===characterId){
        next.world.player={...next.world.player,character_id:null};
        editFieldDiff.push({path:'player.character_id',before:characterId,after:null});
      }
      const removed=next.world.characters.splice(index,1)[0];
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
        if(added.temporary)added.temporary.present=added.present;
        added.sceneParticipation=clone(patch.sceneParticipation??{mode:added.present?'local':'none'});
        added.location=clone(added.location||added.temporary?.location||next.world.location);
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
      const allowed=new Set(['name','role','background','behavior','pose','location','clothing']);
      if(Object.keys(patch).some((key)=>!allowed.has(key)))throw new HttpError(400,'player_edit_field_invalid','玩家编辑包含不支持的字段。');
      next.world.player={...next.world.player,...clone(patch)};
      const bound=next.world.characters.find((item)=>String(item.id)===String(next.world.player.character_id||''));
      if(bound){const applied=applyCharacterStatePatch(bound,{...(patch.behavior!=null||patch.pose?{temporary:{...(patch.behavior!=null?{behavior:patch.behavior}:{}),...(patch.pose?{pose:patch.pose}:{})}}:{}),...(patch.clothing?{variable:{clothing:patch.clothing}}:{})},{knownFrom:patchKnownFrom(next),branchId:story.current_branch_id,origin:'user',certainty:'user'});if(!applied.valid)throw new HttpError(400,'player_state_invalid','玩家状态无效。');}
      if(patch.clothing&&!validateCharacterClothingPatch(patch.clothing).valid)throw new HttpError(400,'player_clothing_invalid','玩家衣装字段无效。');
      if(patch.location!=null){next.world.location=canonicalStoryLocationValue(locationValue(patch.location,next.world.location),next.world.locationRegistry||[]);next.world.location_initialized=true;}
      if(Object.hasOwn(patch,'location')&&next.world.locationRegistry?.length&&!next.world.locationRegistry.some((entry)=>sameScene(next.world.location,entry,next.world.useSceneIds!==false,next.world.locationRegistry)))throw new HttpError(422,'unknown_location','玩家位置不在已知地点库中。');
      next.world.player.location=clone(next.world.location);
    }else if(target==='world'){
      const allowed=new Set(['background','prompt','assistant_prompt','assistant_settings','assistant_threads','generationStrategy','skills','worldbook','calendar','locationRegistry','spatialLinks','schedules','decisionCards','events','memoryConfig','memories','records','eventJumpState','eventStoryState','location','time','initialTime','elapsed_minutes','timeNote']);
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
      if(patch.location!=null){next.world.location=canonicalStoryLocationValue(locationValue(patch.location,next.world.location),next.world.locationRegistry);next.world.location_initialized=true;}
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
        next.world.characters.push({id:`npc_${randomUUID()}`,fixed:{name,role,description},temporary:{behavior:'等待与玩家互动',expression:'',psychology:''},variable:{relationship:{affection:0,trust:0,familiarity:0},memories:[]},location,present:true,sceneParticipation:{mode:'local'},temporaryNpc:{status:'active',createdTurn:Number(next.world.turn)||0,remainingTurns:5,provenance:{created_by:'user'}}});
        supplementNpc(next.world.characters.at(-1),patch,{created_by:'user'});
      }else if(['dismiss','pin','unpin','update'].includes(operation)){
        const id=String(payload.character_id||'');
        const character=next.world.characters.find((item)=>String(item.id)===id);
        if(!character?.temporaryNpc||(!isActiveTemporaryNpc(character)&&!character.temporaryNpc.pinned))throw new HttpError(404,'temporary_npc_not_found','临时 NPC 不存在或已经退场。');
        if(operation==='update')supplementNpc(character,patch,{created_by:'user'});
        else if(operation==='pin'||operation==='unpin'){
          character.temporaryNpc.pinned=operation==='pin';
          character.temporaryNpc.remainingTurns=5;
          if(!inStoryCast(character,next.world))character.temporaryNpc.status='expired';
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
        const currentView=projectCharacterAtSource(character,{chapter_index:Number(next.cursor?.chapter_index||0),active_end:Number(window.consumption_range?.end??next.cursor?.next_offset??0),document_revision:next.source_binding?.document_revision},{audience:'story_reader',sourceRevision:next.source_binding?.document_revision,branchId:story.current_branch_id,requireKnown:false});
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
        const visible=projectCharacterAtSource(character,{chapter_index:Number(next.cursor?.chapter_index||0),active_end:Number(next.cursor?.active_window?.consumption_range?.end??next.cursor?.next_offset??0),document_revision:next.source_binding?.document_revision},{audience:'story_reader',sourceRevision:next.source_binding?.document_revision,branchId:story.current_branch_id,requireKnown:false});
        const beforeCount=character.extra?.chuanshu?.character_state?.observations?.length||0;
        applyManualMemoryList(character,patch.variable.memories,visible?.variable?.memories||[],patchKnownFrom(next),story.current_branch_id,null);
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
      updateCharacterFieldLocks(character,userChangedPaths,patch.field_locks,story.current_revision_id);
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
    next.world.messages.push({id:randomUUID(),role:'assistant',type:'edit',content:internal.actionSummary?`已应用助手建议：${String(internal.actionSummary).slice(0,500)}`:`已保存 ${target} 状态编辑。`,timestamp:now(),...(editFieldDiff.length?{field_diff:editFieldDiff}:{}),...(target==='character'&&payload.character_id?{character_id:String(payload.character_id)}:{}),...(internal.actionId?{assistant_action_id:internal.actionId}:{}),...(internal.actionMetadata&&typeof internal.actionMetadata==='object'?structuredClone(internal.actionMetadata):{})});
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
      const view=projectCharacterAtSource(c,{...point,active_end:point.offset},{audience:'story_reader',requireKnown:false,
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
      for(const field of ['residentLocation','effects','sceneActivity','development'])delete variable[field];
      delete temporary.effects;delete temporary.scheduleExceptions;
      variable.memories=(Array.isArray(variable.memories)?variable.memories:[]).map(item=>({
        id:randomUUID(),source:'manual',text:String(item?.text??item?.content??(typeof item==='string'?item:'')).trim()
      })).filter(item=>item.text);
      variable.possibilities=normalizePossibilities(variable.possibilities||[]);
      const addedInstanceId=randomUUID();
      const added={id:addedInstanceId,fixed:{...clone(card.fixed),name},variable,
        temporary:{...temporary,location:clone(world.location),present:true},
        present:true,location:clone(world.location),sceneParticipation:{mode:'local'},
        extra:{chuanshu:{workspace_origin:origin,instance_id:addedInstanceId,instance_active:true,profile_prepared:true}}};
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
    const statements=this.#preparedStatements(ownerId,source,originState,'manual_edit',randomUUID());
    try{
      const story=await this.commitPreparedRevision(ownerId,target,next,{revisionId,statements});
      return {story,imported};
    }catch(error){if(error.code==='story_revision_conflict')throw conflict();throw error;}
  }

  async shiftSource(ownerId,sessionId,payload) {
    const story=await this.get(ownerId,sessionId);
    const {unit,delta}=payload;
    if(!['paragraphs','codepoints'].includes(unit)||!Number.isSafeInteger(delta)||!delta)
      throw new HttpError(400,'source_shift_invalid','请选择段或码点，并输入非零整数。');
    if(payload.base_revision!==story.revision||payload.branch_id!==story.current_branch_id)
      throw new HttpError(409,'story_revision_conflict','原文位置已更新，请核对后再调整。');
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
