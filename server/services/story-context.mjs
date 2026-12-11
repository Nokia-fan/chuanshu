import { placeContext } from './place-memory.mjs';
import { possibilityContext } from './character-details.mjs';
import { projectMemoryCompression } from './story-memory-compression.mjs';
import { inspectCharacterClothing } from '../../shared/domain/character-state-schema.mjs';

const clone = (value) => structuredClone(value);
const text = (value, limit = 1800) => String(value ?? '').slice(0, limit);

const enumValue = (value, accepted, fallback) => accepted.includes(value) ? value : fallback;

export function normalizeGenerationStrategy(value = {}) {
  const strategy = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    source_fidelity: enumValue(strategy.source_fidelity, ['strict', 'balanced', 'branching'], 'balanced'),
    pacing: enumValue(strategy.pacing, ['slow', 'balanced', 'fast'], 'balanced'),
    npc_policy: enumValue(strategy.npc_policy, ['source_and_player', 'source_only', 'disabled'], 'source_and_player'),
    response_detail: enumValue(strategy.response_detail, ['concise', 'standard', 'detailed'], 'standard'),
    ...(typeof strategy.style === 'string' ? { style: text(strategy.style, 1600) } : {}),
  };
}

function sourceEligible(entry, cursor) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
  const chapterIndex = Number(entry.chapter_index ?? entry.start_chapter_index ?? entry.source_chapter_index);
  if (Number.isSafeInteger(chapterIndex) && chapterIndex > cursor.chapter_index) return false;
  const revealAt = Number(entry.reveal_at ?? entry.source_range?.start);
  if (Number.isFinite(revealAt) && Number.isSafeInteger(chapterIndex) && chapterIndex === cursor.chapter_index && revealAt > cursor.active_end) return false;
  const unlock = entry.unlock_condition;
  if (unlock && typeof unlock === 'object') {
    const unlockChapter = Number(unlock.chapter_index);
    if (Number.isSafeInteger(unlockChapter) && unlockChapter > cursor.chapter_index) return false;
    if (Number.isSafeInteger(unlockChapter) && unlockChapter === cursor.chapter_index && Number(unlock.source_offset || 0) > cursor.active_end) return false;
  }
  return true;
}

function collectionEntries(value, cursor) {
  const entries = Array.isArray(value) ? value : value && typeof value === 'object'
    ? Object.entries(value).map(([id, entry]) => ({ id, ...entry })) : [];
  return entries.filter((entry) => sourceEligible(entry, cursor));
}

function triggerMatch(entry, signals) {
  if (!entry || typeof entry !== 'object') return true;
  if (entry.enabled === false || entry.active === false) return false;
  const raw = entry.triggers ?? entry.keywords ?? entry.tags;
  if (raw == null || raw === '' || (Array.isArray(raw) && raw.length === 0)) return true;
  const triggers = (Array.isArray(raw) ? raw : String(raw).split(/[,，\n]/u)).map((item) => String(item?.text ?? item).trim()).filter(Boolean);
  return triggers.some((trigger) => signals.includes(trigger.toLocaleLowerCase()));
}

function compactCharacter(character) {
  const fixed = Object.fromEntries(Object.entries(character.fixed || {}).filter(([key]) => !/(?:media|image|avatar|portrait|outfit|wardrobe|sprite)/iu.test(key)));
  const clothingView = inspectCharacterClothing(character.variable?.clothing);
  const clothing = clothingView.format === 'legacy'
    ? { format: 'legacy', legacy_text: clothingView.legacy_text }
    : clothingView.format === 'layered'
      ? { format: 'layered', layers: cleanObject(clothingView.layers) }
      : clothingView.format === 'invalid'
        ? { format: 'invalid', errors: clothingView.errors }
        : null;
  return {
    id: String(character.id),
    fixed: cleanObject(fixed),
    story_role: character.story_role || 'supporting',
    can_reply: character.can_reply === true,
    temporary: {
      behavior: text(character.temporary?.behavior, 320),
      expression: text(character.temporary?.expression, 160),
      psychology: text(character.temporary?.psychology, 320),
      ...(character.temporary?.pose ? { pose: cleanObject(character.temporary.pose) } : {}),
      ...(character.temporary?.holdingItem ? { holdingItem: text(character.temporary.holdingItem, 240) } : {}),
      ...(Array.isArray(character.temporary?.effects) ? { effects: cleanObject(character.temporary.effects) } : {}),
      ...(Array.isArray(character.temporary?.scheduleExceptions) ? { scheduleExceptions: cleanObject(character.temporary.scheduleExceptions) } : {}),
    },
    variable: {
      ...(clothing ? { clothing } : {}),
      ...(character.variable?.attitude ? { attitude: text(character.variable.attitude, 240) } : {}),
      ...(character.variable?.relationship ? { relationship: clone(character.variable.relationship) } : {}),
      ...(character.variable?.intimacy != null ? { intimacy: clone(character.variable.intimacy) } : {}),
      ...(character.variable?.socialIdentity ? { socialIdentity: text(character.variable.socialIdentity, 240) } : {}),
      ...(character.variable?.residentLocation ? { residentLocation: cleanObject(character.variable.residentLocation) } : {}),
      ...(Array.isArray(character.variable?.memories) ? { memories: character.variable.memories.map((item) => ({ id: String(item?.id || ''), text: text(item?.text ?? item, 60000) })) } : {}),
      ...(Array.isArray(character.variable?.effects) ? { effects: cleanObject(character.variable.effects) } : {}),
      ...(Array.isArray(character.variable?.development) ? { development: cleanObject(character.variable.development) } : {}),
      ...(character.variable?.sceneActivity ? { sceneActivity: cleanObject(character.variable.sceneActivity) } : {}),
    },
    location: clone(character.location ?? null),
    present: character.present !== false,
    ...(character.sceneParticipation ? { sceneParticipation: clone(character.sceneParticipation) } : {}),
    ...(character.temporaryNpc ? { temporaryNpc: clone(character.temporaryNpc) } : {}),
    provenance_by_path: cleanObject(character.provenance_by_path || {}),
    unavailable_paths: cleanObject(character.unavailable_paths || []),
    ...(Array.isArray(character.locked_fields) && character.locked_fields.length
      ? { locked_fields: character.locked_fields }
      : (character.extra?.chuanshu?.field_locks
          ? { locked_fields: Object.entries(character.extra.chuanshu.field_locks).filter(([, l]) => l && l.locked).map(([p]) => p) }
          : {})),
  };
}

