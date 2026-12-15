import { describeExpression } from '../../shared/domain/character-profile-contract.mjs';
import { intimacyForPlay } from '../../shared/domain/intimacy-turn-state.mjs';
import { placeContext } from './place-memory.mjs';
import { possibilityContext } from './character-details.mjs';
import { projectMemoryCompression } from './story-memory-compression.mjs';
import { inspectCharacterClothing, playerLockedFields } from '../../shared/domain/character-state-schema.mjs';
import { isIncapacitated } from '../../shared/domain/world-runtime.mjs';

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

// Keep expired entries in the save and its observations for history and undo.
// A closed possibility, a lock or can_reply:false still has meaning in play.
export function activeStateForPrompt(group) {
  if (!Array.isArray(group?.effects)) return group;
  const { effects, ...rest } = group;
  const active = effects.filter(effect => effect != null && effect.active !== false);
  return active.length ? { ...rest, effects: active } : rest;
}

export function activeCharacterForPrompt(character) {
  const hidden = new Set();
  for (const key of ['temporary', 'variable']) {
    const effects = character[key]?.effects;
    if (Array.isArray(effects)) for (const e of effects) {
      if (e?.active === false && e.id) hidden.add(key + '.effects#' + e.id);
    }
  }
  const view = { ...character, temporary: activeStateForPrompt(character.temporary), variable: activeStateForPrompt(character.variable) };
  // Project a copy. The stored key is internal and can anchor the next
  // response on an English enum even when a Chinese description exists.
  if (view.temporary && typeof view.temporary==='object' && ('expression' in view.temporary || 'expressionKey' in view.temporary)) {
    const description=describeExpression(view.temporary);
    view.temporary={...view.temporary};
    delete view.temporary.expressionKey;
    if(description)view.temporary.expression=description;
    else if(view.temporary.expression)delete view.temporary.expression;
  }
  if (view.variable?.intimacy) {
    view.variable = { ...view.variable, intimacy: intimacyForPlay(view.variable.intimacy) };
  }
  if (hidden.size && character.provenance_by_path) {
    view.provenance_by_path = Object.fromEntries(Object.entries(character.provenance_by_path).filter(([path]) => !hidden.has(path)));
  }
  return view;
}

// Do not expand sparse NPC outfits. A missing layer is unknown for walk-ons,
// while an explicitly cleared layer remains known on the next turn.
function wearForPrompt(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return Object.fromEntries(Object.entries(raw).map(([key, value]) =>
    [key, value === null || (typeof value === 'string' && !value.trim()) ? '无' : value]));
}

function compactCharacter(character) {
  const fixed = Object.fromEntries(Object.entries(character.fixed || {}).filter(([key]) => key!=='firstMessage'&&!/(?:media|image|avatar|portrait|outfit|wardrobe|sprite)/iu.test(key)));
  const clothingView = inspectCharacterClothing(character.variable?.clothing);
  const clothing = clothingView.format === 'legacy'
    ? { format: 'legacy', legacy_text: clothingView.legacy_text }
    : clothingView.format === 'layered'
      ? { format: 'layered', layers: cleanObject(wearForPrompt(character.variable.clothing)) }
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
      relationship: {...clone(character.variable?.relationship||{}), obedience:character.variable?.relationship?.obedience??0},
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
  const fixed=Object.fromEntries(Object.entries(character.fixed||{}).filter(([key])=>key!=='firstMessage'&&!/(?:media|image|avatar|portrait|sprite)/iu.test(key)));
  const locks = character.extra?.chuanshu?.field_locks || {};
  const lockedFields = Object.entries(locks).filter(([, l]) => l && l.locked).map(([p]) => p);
  const extra=clone(character.extra||{});delete extra.chuanshu;delete extra.legacy;
  const variable=clone(character.variable||{});
  if (variable.clothing) variable.clothing=wearForPrompt(variable.clothing);
  variable.relationship={...variable.relationship,obedience:variable.relationship?.obedience??0};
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
    ...(character.temporaryNpc ? {temporaryNpc:true} : {}),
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
  const fixed=character.fixed||{}, temporary=character.temporary||{};
  const identity=[fixed.role,character.variable?.socialIdentity,...(Array.isArray(fixed.identityKeywords)?fixed.identityKeywords:[])];
  const role=[...new Set(identity.filter(v=>typeof v==='string'&&v.trim()).map(v=>v.trim()))].join('、');
  const location=character.location||temporary.location;
  // Only a short, visible event about the last location travels with an off-screen role.
  const place=location?.path?.at(-1);
  const recent=character.variable?.memories?.findLast?.(m=>
    typeof m?.text==='string' && (m.turn_id || (m.source==='manual' && place && m.text.includes(place))));
  const conditions=(Array.isArray(temporary.effects)?temporary.effects:[]).filter(effect=>effect?.condition&&effect.active).map(effect=>effect.label);
  return {
    id:String(character.id),name:fixed.name||'',role:text(role,52),
    last_location:location?.path?.length?clone(location.path):clone(location||null),
    last_behavior:text(temporary.behavior,60),
    ...(recent?{last_event:text(recent.text,52)}:{}),
    ...(temporary.psychology?{psychology:text(temporary.psychology,60)}:{}),
    ...(temporary.expression?{expression:text(temporary.expression,32)}:{}),
    ...(temporary.pose?{pose:clone(temporary.pose)}:{}),
    ...(conditions.length?{conditions}:{}),
    ...(character.schedule_exception?{schedule_exception:true}:{}),
    can_reply_on_arrival:!isIncapacitated(character)
  };
}