function runtimeCharacter(character){
  const fixed=Object.fromEntries(Object.entries(character.fixed||{}).filter(([key])=>!/(?:media|image|avatar|portrait|sprite)/iu.test(key)));
  const locks = character.extra?.chuanshu?.field_locks || {};
  const lockedFields = Object.entries(locks).filter(([, l]) => l && l.locked).map(([p]) => p);
  const extra=clone(character.extra||{});delete extra.chuanshu;delete extra.legacy;
  const variable=clone(character.variable||{});
  delete variable.possibilities;
  if(Array.isArray(variable.memories)){
    variable.memories=variable.memories.map((item)=>{
      if(typeof item==='string')return item;
      return {id:String(item?.id||''),text:text(item?.text??item?.content??item?.summary??'',60000)};
    });
  }
  return {
    id:String(character.id),
    fixed:clone(fixed),
    temporary:clone(character.temporary||{}),
    variable,
    location:clone(character.location||character.temporary?.location||null),
    present:character.present!==false,
    can_reply:character.can_reply===true,
    can_reply_on_arrival:character.can_reply_on_arrival===true,
    ...(lockedFields.length ? { locked_fields: lockedFields } : {}),
    extra
  };
}
function characterSilhouette(character){
  return {id:String(character.id),name:character.fixed?.name||'',location:clone(character.location||character.temporary?.location||null),behavior:character.temporary?.behavior||'',psychology:character.temporary?.psychology||'',expression:character.temporary?.expression||'',pose:clone(character.temporary?.pose||{}),can_reply:false};
}