function cleanObject(value, depth = 0) {
  if (typeof value === 'string') return text(value, depth > 2 ? 1800 : 5000);
  if (Array.isArray(value)) return value.slice(-40).map((item) => cleanObject(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value).slice(0, 100);
  return Object.fromEntries(entries.map(([key, item]) => [key, cleanObject(item, depth + 1)]));
}

/** Build a JSON-safe context without cutting serialized JSON at an arbitrary byte. */
export function buildStoryContext({ world, cursor, action = '', sourceText = '', recentHistory = [], visibleCharacters = [], visibleEvents = [], budgetChars = 72000, numberPossibilities = false }) {
  const memoryView = projectMemoryCompression({...world, characters: visibleCharacters}, cursor);
  visibleCharacters = visibleCharacters.map(character => activeCharacterForPrompt({
    ...character,
    variable: { ...character.variable, memories: memoryView.characterMemories[String(character.id)] || character.variable?.memories || [] }
  }));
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
    ...(world.player?.situation ? { situation: world.player.situation } : {}),
    behavior: boundCharacter?.temporary?.behavior || '',
    pose: boundCharacter?.temporary?.pose || {},
    clothing: clone(boundCharacter?.variable?.clothing || world.player?.clothing || {}),
    ...(boundCharacter?.temporary?.effects?.length?{effects:clone(boundCharacter.temporary.effects)}:{}),
    location: clone(world.player?.location || world.location || null)
  } : cleanObject(activeStateForPrompt(world.player || {}));
  if (playerContext.clothing) playerContext.clothing=wearForPrompt(playerContext.clothing);
  delete playerContext.field_locks;
  const playerCard = playerCharacterId ? world.characters?.find(character => String(character.id) === playerCharacterId) : null;
  const locks = playerLockedFields(world.player, playerCard);
  if (locks.length) playerContext.locked_fields = locks;
  const signals = `${action}\n${sourceText}\n${world.scene?.title || ''}\n${world.scene?.summary || ''}`.toLocaleLowerCase();
  const matched = (collection) => collectionEntries(collection, cursor).filter((entry) => triggerMatch(entry, signals)).map((entry) => cleanObject(entry));
  const guest = c => c.temporaryNpc && !c.temporaryNpc.pinned;
  const sceneNpcs = visibleCharacters.filter(c=>guest(c) && c.present!==false && c.temporaryNpc.status==='active' && c.context_mode!=='silhouette').map(c=>cleanObject({
    id:c.id,...c.fixed,behavior:c.temporary?.behavior,expression:c.temporary?.expression,hairStyle:c.variable?.hairStyle,can_reply:c.can_reply,
    ...(c.temporary?.pose && Object.values(c.temporary.pose).some(Boolean) ? {pose:c.temporary.pose} : {}),
    ...(c.variable?.clothing && Object.keys(c.variable.clothing).length ? {clothing:wearForPrompt(c.variable.clothing)} : {}),
    ...(c.temporary?.effects?.length?{effects:c.temporary.effects}:{})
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
    ...(world.character_policy==='rumu-runtime-v2'?{character_silhouettes:visibleCharacters.filter((item)=>item.context_mode==='silhouette'&&item.present!==false).map(characterSilhouette)}:{}),
    recent_history: recentHistory.map((item) => ({ role: item.role, ...(item.speaker ? {speaker:text(item.speaker,120)} : {}), content: text(item.content, 1800) })),
  };

  // Do not expose long stable IDs on the story wire. Other readers keep
  // the existing shape. No private prompt is added to a disabled condition.
  const possibilityRefs = numberPossibilities ? context.possibilities : null;
  if (possibilityRefs) {
    context.possibilities = possibilityRefs.map(({id,...row},i)=>({n:i+1,...row}));
  }
  const limit = Math.max(4000, Math.min(400000, Math.floor(Number(budgetChars) || 72000)));
  const omitted = [];
  const optionalCollections = ['recent_history', ...(world.character_policy==='rumu-runtime-v2'||memoryView.validScopes.includes('world')?[]:['world_memories']), 'records', 'decision_cards', 'skills', 'worldbook', 'visible_events', 'schedules', 'spatial_links', 'calendar'];
  let serialized = JSON.stringify(context);
  let size=serialized.length;
  while (size > limit && context.recent_history.length) {
    const next = context.recent_history.findIndex((item,i)=>i>0 && item.role==='user');
    if (next < 0) break;
    const removed = context.recent_history.splice(0,next);
    size -= JSON.stringify(removed).length - 1;
    if (!omitted.includes('earlier_turns')) omitted.push('earlier_turns');
  }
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
    ...(possibilityRefs ? {possibilityRefs} : {}),
    manifest: { context_chars: serialized.length, budget_chars: limit, omitted_fields: omitted, included_fields: Object.keys(context) },
  };
}
// Count player turns, not persisted receipts, scene updates or individual speakers.
export function dialogueHistory(messages, turns = 5) {
  const limit = Math.max(0, Math.min(30, Math.floor(Number(turns))));
  if (!limit) return [];
  const result = [];
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!['action','narrative','reply'].includes(m?.type) || !m.content?.trim()) continue;
    const speaker = m.type === 'reply' ? m.display_name || m.character_id || m.speaker_id || '角色'
      : m.type === 'action' ? '玩家' : '旁白';
    result.push({role:m.role, speaker, content:m.content});
    if (m.type === 'action' && ++count >= limit) break;
  }
  return result.reverse();
}