function cleanObject(value, depth = 0) {
  if (typeof value === 'string') return text(value, depth > 2 ? 1800 : 5000);
  if (Array.isArray(value)) return value.slice(-40).map((item) => cleanObject(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value).slice(0, 100);
  return Object.fromEntries(entries.map(([key, item]) => [key, cleanObject(item, depth + 1)]));
}

/** Build a JSON-safe context without cutting serialized JSON at an arbitrary byte. */
export function buildStoryContext({ world, cursor, action = '', sourceText = '', recentHistory = [], visibleCharacters = [], visibleEvents = [], budgetChars = 72000 }) {
  const memoryView = projectMemoryCompression({...world, characters: visibleCharacters}, cursor);
  visibleCharacters = visibleCharacters.map((character) => ({...character, variable: {...character.variable, memories: memoryView.characterMemories[String(character.id)] || character.variable?.memories || []}}));
  const summaryCount = memoryView.validScopes.includes('world') ? world.memoryCompression.scopes.world.summary.length : 0;
  const worldMemories = summaryCount
    ? [...memoryView.worldMemories.slice(0, summaryCount), ...memoryView.worldMemories.slice(summaryCount).slice(-24)]
    : memoryView.worldMemories.slice(-24);
  const strategy = normalizeGenerationStrategy(world.generationStrategy);
  const playerCharacterId = String(world.player?.character_id || '');
  const boundCharacter = playerCharacterId ? visibleCharacters.find((character) => String(character.id) === playerCharacterId) : null;
  const playerContext = playerCharacterId ? {
    character_id: playerCharacterId,
    name: boundCharacter?.fixed?.name || '',
    role: boundCharacter?.fixed?.role || '',
    behavior: boundCharacter?.temporary?.behavior || '',
    pose: boundCharacter?.temporary?.pose || {},
    clothing: clone(boundCharacter?.variable?.clothing || world.player?.clothing || {}),
    location: clone(world.player?.location || world.location || null)
  } : cleanObject(world.player || {});
  const signals = `${action}\n${sourceText}\n${world.scene?.title || ''}\n${world.scene?.summary || ''}`.toLocaleLowerCase();
  const matched = (collection) => collectionEntries(collection, cursor).filter((entry) => triggerMatch(entry, signals)).map((entry) => cleanObject(entry));
  const guest = c => c.temporaryNpc && !c.temporaryNpc.pinned;
  const sceneNpcs = visibleCharacters.filter(c=>guest(c) && c.present!==false && c.temporaryNpc.status==='active' && c.context_mode!=='silhouette').map(c=>cleanObject({
    id:c.id,...c.fixed,behavior:c.temporary?.behavior,expression:c.temporary?.expression,hairStyle:c.variable?.hairStyle,can_reply:c.can_reply
  }));
  visibleCharacters = visibleCharacters.filter(c=>!guest(c));
  const context = {
    ...(sceneNpcs.length ? {scene_npcs:sceneNpcs} : {}),
    possibilities: possibilityContext((world.characters || visibleCharacters).filter(c=>!guest(c)), new Set(visibleCharacters.map(c => String(c.id)))),
    player: playerContext,
    player_character_id: playerCharacterId || null,
    location: cleanObject(world.location || null),
    time: text(world.time, 120),
    background: text(world.background, 2400),
    author_prompt: text(world.prompt, 12000),
    generation_strategy: strategy,
    source_scene: { id: cursor.active_window?.scene_id || cursor.active_window?.window_id || '', label: cursor.active_window?.scene_label || cursor.chapter_title || '' },
    current_scene: cleanObject(world.scene || { title: cursor.chapter_title || '', source_scene_id: cursor.active_window?.scene_id || '' }),
    skills: matched(world.skills),
    worldbook: matched(world.worldbook),
    decision_cards: matched(world.decisionCards),
    visible_events: visibleEvents.map((entry) => cleanObject(entry)),
    event_jump_state: cleanObject(world.eventJumpState || {}),
    event_story_state: cleanObject(world.eventStoryState || {}),
    records: collectionEntries(world.records, cursor).slice(-24).map((entry) => cleanObject(entry)),
    world_memories: (world.character_policy === 'rumu-runtime-v2' ? memoryView.worldMemories : worldMemories).map((item) => {
      if (typeof item === 'string') return item;
      return { id: String(item?.id || ''), text: text(item?.text ?? item?.content ?? item?.summary ?? '', 60000) };
    }),
    memory_compression: { scopes: memoryView.validScopes },
    memory_config: cleanObject(world.memoryConfig || {}),
    calendar: cleanObject(world.calendar || {}),
    location_registry: cleanObject(placeContext(world)),
    spatial_links: cleanObject(world.spatialLinks || []),
    schedules: cleanObject(world.schedules || []),
    characters: world.character_policy==='rumu-runtime-v2'?visibleCharacters.filter((item)=>item.context_mode!=='silhouette').map(runtimeCharacter):visibleCharacters.map(compactCharacter),
    ...(world.character_policy==='rumu-runtime-v2'?{character_silhouettes:visibleCharacters.filter((item)=>item.context_mode==='silhouette').map(characterSilhouette)}:{}),
    recent_history: recentHistory.slice(-20).map((item) => ({ role: item.role, content: text(item.content, 1800) })),
  };

  const limit = Math.max(4000, Math.min(400000, Math.floor(Number(budgetChars) || 72000)));
  const omitted = [];
  const optionalCollections = ['recent_history', ...(world.character_policy==='rumu-runtime-v2'||memoryView.validScopes.includes('world')?[]:['world_memories']), 'records', 'decision_cards', 'skills', 'worldbook', 'visible_events', 'schedules', 'spatial_links', 'calendar'];
  let serialized = JSON.stringify(context);
  let size=serialized.length;
  for (const key of optionalCollections) {
    if (size<=limit) break;
    const value=context[key];
    if (Array.isArray(value) ? value.length : Object.keys(value || {}).length) {
      size-=JSON.stringify(value).length-2;
      context[key]=Array.isArray(value)?[]:{};
      omitted.push(key);
    }
  }
  if (omitted.length) serialized=JSON.stringify(context);
  if (serialized.length > limit && world.character_policy!=='rumu-runtime-v2') {
    context.characters = context.characters.slice(0, 12).map((character) => ({ id: character.id, fixed: { name: character.fixed.name }, present: character.present }));
    omitted.push('character_details');
    serialized = JSON.stringify(context);
  }
  if (serialized.length > limit) {
    context.author_prompt = text(context.author_prompt, 1200);
    context.background = text(context.background, 500);
    omitted.push('long_world_text');
    serialized = JSON.stringify(context);
  }
  return {
    context,
    serialized,
    manifest: { context_chars: serialized.length, budget_chars: limit, omitted_fields: omitted, included_fields: Object.keys(context) },
  };
}
