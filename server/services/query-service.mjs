import { activeCharacterForPrompt } from './story-context.mjs';
import { storyMemoryCursor } from '../../shared/domain/story-memory-visibility.mjs';
import { readChapters } from './chapter-scan.mjs';
import { textView } from '../../shared/domain/source-text.mjs';
import { generatedDetails, CHARACTER_DETAIL_GUIDE } from './character-details.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';
import { normalizeAssistantCharacterGenerationToolArguments, parseArchiveActionPlan } from './archive-action-plan.mjs';
import { mergeProviderUsage } from './token-usage.mjs';
import { promptMessage, renderPrompt } from './prompt-service.mjs';
import { resolveCharacterView } from '../../shared/domain/character-state-projection.mjs';
import { sameScene } from '../../shared/domain/world-runtime.mjs';
import { normalizeDecisionCard } from '../../shared/domain/decision-card-contract.mjs';
import { AssistantOperationStore } from './assistant-operation-store.mjs';
import { STORY_ASSISTANT_PROTOCOL_VERSION, STORY_ASSISTANT_TOOLS, STORY_ASSISTANT_TOOL_REGISTRY, validateStoryAssistantToolArguments } from './assistant-tool-registry.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { inspectFixedCardMetaLanguage, inspectProfileCompleteness, isCreativeInferencePath, normalizeExactNumericAge, REQUIRED_PROFILE_PATHS } from '../../shared/domain/character-profile-contract.mjs';
import { toGroupedCard, validateCard } from '../../shared/domain/card-adapter.mjs';
import { CHARACTER_CLOTHING_LAYERS, CHARACTER_STATE_FIELDS, isControlledCharacterStatePath } from '../../shared/domain/character-state-schema.mjs';
import { characterRemovalReferences } from './story-service.mjs';
import { SOURCE_OFFSET_BASIS } from '../../shared/domain/source-text.mjs';

const now = () => new Date().toISOString();

const clip = (value, limit = 1200) => String(value ?? '').slice(0, limit);
const DEFAULT_ASSISTANT_HISTORY_BUDGET = 12000;
const MAX_ASSISTANT_HISTORY_BUDGET = 1000000;
const FORBIDDEN_DECISION_CARD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const INLINE_CHARACTER_INITIAL_FIELDS = Object.freeze([
  ['temporary.present', true, '新角色加入名册后默认启用，按所在地点参与互动。'],
  ['temporary.behavior', '等待互动', '新角色导入时从中性等待状态开始，不继承后续剧情行动。'],
  ['temporary.expression', '平静', '新角色导入时采用中性表情，不继承后续剧情表情。'],
  ['temporary.expressionKey', 'neutral', '新角色导入时采用中性表情标记。'],
  ['temporary.psychology', '平常', '新角色导入时采用中性心理状态，不继承后续剧情心理。'],
  ['temporary.pose.upper', '自然放松', '新角色导入时采用中性上身姿态，不继承后续剧情姿势。'],
  ['temporary.pose.lower', '自然站立', '新角色导入时采用中性下身姿态，不继承后续剧情姿势。'],
  ['temporary.effects', [], '新角色卡不继承首次出场之后的伤势或状态效果。'],
  ['temporary.scheduleExceptions', [], '新角色卡不继承后续剧情形成的临时日程例外。'],
  ['variable.attitude', '中立', '新角色尚未与玩家建立剧情态度；这是初始值，不是原作事实。'],
  ['variable.relationship.affection', 0, '新角色的初始好感从零开始；这是初始值，不是原作事实。'],
  ['variable.relationship.trust', 0, '新角色的初始信任从零开始；这是初始值，不是原作事实。'],
  ['variable.relationship.familiarity', 0, '新角色的初始熟悉度从零开始；这是初始值，不是原作事实。'],
  ['variable.memories', [], '新角色没有已积累的互动记忆；这是初始空集合，不是原作事实。'],
  ['variable.effects', [], '新角色卡不继承后续剧情中的伤势或状态效果。'],
  ['variable.sceneActivity', '', '新角色卡不继承原文窗口末尾的当前场景活动。'],
  ['variable.development', [], '新角色没有已积累的互动成长；这是初始空集合，不是原作事实。']
].map(([field, value, rationale]) => Object.freeze({ field, value, rationale })));

function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function valueAtPath(root, path) {
  return String(path).split('.').reduce((value, key) => isRecord(value) ? value[key] : undefined, root);
}

function setAtPath(root, path, value) {
  const parts = String(path).split('.');
  let target = root;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(target[part])) target[part] = {};
    target = target[part];
  }
  target[parts.at(-1)] = structuredClone(value);
}

function normalizeCharacterName(value) { return String(value || '').trim().normalize('NFC').toLocaleLowerCase(); }

function pathsOverlap(left, right) {
  return left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);
}

function assistantInlineCharacterId(storyId,messageId,actionIndex) {
  return `assistant_inline_${createHash('sha256').update(`${storyId}:${messageId}:${actionIndex}`).digest('hex').slice(0,32)}`;
}

function explicitlyRequestsInlineCharacterCard(value) {
  const text=String(value||'').replace(/(?:不要|别|无需|不需要|不必|不想|不再)[^，。！？；;\n]{0,24}/gu,'');
  const requestsCard=/(?:角色卡|人物卡)/u.test(text)&&/(?:生成|创建|新增|补全|导入|加入|制作|设计|撰写)/u.test(text);
  const requestsRefresh=/(?:刷新|重做|重新生成|更新).{0,12}(?:现有|已有|这张|该|原有)?(?:角色卡|人物卡|卡片)|(?:现有|已有|这张|该|原有)?(?:角色卡|人物卡|卡片).{0,12}(?:刷新|重做|重新生成|更新)/u.test(text);
  const requestsScopedGeneration=/(?:按|按照|根据|依据|选择|指定|从).{0,14}(?:原文)?(?:范围|章节)|(?:章节|范围).{0,12}(?:批量)?生成/u.test(text);
  return requestsCard&&!requestsRefresh&&!requestsScopedGeneration;
}

function hasMeaningfulValue(value) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasMeaningfulValue);
  return Boolean(isRecord(value) && Object.values(value).some(hasMeaningfulValue));
}

function assistantHistoryBudget(value) {
  if (value == null) return DEFAULT_ASSISTANT_HISTORY_BUDGET;
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) return DEFAULT_ASSISTANT_HISTORY_BUDGET;
  if (parsed === 0) return Number.POSITIVE_INFINITY;
  return Math.min(parsed, MAX_ASSISTANT_HISTORY_BUDGET);
}

function fitAssistantHistory(history, budget) {
  if (budget === Number.POSITIVE_INFINITY) return history;
  let remaining = budget;
  const selected = [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    const length = Array.from(String(message.content ?? '')).length;
    if (length > remaining) break;
    selected.push(message);
    remaining -= length;
  }
  return selected.reverse();
}

function assistantLimit(value, { name, minimum, maximum, fallback }) {
  if (value == null) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new HttpError(400, 'assistant_limit_invalid', `${name} 必须为 ${minimum} 到 ${maximum} 之间的整数。`);
  }
  return parsed;
}

function clampLegacyAssistantLimit(value, { minimum, maximum, fallback }) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? Math.max(minimum, Math.min(maximum, parsed)) : fallback;
}

function isCanonicalDecisionCardDelete(command, story) {
  if (!command || command.op !== 'delete' || command.entity_type !== 'decision_card' || command.patch && Object.keys(command.patch).length) return false;
  const current = story?.state?.world?.decisionCards;
  const entries = Array.isArray(current)
    ? current.map((item) => [String(item?.id || ''), item])
    : current && typeof current === 'object' ? Object.entries(current) : [];
  const entry = entries.find(([key, item]) => key === String(command.entity_id) || String(item?.id || '') === String(command.entity_id));
  if (!entry || String(entry[1]?.id || '') !== String(command.entity_id)) return false;
  try {
    const normalized = normalizeDecisionCard(entry[1], { idFactory: () => String(entry[1]?.id || '') });
    return normalized.id === String(command.entity_id) && (Array.isArray(current) || entry[0] === normalized.id);
  } catch { return false; }
}

function assertSafeAssistantAuthoringAction(action, story) {
  const commands = Array.isArray(action?.commands) ? action.commands : [];
  const command = commands.length === 1 ? commands[0] : null;
  const safeDeleteTypes = new Set(['worldbook', 'skill', 'record', 'memory', 'schedule', 'message', 'decision_card', 'location', 'spatial_link']);
  const safeSingleDelete = command?.op === 'delete'
    && safeDeleteTypes.has(command.entity_type)
    && (!command.patch || Object.keys(command.patch).length === 0)
    && (command.entity_type !== 'decision_card' || isCanonicalDecisionCardDelete(command, story));
  const safeSingleEdit = command && ['create', 'update', 'enable'].includes(command.op)
    && !['event', 'world_profile', 'player_profile'].includes(command.entity_type);
  if (!command || !(safeSingleDelete || safeSingleEdit)) {
    throw new HttpError(409, 'authoring_preview_only', '批量、高影响或不支持撤销的作者建议只能预览；请拆成一项明确的普通修改后重新确认。');
  }
}

function assistantEditReceiptSpec(action, story) {
  if (!action || typeof action !== 'object' || !story?.state?.world) return null;
  const scalar = (value) => value == null || ['string', 'number', 'boolean'].includes(typeof value);
  const change = (entityType, entityId, path, before, after) => ({
    command_id: '', entity_type: entityType, entity_id: String(entityId || 'story'), path,
    before: before ?? null, after: after ?? null,
  });
  if (action.type === 'edit_player') {
    const patch = action.patch;
    const keys = patch && typeof patch === 'object' && !Array.isArray(patch) ? Object.keys(patch) : [];
    const key = keys[0];
    const limits={name:120,role:240,background:8000,behavior:500};
    if (keys.length !== 1 || !Object.hasOwn(limits,key) || !scalar(patch[key]) || typeof patch[key] !== 'string' || !patch[key].trim() || patch[key].length>limits[key]) return null;
    if(key==='behavior'&&String(story.state.world.player?.character_id||''))return null;
    return { target: 'player', patch, changes: [change('player_profile', 'player', `world.player.${key}`, story.state.world.player?.[key], patch[key])] };
  }
  if (action.type === 'edit_world') {
    const patch = action.patch;
    const keys = patch && typeof patch === 'object' && !Array.isArray(patch) ? Object.keys(patch) : [];
    if (keys.length !== 1 || keys[0] !== 'timeNote' || typeof patch.timeNote !== 'string' || patch.timeNote.length > 120) return null;
    return { target: 'world', patch, changes: [change('world_profile', 'story', 'world.timeNote', story.state.world.timeNote, patch.timeNote)] };
  }
  if (action.type === 'append_world_item' && action.bucket === 'decisionCards') {
    const current=story.state.world.decisionCards;
    const isMap=current!=null&&typeof current==='object'&&!Array.isArray(current);
    if(current!=null&&!Array.isArray(current)&&!isMap)return null;
    let card;
    try{card=normalizeDecisionCard(action.item,{idFactory:()=>String(action.item?.id||'')});}catch{return null;}
    const entries=isMap?Object.entries(current):Array.from(current||[],(item,index)=>[String(index),item]);
    if(entries.length>=50||entries.some(([key,item])=>String(key)===card.id||String(item?.id||'')===card.id))return null;
    const patch={decisionCards:isMap?{...structuredClone(current),[card.id]:card}:[...(current||[]),card]};
    return {target:'world',patch,changes:[change('decision_card',card.id,`world.decisionCards.${card.id}`,null,card)]};
  }
  if (action.type === 'set_numeric_value') {
    const path = Array.isArray(action.path) ? action.path.map(String) : [];
    const character = action.scope === 'character'
      ? (story.state.world.characters || []).find((item) => String(item.id) === String(action.character_id || ''))
      : null;
    if (!character || path.length !== 3 || path[0] !== 'variable' || path[1] !== 'relationship' || !['affection', 'trust', 'familiarity','obedience'].includes(path[2])) return null;
    const relationship = character.variable?.relationship;
    const before = relationship?.[path[2]] ?? (path[2]==='obedience'?0:undefined);
    if (typeof before !== 'number' || !Number.isFinite(before) || typeof action.value !== 'number' || !Number.isFinite(action.value)) return null;
    return {
      target: 'numeric',
      patch: { scope: 'character', character_id: String(character.id), path, value: action.value },
      changes: [change('character', character.id, `variable.relationship.${path[2]}`, before, action.value)],
    };
  }
  if (action.type === 'edit_character') {
    const patch = action.patch;
    const character = (story.state.world.characters || []).find((item) => String(item.id) === String(action.character_id || ''));
    if (!character || !patch || typeof patch !== 'object' || Array.isArray(patch)) return null;
    const groups = Object.keys(patch);
    if (groups.length !== 1 || !['fixed', 'temporary', 'variable'].includes(groups[0])) return null;
    const group = groups[0];
    const fields = patch[group];
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
    if (group === 'fixed') {
      const keys = Object.keys(fields);
      const key = keys[0];
      const allowed = new Set(['name','gender','role','description','background','firstMessage','age','mbti','personalityKeywords','identityKeywords','hairColor','appearance','body']);
      const value = fields[key];
      const isKeywords = ['personalityKeywords','identityKeywords'].includes(key);
      const validValue = isKeywords
        ? Array.isArray(value) && value.length >= 1 && value.every((item) => typeof item === 'string' && item.trim())
        : typeof value === 'string' && Boolean(value.trim());
      if (keys.length !== 1 || !allowed.has(key) || !validValue) return null;
      if (!inspectFixedCardMetaLanguage({ fixed: fields }).valid) return null;
      const before = character.fixed?.[key] ?? null;
      if (canonicalJson(before) === canonicalJson(value)) return null;
      return { target: 'character', characterId: String(character.id), patch, changes: [change('character', character.id, `fixed.${key}`, before, value)] };
    }
    if (group === 'temporary') {
      const keys = Object.keys(fields);
      const key = keys[0];
      if (keys.length !== 1 || !['behavior', 'expression', 'psychology'].includes(key) || typeof fields[key] !== 'string' || fields[key].length > 2400) return null;
      return { target: 'character', characterId: String(character.id), patch, changes: [change('character', character.id, `temporary.${key}`, character.temporary?.[key], fields[key])] };
    }
    const keys = Object.keys(fields);
    if (keys.length !== 1 || keys[0] !== 'relationship' || !fields.relationship || typeof fields.relationship !== 'object' || Array.isArray(fields.relationship)) return null;
    const metrics = Object.keys(fields.relationship);
    const metric = metrics[0];
    const value = fields.relationship[metric];
    if (metrics.length !== 1 || !['affection', 'trust', 'familiarity','obedience'].includes(metric) || typeof value !== 'number' || !Number.isFinite(value)) return null;
    const bounds = { affection: [-100, 100], trust: [0, 100], familiarity: [0, 100], obedience: [-100, 100] }[metric];
    if (!Number.isInteger(value) || value < bounds[0] || value > bounds[1]) return null;
    const before = character.variable?.relationship?.[metric] ?? (metric==='obedience'?0:undefined);
    if (typeof before !== 'number' || !Number.isFinite(before)) return null;
    return { target: 'character', characterId: String(character.id), patch, changes: [change('character', character.id, `variable.relationship.${metric}`, before, value)] };
  }
  if (action.type === 'remove_character') {
    const characterId = String(action.character_id || '');
    const character = (story.state.world.characters || []).find((item) => String(item.id) === characterId);
    if (!character) return null;
    const name = String(character.fixed?.name || character.name || characterId);
    const role = String(character.fixed?.role || '');
    const changes = [change('character', characterId, `world.characters.${characterId}`, { id: characterId, name, ...(role ? { role } : {}) }, null)];
    if (String(story.state.world.player?.character_id || '') === characterId) {
      changes.push(change('player_profile', 'player', 'world.player.character_id', characterId, null));
    }
    return {
      target: 'remove_character', characterId, patch: {}, changes,
      blockingReferences: characterRemovalReferences(story.state.world, characterId),
    };
  }
  return null;
}

function throwIfAssistantCharacterRemovalBlocked(spec) {
  if (!Array.isArray(spec?.blockingReferences) || !spec.blockingReferences.length) return;
  const paths = spec.blockingReferences.map((item) => item.path);
  throw new HttpError(409, 'character_referenced', `角色仍被存档资料引用：${paths.join('、')}。请先修正这些引用，再移出角色。`, { references: spec.blockingReferences });
}

function assistantActionRequestHash(requestId, action) {
  return createHash('sha256').update(canonicalJson({ request_id: requestId, action })).digest('hex');
}

async function assistantActionReceiptAfterRace(archiveCommands,ownerId,storyId,requestId,requestHash){
  if(!archiveCommands)return null;
  let receipt=null;
  try{receipt=await archiveCommands.getCommandReceipt(ownerId,storyId,requestId);}
  catch(error){if(error.status!==404)throw error;}
  if(receipt&&receipt.request_hash!==requestHash)throw new HttpError(409,'assistant_action_request_conflict','该助手操作编号已用于不同的修改内容。');
  return receipt;
}

function numericPaths(root, scope, prefix = [], output = [], depth = 0) {
  if (output.length >= 300 || depth > 8 || root == null || typeof root !== 'object') return output;
  const entries = Array.isArray(root) ? root.entries() : Object.entries(root);
  for (const [key, value] of entries) {
    if (output.length >= 300) break;
    if (prefix.at(-1) === 'effects' && value?.active === false) continue;
    const segment = String(key);
    if (['__proto__','prototype','constructor'].includes(segment)) continue;
    const path = [...prefix, segment];
    if (typeof value === 'number' && Number.isFinite(value)) output.push({ scope, path, value });
    else if (value && typeof value === 'object') numericPaths(value, scope, path, output, depth + 1);
  }
  return output;
}

function compactDecisionCardState(value) {
  if (Buffer.byteLength(canonicalJson(value), 'utf8') <= 2048) return { state: structuredClone(value), truncated: false };
  const budget = { nodes: 0, text: 1600, truncated: false };
  const visit = (item, depth = 0) => {
    budget.nodes += 1;
    if (budget.nodes > 100 || depth > 6) {
      budget.truncated = true;
      return null;
    }
    if (typeof item === 'string') {
      const length = Math.min(item.length, 300, budget.text);
      if (length < item.length) budget.truncated = true;
      budget.text -= length;
      return item.slice(0, length);
    }
    if (Array.isArray(item)) {
      const output = item.slice(0, 30).map((entry) => visit(entry, depth + 1));
      if (output.length < item.length) budget.truncated = true;
      return output;
    }
    if (item && typeof item === 'object') {
      const output = {};
      const entries = Object.entries(item).filter(([key]) => !FORBIDDEN_DECISION_CARD_KEYS.has(key)).slice(0, 30);
      if (entries.length < Object.keys(item).length) budget.truncated = true;
      for (const [key, entry] of entries) {
        if (key.length > 100 || budget.text < key.length) {
          budget.truncated = true;
          continue;
        }
        budget.text -= key.length;
        output[key] = visit(entry, depth + 1);
      }
      return output;
    }
    return item;
  };
  const state = visit(value);
  return { state, truncated: budget.truncated };
}

function summarizeDecisionCards(value, limit = 30) {
  const entries = Array.isArray(value)
    ? value.slice(-limit).map((card, index) => [String(index), card])
    : value && typeof value === 'object'
      ? Object.entries(value).filter(([key]) => !FORBIDDEN_DECISION_CARD_KEYS.has(key)).slice(-limit)
      : [];
  return entries.flatMap(([key, item], index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    try {
      const card = normalizeDecisionCard(item, { idFactory: () => key || `decision-card-${index + 1}` });
      const state = compactDecisionCardState(card.state);
      return [{
        id: clip(card.id, 100),
        name: clip(card.name, 100),
        instructions: clip(card.instructions, 1200),
        state: state.state,
        enabled: card.enabled,
        ...(state.truncated ? { state_truncated: true } : {})
      }];
    } catch {
      return [];
    }
  });
}

function compactStoryContext(story) {
  const state=story.state||{};
  const world=state.world||{};
  const cursor=storyMemoryCursor(story, {
    chapter_index:Number(state.cursor?.chapter_index||0),
    active_end:Number(state.cursor?.active_window?.consumption_range?.end??state.cursor?.next_offset??0),
    document_revision:state.source_binding?.document_revision||''
  });
  const sourceText=String(state.cursor?.active_window?.text||'');
  const characters=(world.characters||[]).slice(0,100).map((character)=>resolveCharacterView(character,cursor,{
    audience:'actor',sourceRevision:cursor.document_revision,branchId:story.current_branch_id,
    sourceText,knownCharacterIds:world.known_character_ids||[],requireKnown:true,
    sameScene:sameScene(character.location||world.location,world.location,world.useSceneIds!==false,world.locationRegistry||[])
  })).filter(Boolean);
  const summarizeItems=(items,limit=30)=>Array.isArray(items)?items.slice(-limit).map((item)=>{
    if(!item||typeof item!=='object')return clip(item,500);
    return Object.fromEntries(['id','title','name','kind','content','summary','description','instructions','triggers','keywords','status','importance','source'].filter((key)=>Object.hasOwn(item,key)).map((key)=>[key,typeof item[key]==='string'?clip(item[key],1200):item[key]]));
  }):[];
  const numeric_values=[];
  numericPaths(world.player||{},'player',[],numeric_values);
  const protectedWorldRoots=new Set(['characters','player','messages','turn','version','initialTime','known_character_ids','generation_epoch','source_binding','artifact_pins']);
  for(const [key,value] of Object.entries(world))if(!protectedWorldRoots.has(key))numericPaths(value,'world',[key],numeric_values);
  for(const character of characters){
    if(numeric_values.length>=300)break;
    const characterValues=[];
    for(const key of ['temporary','variable','location','sceneParticipation','temporaryNpc'])if(character[key]!=null)numericPaths(character[key],'character',[key],characterValues);
    numeric_values.push(...characterValues.slice(0,300-numeric_values.length).map((item)=>({...item,character_id:character.id,name:clip(character.fixed?.name||character.name,120)})));
  }
  const omitUndefined=(value)=>{
    if(Array.isArray(value))return Array.from(value,(item)=>item===undefined?null:omitUndefined(item));
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([,item])=>item!==undefined).map(([key,item])=>[key,omitUndefined(item)]));
    return value;
  };
  return omitUndefined({
    story_id:story.id,revision:story.revision,title:world.title||'',source_document_id:story.document_id,
    cursor:{chapter_index:state.cursor?.chapter_index,chapter_title:state.cursor?.chapter_title,next_offset:state.cursor?.next_offset,chapter_end:state.cursor?.chapter_end},
    current_source_window:clip(state.cursor?.active_window?.text,6000),
    player:{id:world.player?.id,name:clip(world.player?.name,120),role:clip(world.player?.role,500),background:clip(world.player?.background,1200),behavior:clip(world.player?.behavior,500),situation:clip(world.player?.situation,500),location:world.player?.location},
    world:{background:clip(world.background,2000),prompt:clip(world.prompt,2000),location:world.location,time:clip(world.time,120),timeNote:clip(world.timeNote,500),scene:world.scene?{title:clip(world.scene.title,240),summary:clip(world.scene.summary,1200),goal:clip(world.scene.goal,500),tension:clip(world.scene.tension,500),phase:world.scene.phase}:null,turn:world.turn},
    characters:characters.map(activeCharacterForPrompt).map((character)=>({
      id:character.id,name:clip(character.fixed?.name||character.name,120),role:clip(character.fixed?.role,200),description:clip(character.fixed?.description,500),
      story_role:character.story_role,present:character.present,location:character.location,sceneParticipation:character.sceneParticipation,
      can_reply:character.can_reply,
      temporary:{behavior:clip(character.temporary?.behavior,500),expression:clip(character.temporary?.expression,300),psychology:clip(character.temporary?.psychology,500),holdingItem:clip(character.temporary?.holdingItem,200),effects:summarizeItems(character.temporary?.effects,20)},
      variable:{attitude:clip(character.variable?.attitude,500),relationship:character.variable?.relationship||{},clothing:character.variable?.clothing,memories:summarizeItems(character.variable?.memories,100),effects:summarizeItems(character.variable?.effects,20),development:summarizeItems(character.variable?.development,20)},
      provenance_by_path:character.provenance_by_path,unavailable_paths:character.unavailable_paths,
      temporaryNpc:character.temporaryNpc?{status:character.temporaryNpc.status,remainingTurns:character.temporaryNpc.remainingTurns}:undefined
    })),
    records:summarizeItems(world.records),memories:summarizeItems(world.memories),worldbook:summarizeItems(world.worldbook),
    skills:summarizeItems(world.skills),decisionCards:summarizeDecisionCards(world.decisionCards),events:summarizeItems(Array.isArray(world.events)?world.events:Object.values(world.events||{})),
    numeric_values:numeric_values.slice(0,300)
  });
}

function invalidStoryAssistantResponse(message = '助手回复未通过结构化 JSON 校验；本次没有保存回复或操作建议。') {
  return new HttpError(422, 'story_assistant_response_invalid', message);
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  let value;
  try {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('empty tool arguments');
    value = JSON.parse(raw);
  } catch {
    throw invalidStoryAssistantResponse('助手返回的工具参数格式无效；本次没有提交回复或操作建议。');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidStoryAssistantResponse('助手返回的工具参数格式无效；本次没有提交回复或操作建议。');
  }
  return value;
}

function assistantGenerationOperationMatches(operation,action){
  if(!operation||operation.tool_name!=='generate_character_cards')return false;
  let storedArguments;
  try{storedArguments=JSON.parse(operation.args_json||'null');}catch{return false;}
  if(createHash('sha256').update(canonicalJson(storedArguments)).digest('hex')!==operation.args_hash)return false;
  try{
    const storedAction=storedArguments?.type==='generate_character_cards'
      ? storedArguments
      : normalizeAssistantCharacterGenerationToolArguments(storedArguments);
    return canonicalJson(storedAction)===canonicalJson(action);
  }catch{return false;}
}

function assistantCharacterSourcePreviewHash(preview){
  return createHash('sha256').update(canonicalJson(preview)).digest('hex');
}

function isReadOnlyArchiveRequest(prompt) {
  const content=String(prompt||'').trim();
  const negatedMutation=/(?:不(?:要|需要|必|想|进行)?|无需|请勿|不得|禁止|只读|仅查询|仅检索)[^，。！？；;]{0,18}(?:修改|更改|调整|更新|新增|创建|删除|移除|写入|保存|应用|编辑|恢复|回溯|改为|改成|设为|添加)/gu;
  const activeContent=content.replace(negatedMutation,'');
  const asksForInformation=/(?:[?？]|查找|查询|搜索|检索|定位|读取|阅读|核对|核实|解释|概括|总结|回答|引用|多少|几票|几张|几条|什么|谁|哪个|哪些|如何|怎么|为什么|是否|原文|章节|状态|数值|人物|记录|事件|时间|地点|投票)/u.test(activeContent);
  const requestsMutation=/(?:修改|更改|调整|更新|新增|创建|删除|移除|写入|保存|应用|编辑|恢复|回溯|改为|改成|设为|添加|记下|记录到|补充到)/u.test(activeContent);
  return asksForInformation&&!requestsMutation;
}

export function parseArchiveAssistantReply(raw) {
  const rawText=String(raw??'').trim();
  const candidates=[rawText];
  const fenced=rawText.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if(fenced&&fenced[1]!==rawText)candidates.push(fenced[1].trim());
  const match=rawText.match(/\{[\s\S]*?"actions"\s*:\s*\[[\s\S]*?\][\s\S]*?\}/);
  if(match&&match[0]!==rawText&&!candidates.includes(match[0]))candidates.push(match[0]);
  for(const candidate of candidates){
    try{return {...parseArchiveActionPlan(candidate),actionParseError:false};}
    catch{}
  }
  if (!rawText.includes('"actions"') && !rawText.includes('"reply"') && !rawText.startsWith('{') && !rawText.endsWith('}')) {
    return { reply: rawText.slice(0, 20000), actions: [], actionParseError: false };
  }
  throw invalidStoryAssistantResponse();
}

function isSourceLookupRequest(prompt) {
  return /(?:原文|引用|出处|证据|检索|搜索|查找|定位|阅读|读取|读过|读到|核对|核实|第\s*\d+\s*章|章节目录|码点|字符范围|投票结果)/u.test(String(prompt||''));
}

function addToolEvidence(result,name,toolEvidence,story) {
  const add=(entry,quote='')=>{
    const citationId=`T${toolEvidence.length+1}`;
    toolEvidence.push({
      evidence_id:citationId,citation_id:citationId,document_title:story.state?.world?.title||story.title||'故事原文',
      chapter_index:entry.chapter_index,chapter_title:entry.chapter_title||`第 ${Number(entry.chapter_index)+1} 章`,
      start:entry.start,end:entry.end,offset_basis:entry.offset_basis||'unicode_codepoint',
      document_revision:entry.source_revision,source_tool:name,exact_quote:name==='locate_source_text',text:clip(quote||entry.quote||entry.text,1000)
    });
    return citationId;
  };
  if(Array.isArray(result?.hits))return {...result,hits:result.hits.map((hit)=>({...hit,citation_id:add(hit,hit.quote||hit.text||hit.context)}))};
  if(name==='read_source_chapter'&&typeof result?.text==='string')return {...result,citation_id:add(result,result.text)};
  return result;
}

export const ASSISTANT_STRUCTURAL_PROTOCOL = `优先完成最后一条用户消息；历史失败、取消或尚未确认的请求只作背景，不自动重试、不混成一份任务。生成候选角色卡不等于加入NPC或绑定玩家，角色姓名与独立玩家显示姓名相同不是拒绝生成候选的理由；确认候选不改变玩家身份，后续应用和绑定由用户另行选择。只有名册已有同ID或同名角色时才避免重复加入并使用刷新流程。不要为本来可预览的候选增加无关的前置确认。

【角色卡编辑协议】
用户要求修改现有角色固定资料时，使用 edit_character action，指定当前故事中的稳定 character_id；每个 action 只改一个 fixed 字段。角色资料保持简洁通用：background写身份来历与关键关系，不写具体场景、事件经过或未来剧情；description写稳定性格、动机与待人方式。推断理由仅写在独立元数据中，不写进角色卡字段。常规动态状态仍使用 temporary/variable。用户明确要求把角色移出当前存档时，使用 remove_character action，指定当前故事中的稳定 character_id；先预览角色姓名、身份和引用检查，再由用户确认。仍被日程、事件、地点居民或消息引用的角色不能移出，应展示引用路径并先修复；若角色绑定为玩家，移出时会同时解除绑定。该操作保留持久回执并支持撤销。不要用通用作者命令创建或删除角色卡，也不要把移出当前存档说成删除作品角色资料。

【直接导入一张完整角色卡】
用户要求直接新增一张完整角色卡并加入当前存档时，必须在最终 JSON actions 返回 draft_character_card：{type:"draft_character_card",summary,character:{完整 grouped 角色卡，含 fixed、temporary、variable},citations:[{id:"E1"}],field_evidence:[{field:"fixed.name",citation_ids:["E1"]}],inferred_fields:[{field:"fixed.appearance",rationale:"...",citation_ids:["E1"]}]}。这是助手最终回复里的 action，不是工具调用；本轮若需要查原文，先调用 search_source、locate_source_text 或 read_source_chapter，再在最终 action 引用返回的 E/T id。只传 citation id，不得猜章节位置、字符范围或原文引句；服务端会从本轮固定原文证据解析可信坐标，并在预览中展示精确引文。每个非初始字段都必须由 field_evidence 或 inferred_fields 覆盖，fixed.age 除外：它必须是非空的单一整数年龄；用户按姓名明确指定精确年龄时作为作者设定优先采用，且不得伪装成原文事实，否则使用姓名明确绑定的原文精确年龄，仍无法确定时结合线索选一个合理整数。年龄不得写范围、“大爷/中年/成年/约X岁”或推定说明；字段只写具体数字年龄，不需要年龄来源理由。其他原作事实与创作推定分开记录，推定需简述依据并引用相关证据。卡片必须完整且通过角色卡契约，不得使用占位词，不得把来源说明写进角色字段。temporary 行为、表情、心理、姿态、手持物、位置，以及 variable 衣装、发型、身份、居所只取最早有依据的出场状态；无法确定时谨慎推定中性初始态，不得拿原文窗口末尾状态当初始卡。服务端会强制设置不在场、等待互动、平静表情、平常心理、自然站立姿势、空经历集合及与玩家的初始关系值（0）；这些受控初始化字段不得放进 field_evidence/inferred_fields。角色的既往亲密经历（variable.intimacy）应基于输入参考进行确认或合理推测，不是无条件全为0；原作有描写放 field_evidence，合理推测放 inferred_fields，无法确认且无推测依据时再采用初始默认值。新卡不包含进入本故事后的剧情经历、记忆、成长、伤势或与玩家的关系进展；不得覆盖同名角色或作品卡。draft_character_card先展示可读角色预览，用户确认只加入候选，不写作品卡或故事名册；之后用户单独审核应用。确认不再次调用模型。import_character_card仅用于兼容历史直接导入建议，新回复不要使用。

生成完整角色卡时：${CHARACTER_DETAIL_GUIDE}
需要了解章节内容时，用 list_source_chapters 定位，再用 read_source_chapter 或 search_source 核实原文。不得把未来线索当作角色已知。

【保留异步角色卡生成】
只有用户明确选择原文范围进行批量生成，或明确要求刷新已有卡时，才提出 generate_character_cards action：{type:"generate_character_cards",summary,intent:"add"|"refresh",target_names:[...],target_character_id?,selected_chapter_indices?,candidate_limit?,input_budget?}。目标姓名必须取自原文或用户明确指定；refresh 必须从当前存档角色中选稳定 id，并只指定一个姓名；add 不能指定已有角色 id。界面会先显示固定原文版本、命中章节/范围、字符数和候选数量；只有用户再次确认后才会排队调用生成连接。不要将异步范围生成用于一张直接要求导入的卡。

不要用通用编辑命令伪造完整角色卡，也不要把未完成卡说成已创建。新角色加入名册默认启用，按所在地点参与互动。没有入队、校验、应用和读回之前，不得声称已完成。

【不可覆盖的作者命令协议】
用户要求新增、修改、启停或删除世界书、规则卡、地点目录、事件、纪事、记忆、日程及允许的作者消息时，用一个 authoring_commands action 提交命令：{type:"authoring_commands",summary,commands:[{id,op,entity_type,entity_id,patch?}]}。地点目录使用 entity_type:"location"，通过稳定地点 ID 创建、修改或删除单个目录条目；创建时 entity_id 是新 ID，patch.name 是地点名，修改只放确需改变的字段，删除不带 patch。地点 ID 不在当前上下文或用户提供资料中时先询问，不猜 ID/路径；层级或角色、日程、事件、空间链接等引用冲突必须先修复。若服务端 dry-run 返回类型不支持或未启用，明确告知当前服务未闭合地点命令，不得绕过服务端校验。一次只允许一个目标明确的普通新增/修改/启停，或一个受支持条目的删除；批量命令、事件新增/修改、玩家/世界高影响资料只预览。删除先 dry-run 核对实际条目和引用；用户确认后提交，系统保留撤销回执。命令的 entity_id 与字段不确定时先查询，不得猜测。patch 遵循对应资料契约，不重写整份存档。只有收到应用结果与持久回执后才能说已保存。`;

function archiveAssistantSystem(story,evidence) {
  const storyContext=JSON.stringify(compactStoryContext(story));
  const evidenceText=evidence.length?evidence.map((item,index)=>`[${item.citation_id||`E${index+1}`}] ${item.chapter_title}${Number.isFinite(item.start)&&Number.isFinite(item.end)?` · [${item.start}, ${item.end}) ${item.offset_basis==='unicode_codepoint'?'Unicode 码点':''}`:''}：${item.text}`).join('\n\n'):'';
  let basePrompt = promptMessage('archive_assistant',{
    storyContext,
    evidenceText:evidenceText?`\n\n与用户问题相关的原文检索片段：\n${evidenceText}`:''
  });
  if (typeof story?.state?.world?.assistant_settings?.system_prompt === 'string') {
    const rawCustom = story.state.world.assistant_settings.system_prompt;
    basePrompt = { role: 'system', content: rawCustom ? renderPrompt(rawCustom, { storyContext, evidenceText: evidenceText ? `\n\n与用户问题相关的原文检索片段：\n${evidenceText}` : '' }) : '' };
  }
  const content = [basePrompt.content, ASSISTANT_STRUCTURAL_PROTOCOL].filter(Boolean).join('\n\n');
  return {...basePrompt, structural_protocol:ASSISTANT_STRUCTURAL_PROTOCOL, content};
}

function archiveAssistantLocalPrompt(story) {
  const content=String(story.state.world.assistant_prompt||'').trim();
  return content?{role:'system',content:`【当前故事助手补充提示词】\n${content}`} : null;
}

function stripUnverifiedInlineRanges(reply) {
  return String(reply||'').replace(/[（(]\s*[^（）()]{0,40}(?:码点|字符范围|字符位置|字符偏移)\s*[:：约]??\s*\d+\s*[–—-]\s*\d+[^（）()]{0,40}[）)]/gu,'').trim();
}

function exactQuoteStart(points,needle,near=0) {
  if(!needle.length||needle.length>points.length)return -1;
  let best=-1,bestDistance=Infinity;
  for(let start=0;start<=points.length-needle.length;start+=1){
    let match=true;
    for(let offset=0;offset<needle.length;offset+=1)if(points[start+offset]!==needle[offset]){match=false;break;}
    if(!match)continue;
    const distance=Math.abs(start-near);
    if(distance<bestDistance){best=start;bestDistance=distance;}
    start+=needle.length-1;
  }
  return best;
}

function termsOf(text) {
  const normalized = String(text || '').toLowerCase();
  const terms = new Set(normalized.match(/[a-z0-9_]+/g) || []);
  for (const [run] of normalized.matchAll(/[\u3400-\u9fff]+/gu)) {
    if (run.length===1) terms.add(run);
    else for (let i=1;i<run.length;i++) terms.add(run.slice(i-1,i+1));
  }
  return [...terms];
}

function assistantThread(story, value) {
  const id = String(value || story.state.world?.assistant_settings?.active_thread_id || 'main');
  const known = story.state.world?.assistant_threads || [];
  if (id !== 'main' && !known.some((thread) => String(thread.id || thread.thread_id || thread) === id)) {
    throw new HttpError(404, 'unknown_assistant_thread', '指定的对话线程不存在。');
  }
  return id;
}

function validAssistantResponseScopes(values, assistantTurnId) {
  const turnId=String(assistantTurnId||'');
  if(!turnId)return [];
  const prefix=`${turnId}:retry:`;
  const scopes=[turnId];
  for(const value of Array.isArray(values)?values:[]){
    if(typeof value!=='string')continue;
    if(value===turnId||value.startsWith(prefix)&&/^[a-zA-Z0-9_-]{8,160}$/.test(value.slice(prefix.length)))scopes.push(value);
  }
  return [...new Set(scopes)];
}

export class QueryService {
  #termLengths=new Map();
  constructor({ db, jobs, provider, connections, library, cards = null, stories, prompts = null, assistantOperations = null, archiveCommands = null, generations = null }) {
    Object.assign(this,{db,jobs,provider,connections,library,cards,stories,prompts,archiveCommands,generations});
    this.assistantOperations = assistantOperations||new AssistantOperationStore(db);
  }

  async createConversation(ownerId, workspaceId, title = '新对话') {
    await this.library.getWorkspace(ownerId,workspaceId);
    const id = randomUUID();
    const stamp = now();
    await this.db.run('INSERT INTO conversations(id,owner_id,workspace_id,title,created_at,updated_at) VALUES(?,?,?,?,?,?)', [id,ownerId,workspaceId,String(title).trim().slice(0,240)||'新对话',stamp,stamp]);
    return { id,owner_id:ownerId,workspace_id:workspaceId,title,archived:false,created_at:stamp,updated_at:stamp };
  }

  async listConversations(ownerId, workspaceId) {
    return this.db.all("SELECT id,workspace_id,title,archived,source_conversation_id,created_at,updated_at FROM conversations WHERE owner_id=? AND workspace_id=? AND title NOT GLOB '__story_assistant__:*' ORDER BY updated_at DESC", [ownerId,workspaceId]);
  }

  async getConversation(ownerId, id) {
    const row = await this.db.get('SELECT * FROM conversations WHERE id=? AND owner_id=?', [id,ownerId]);
    if (!row) throw new HttpError(404,'conversation_not_found','对话不存在。');
    return row;
  }

  async messages(ownerId,id,limit=1000) {
    await this.getConversation(ownerId,id);
    return this.db.all('SELECT id,role,content,metadata_json,created_at FROM chat_messages WHERE conversation_id=? AND owner_id=? ORDER BY created_at,id LIMIT ?', [id,ownerId,Math.max(1,Math.min(2000,Number(limit)||1000))]);
  }

  async storyAssistantMessages(ownerId,storyId,limit=1000,threadId=null) {
    await this.#importLegacyStoryAssistant(ownerId,storyId);
    const story=await this.stories.get(ownerId,storyId);
    const allMessages=(story.state.world.messages||[]).filter((message)=>message.type==='assistant_prompt'||message.type==='assistant_response');
    const threads=Array.isArray(story.state.world?.assistant_threads)?story.state.world.assistant_threads:[{id:'main',name:'默认对话',created_at:story.created_at}];
    const activeThreadId=assistantThread(story,threadId);
    const filteredMessages=allMessages.filter((m)=>{
      const msgThread=m.thread_id||m.metadata?.thread_id||'main';
      return msgThread===activeThreadId;
    });
    const rows=await this.db.all("SELECT * FROM jobs WHERE owner_id=? AND idempotency_scope=? ORDER BY created_at,rowid",[ownerId,`story-assistant:${storyId}:${activeThreadId}`]);
    const latest=new Map(),counts=new Map();
    const visibleIds=new Set(filteredMessages.filter((message)=>message.type==='assistant_prompt').map((message)=>message.request_id||message.id));
    for(const row of rows){
      const request=JSON.parse(row.request_json);
      if(!visibleIds.has(request.request_id))continue;
      counts.set(request.request_id,(counts.get(request.request_id)||0)+1);
      latest.set(request.request_id,{id:row.id,status:row.status,request:{content:request.content,request_id:request.request_id,thread_id:request.thread_id||'main'},error:row.error_json?JSON.parse(row.error_json):null,result:row.result_json?JSON.parse(row.result_json):null});
    }
    return {
      story,
      story_revision:story.revision,
      story_revision_id:story.current_revision_id,
      attempts:[...latest.values()].map((attempt)=>({...attempt,attempt_count:counts.get(attempt.request.request_id)})),
      messages:filteredMessages.slice(-Math.max(1,Math.min(2000,Number(limit)||1000))),
      threads,
      active_thread_id:activeThreadId,
      settings:story.state.world?.assistant_settings||{}
    };
  }

  async #assistantResponseScopes(ownerId,storyId,assistantTurnId,threadId,metadataScopes=null) {
    const scopes=[String(assistantTurnId||'')].filter(Boolean);
    const rows=await this.db.all('SELECT request_json FROM jobs WHERE owner_id=? AND idempotency_scope=? AND json_extract(request_json,\'$.request_id\')=? ORDER BY created_at,rowid',[ownerId,`story-assistant:${storyId}:${threadId}`,assistantTurnId]);
    for(const row of rows){
      let request;try{request=JSON.parse(row.request_json||'{}');}catch{continue;}
      if(request.story_id!==storyId||request.message_id!==assistantTurnId||request.request_id!==assistantTurnId||String(request.thread_id||'main')!==threadId)continue;
      scopes.push(...validAssistantResponseScopes(request.response_scopes,assistantTurnId));
    }
    const knownScopes=[...new Set(scopes)];
    if(!Array.isArray(metadataScopes))return knownScopes;
    const declaredScopes=new Set(validAssistantResponseScopes(metadataScopes,assistantTurnId));
    return knownScopes.filter((scope)=>declaredScopes.has(scope));
  }

  async storyAssistantOperations(ownerId,storyId,messageId) {
    const session=await this.db.get('SELECT current_revision_id FROM sessions WHERE id=? AND owner_id=?',[storyId,ownerId]);
    if(!session)throw new HttpError(404,'story_not_found','故事不存在。');
    const revision=await this.db.get('SELECT state_json FROM session_revisions WHERE id=? AND session_id=?',[session.current_revision_id,storyId]);
    if(!revision)throw new HttpError(404,'story_revision_not_found','故事当前修订不存在。');
    const state=JSON.parse(revision.state_json);
    const message=(state.world?.messages||[]).find((item)=>item.id===messageId&&item.type==='assistant_response');
    const prompt=(state.world?.messages||[]).find((item)=>item.id===messageId&&item.type==='assistant_prompt');
    if(!message&&!prompt)throw new HttpError(404,'assistant_message_not_found','助手消息不存在。');
    const assistantTurnId=String(message?.metadata?.assistant_turn_id||prompt?.request_id||prompt?.id||'');
    if(!assistantTurnId)return {story_id:storyId,message_id:messageId,assistant_turn_id:'',operations:[]};
    const threadId=String(message?.thread_id||message?.metadata?.thread_id||prompt?.thread_id||prompt?.metadata?.thread_id||'main');
    const responseScopes=await this.#assistantResponseScopes(ownerId,storyId,assistantTurnId,threadId,message?.metadata?.response_scopes);
    const boundMessageIds=[assistantTurnId,...(message?[message.id]:[])];
    const rows=await this.db.all(`SELECT o.* FROM assistant_operations o
      WHERE o.owner_id=? AND o.session_id=? AND o.message_id IN (?,?)
        AND o.assistant_turn_id IN (SELECT value FROM json_each(?))
        AND EXISTS (SELECT 1 FROM assistant_responses r WHERE r.response_id=o.response_id AND r.owner_id=o.owner_id AND r.session_id=o.session_id
          AND r.assistant_turn_id IN (SELECT value FROM json_each(?)))
      ORDER BY o.created_at,o.assistant_turn_id,o.response_id,o.action_ordinal`,[ownerId,storyId,boundMessageIds[0],boundMessageIds[1]||boundMessageIds[0],JSON.stringify(responseScopes),JSON.stringify(responseScopes)]);
    const operations=[];
    for(const row of rows){
      const childJob=row.tool_name==='generate_character_cards'&&row.job_id
        ? await this.db.get("SELECT id,status,result_json,error_json FROM jobs WHERE id=? AND owner_id=? AND kind='generation'",[row.job_id,ownerId])
        : null;
      const result=childJob?.result_json?JSON.parse(childJob.result_json):null;
      operations.push({
        operation_id:row.operation_id,response_id:row.response_id,action_ordinal:row.action_ordinal,tool_name:row.tool_name,
        status:row.status,args:row.args_json?JSON.parse(row.args_json):null,receipt:row.receipt_json?JSON.parse(row.receipt_json):null,error:childJob?.error_json?JSON.parse(childJob.error_json):row.error_json?JSON.parse(row.error_json):null,
        ...(childJob?{job:{id:childJob.id,status:childJob.status,result,error:childJob.error_json?JSON.parse(childJob.error_json):null}}:{}),
        created_at:row.created_at,updated_at:row.updated_at
      });
    }
    return {story_id:storyId,message_id:messageId,assistant_turn_id:assistantTurnId,operations};
  }

  async #assistantRefreshCandidateContext(ownerId,storyId,message,action,actionIndex,candidateId,{allowApplied=false}={}){
    const metadata=message.metadata&&typeof message.metadata==='object'?message.metadata:{};
    const responseId=String(metadata.response_id||'');
    const assistantTurnId=String(metadata.assistant_turn_id||'');
    if(!responseId||!assistantTurnId)throw new HttpError(409,'assistant_response_identity_missing','助手回复缺少稳定操作标识；请重新生成建议。');
    const operation=await this.#assistantActionOperation(ownerId,storyId,metadata,actionIndex,message.id);
    if(!assistantGenerationOperationMatches(operation,action)||!operation.job_id)throw new HttpError(409,'character_refresh_operation_missing','没有找到与刷新建议对应的生成任务。');
    const job=await this.jobs.get(ownerId,operation.job_id);
    if(job.status!=='ready'||!job.result?.candidate_ids?.includes(String(candidateId)))throw new HttpError(409,'character_refresh_candidate_not_ready','刷新候选尚未完成或不属于此助手操作。');
    const candidate=await this.generations.getCandidate(ownerId,String(candidateId));
    const intent=candidate.data.assistant_application_intent;
    const alreadyApplied=allowApplied&&candidate.status==='applied'&&candidate.data.application?.story_id===storyId;
    if(candidate.data.job_id!==job.id||(candidate.status!=='ready'&&!alreadyApplied)||candidate.data.story_application_context?.story_id!==storyId
      ||intent?.intent!=='refresh'||String(intent.target_character_id)!==String(action.target_character_id))throw new HttpError(409,'character_refresh_candidate_invalid','刷新候选与当前助手操作不匹配。');
    return {operation,job,candidate};
  }

  async #assistantActionOperation(ownerId,storyId,metadata,actionIndex,messageId=''){
    const assistantTurnId=String(metadata?.assistant_turn_id||'');
    const responseId=String(metadata?.response_id||'');
    if(!assistantTurnId||!responseId)throw new HttpError(409,'assistant_response_identity_missing','助手回复缺少稳定操作标识；请重新生成建议。');
    if(metadata.story_id!==storyId)throw new HttpError(409,'assistant_operation_scope_mismatch','助手操作不属于当前故事。');
    const threadId=String(metadata.thread_id||'main');
    const responseScopes=await this.#assistantResponseScopes(ownerId,storyId,assistantTurnId,threadId,metadata.response_scopes);
    const boundMessageIds=[assistantTurnId,...(messageId?[messageId]:[])];
    const ref=(metadata.action_operation_refs||[]).find((item)=>Number(item?.action_index)===Number(actionIndex));
    if(ref){
      if(ref.tool_name!=='generate_character_cards'||typeof ref.operation_id!=='string'||typeof ref.response_id!=='string'||!Number.isSafeInteger(ref.action_ordinal))throw new HttpError(409,'assistant_operation_reference_invalid','助手生成建议缺少有效操作关联；请重新生成建议。');
      const operation=await this.db.get(`SELECT o.* FROM assistant_operations o
        WHERE o.operation_id=? AND o.owner_id=? AND o.session_id=? AND o.message_id IN (?,?) AND o.response_id=? AND o.action_ordinal=?
          AND o.assistant_turn_id IN (SELECT value FROM json_each(?)) AND o.tool_name='generate_character_cards'
          AND EXISTS (SELECT 1 FROM assistant_responses r WHERE r.response_id=o.response_id AND r.owner_id=o.owner_id AND r.session_id=o.session_id AND r.assistant_turn_id=o.assistant_turn_id)
          AND EXISTS (SELECT 1 FROM assistant_responses r WHERE r.response_id=? AND r.owner_id=? AND r.session_id=? AND r.assistant_turn_id IN (SELECT value FROM json_each(?)))`,
        [ref.operation_id,ownerId,storyId,boundMessageIds[0],boundMessageIds[1]||boundMessageIds[0],ref.response_id,ref.action_ordinal,JSON.stringify(responseScopes),ref.response_id,ownerId,storyId,JSON.stringify(responseScopes)]);
      if(!operation||operation.tool_name!=='generate_character_cards')throw new HttpError(409,'assistant_operation_reference_invalid','助手生成建议的操作记录无法核对；请重新生成建议。');
      return operation;
    }
    return this.db.get(`SELECT o.* FROM assistant_operations o
      WHERE o.owner_id=? AND o.session_id=? AND o.message_id IN (?,?) AND o.assistant_turn_id IN (SELECT value FROM json_each(?))
        AND o.response_id=? AND o.action_ordinal=?
        AND EXISTS (SELECT 1 FROM assistant_responses r WHERE r.response_id=o.response_id AND r.owner_id=o.owner_id AND r.session_id=o.session_id
          AND r.assistant_turn_id IN (SELECT value FROM json_each(?)))`,
      [ownerId,storyId,boundMessageIds[0],boundMessageIds[1]||boundMessageIds[0],JSON.stringify(responseScopes),responseId,actionIndex,JSON.stringify(responseScopes)]);
  }

  async #saveAssistantCharacterSourcePreview(ownerId,story,message,metadata,action,actionIndex,preview){
    const responseId=String(metadata.response_id||'');
    const assistantTurnId=String(metadata.assistant_turn_id||'');
    if(!responseId||!assistantTurnId)throw new HttpError(409,'assistant_response_identity_missing','助手回复缺少稳定操作标识；请重新生成建议。');
    const actionId=`assistant:${story.id}:${message.id}:${actionIndex}`;
    let operation=await this.#assistantActionOperation(ownerId,story.id,metadata,actionIndex,message.id);
    if(!operation){
      const responseScopes=await this.#assistantResponseScopes(ownerId,story.id,assistantTurnId,String(metadata.thread_id||'main'),metadata.response_scopes);
      const response=await this.db.get('SELECT response_id FROM assistant_responses WHERE response_id=? AND owner_id=? AND session_id=? AND assistant_turn_id IN (SELECT value FROM json_each(?))',[responseId,ownerId,story.id,JSON.stringify(responseScopes)]);
      if(!response)throw new HttpError(409,'assistant_response_missing','助手回复没有与本轮操作范围匹配的持久响应记录；不能安全确认来源预览。');
      const argsJson=canonicalJson(action);
      const operationId=`aop_${createHash('sha256').update(canonicalJson([ownerId,story.id,assistantTurnId,responseId,actionIndex])).digest('hex').slice(0,40)}`;
      const stamp=now();
      await this.db.run(`INSERT OR IGNORE INTO assistant_operations(operation_id,owner_id,session_id,message_id,assistant_turn_id,response_id,action_ordinal,wire_call_id,tool_name,args_json,args_hash,status,context_revision_id,base_epoch,job_id,receipt_json,error_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'generate_character_cards',?,?,'completed',?,?,NULL,?,NULL,?,?)`,[
        operationId,ownerId,story.id,message.id,assistantTurnId,responseId,actionIndex,actionId,argsJson,
        createHash('sha256').update(argsJson).digest('hex'),story.current_revision_id||null,Number(story.state.generation_epoch||0),canonicalJson({stage:'generation_proposal',proposed_action:action}),stamp,stamp
      ]);
      operation=await this.#assistantActionOperation(ownerId,story.id,metadata,actionIndex,message.id);
    }
    const linkedJob=operation?.job_id?await this.jobs.get(ownerId,operation.job_id).catch((error)=>error.status===404?null:Promise.reject(error)):null;
    if(!assistantGenerationOperationMatches(operation,action)||operation.status!=='completed'||linkedJob?.kind==='generation'||operation.job_id&&!linkedJob){
      throw new HttpError(409,'assistant_generation_preview_conflict','角色生成操作状态已变化；请刷新助手回执后重试。');
    }
    let priorReceipt={};
    try{priorReceipt=JSON.parse(operation.receipt_json||'{}');}catch{}
    const previewHash=assistantCharacterSourcePreviewHash(preview);
    const priorCreatedAt=Date.parse(priorReceipt.created_at||'');
    if(priorReceipt.stage==='source_preview'&&priorReceipt.preview_hash===previewHash
      &&Number(priorReceipt.base_revision)===Number(preview.story_revision)
      &&typeof priorReceipt.preview_id==='string'&&priorReceipt.preview_id
      &&Number.isFinite(priorCreatedAt)&&Date.now()-priorCreatedAt<=15*60*1000){
      return {preview_id:priorReceipt.preview_id,base_revision:Number(priorReceipt.base_revision)};
    }
    if(!['generation_proposal','source_preview'].includes(priorReceipt.stage)){
      throw new HttpError(409,'assistant_generation_preview_conflict','角色生成提案状态不允许来源预览；请重新提问。');
    }
    const receipt={stage:'source_preview',preview_id:randomUUID(),base_revision:Number(preview.story_revision),preview_hash:previewHash,document_revision:preview.document_revision,proposed_action:action,created_at:now()};
    const saved=await this.db.run("UPDATE assistant_operations SET receipt_json=?,updated_at=? WHERE operation_id=? AND owner_id=? AND status='completed' AND job_id IS ? AND receipt_json IS ?",[canonicalJson(receipt),now(),operation.operation_id,ownerId,operation.job_id,operation.receipt_json]);
    if(!saved?.changes){
      const current=await this.#assistantActionOperation(ownerId,story.id,metadata,actionIndex,message.id);
      let currentReceipt={};try{currentReceipt=JSON.parse(current?.receipt_json||'{}');}catch{}
      if(currentReceipt.stage==='source_preview'&&currentReceipt.preview_hash===previewHash&&typeof currentReceipt.preview_id==='string')return {preview_id:currentReceipt.preview_id,base_revision:Number(currentReceipt.base_revision)};
      throw new HttpError(409,'assistant_generation_preview_race','角色生成操作在预览时发生变化；请重新打开来源预览。');
    }
    return {preview_id:receipt.preview_id,base_revision:receipt.base_revision};
  }

  async #previewAssistantRefreshCandidate(ownerId,storyId,story,message,action,actionIndex,candidateId){
    if(action.intent!=='refresh')throw new HttpError(422,'character_candidate_preview_invalid','只有刷新现有角色卡需要候选差异预览。');
    const {operation,job,candidate}=await this.#assistantRefreshCandidateContext(ownerId,storyId,message,action,actionIndex,candidateId);
    if(operation.status!=='completed')throw new HttpError(409,'character_refresh_operation_state_invalid','刷新任务当前状态不允许预览应用。');
    const preview=await this.generations.previewAssistantCharacterCandidate(ownerId,storyId,action,candidate.id);
    let priorReceipt={};
    try{priorReceipt=JSON.parse(operation.receipt_json||'{}');}catch{}
    const priorCreatedAt=Date.parse(priorReceipt.created_at||'');
    if(priorReceipt.stage==='refresh_preview'&&priorReceipt.candidate_id===candidate.id&&priorReceipt.job_id===job.id
      &&Number(priorReceipt.base_revision)===preview.base_revision&&priorReceipt.preview_hash===preview.preview_hash
      &&typeof priorReceipt.preview_id==='string'&&priorReceipt.preview_id&&Number.isFinite(priorCreatedAt)&&Date.now()-priorCreatedAt<=15*60*1000){
      return {...preview,preview_id:priorReceipt.preview_id};
    }
    const previewId=randomUUID();
    const receipt={stage:'refresh_preview',preview_id:previewId,candidate_id:candidate.id,job_id:job.id,base_revision:preview.base_revision,preview_hash:preview.preview_hash,created_at:now()};
    const saved=await this.db.run("UPDATE assistant_operations SET receipt_json=?,updated_at=? WHERE operation_id=? AND owner_id=? AND status='completed' AND job_id=?",[canonicalJson(receipt),now(),operation.operation_id,ownerId,job.id]);
    if(!saved?.changes)throw new HttpError(409,'character_refresh_preview_race','刷新操作状态已变化；请重新打开差异预览。');
    return {...preview,preview_id:previewId};
  }

  async #applyAssistantRefreshCandidate(ownerId,storyId,story,message,metadata,action,actionIndex,actionId,expectedRevision,payload={}){
    if(!this.generations)throw new HttpError(503,'character_generation_unavailable','角色卡生成服务暂不可用。');
    const candidateId=String(payload.candidate_id||'');
    if(!candidateId)throw new HttpError(400,'character_refresh_candidate_required','请先预览刷新候选差异。');
    const {operation,job,candidate}=await this.#assistantRefreshCandidateContext(ownerId,storyId,message,action,actionIndex,candidateId,{allowApplied:true});
    if(candidate.status==='applied'){
      if(candidate.data.application?.story_id!==storyId||operation.status!=='applied')throw new HttpError(409,'character_refresh_already_applied','候选已应用；请刷新故事与操作回执。');
      return {story:await this.stories.get(ownerId,storyId),applied:true,already_applied:true,action_index:actionIndex,candidate_id:candidateId,receipt:operation.receipt_json?JSON.parse(operation.receipt_json):null};
    }
    if(operation.status!=='completed')throw new HttpError(409,'character_refresh_operation_state_invalid','刷新任务当前状态不允许应用。');
    if(metadata.actions_stale||metadata.legacy_imported||!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请重新预览刷新差异。',{expected_revision:expectedRevision,current_revision:story.revision});
    const previewId=String(payload.preview_id||'');
    const baseRevision=Number(payload.base_revision);
    if(!previewId||!Number.isSafeInteger(baseRevision)||baseRevision!==story.revision)throw new HttpError(409,'character_refresh_preview_stale','刷新差异预览已过期；请重新预览。',{current_revision:story.revision});
    let previewReceipt;
    try{previewReceipt=JSON.parse(operation.receipt_json||'{}');}catch{previewReceipt={};}
    const previewCreatedAt=Date.parse(previewReceipt.created_at||'');
    if(previewReceipt.stage!=='refresh_preview'||previewReceipt.preview_id!==previewId||previewReceipt.candidate_id!==candidateId
      ||previewReceipt.job_id!==job.id||Number(previewReceipt.base_revision)!==baseRevision||!Number.isFinite(previewCreatedAt)
      ||Date.now()-previewCreatedAt>15*60*1000)throw new HttpError(409,'character_refresh_preview_required','请先查看当前候选的新旧字段差异，再确认刷新。');
    const currentPreview=await this.generations.previewAssistantCharacterCandidate(ownerId,storyId,action,candidateId);
    if(currentPreview.base_revision!==baseRevision||currentPreview.preview_hash!==previewReceipt.preview_hash)throw new HttpError(409,'character_refresh_preview_stale','角色或字段锁在预览后发生变化；请重新预览差异。',{current_revision:story.revision});
    const receipt={status:'applied',stage:'refresh_application',candidate_id:candidateId,job_id:job.id,story_id:storyId,action_id:actionId,preview_id:previewId,base_revision:baseRevision,applied_at:now()};
    const statement={
      sql:"UPDATE assistant_operations SET status='applied',receipt_json=?,error_json=NULL,updated_at=? WHERE operation_id=? AND owner_id=? AND status='completed' AND receipt_json=?",
      params:[canonicalJson(receipt),now(),operation.operation_id,ownerId,operation.receipt_json],expectChanges:1
    };
    try{
      const applied=await this.generations.applyCandidateToStory(ownerId,candidateId,{
        story_id:storyId,story_base_revision:baseRevision,allow_story_rebase:true,target_character_id:action.target_character_id,replace_existing:true
      },{additionalStatements:[statement]});
      return {story:applied.story,applied:true,already_applied:false,action_index:actionIndex,candidate_id:candidateId,receipt};
    }catch(error){
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'character_refresh_preview_stale','刷新预览或助手回执已被其他操作更新；请重新预览。');
      throw error;
    }
  }

  async previewStoryAssistantAction(ownerId,storyId,messageId,index,payload={}){
    const story=await this.stories.get(ownerId,storyId);
    const message=(story.state.world.messages||[]).find((item)=>item.id===messageId&&item.type==='assistant_response'&&item.role==='assistant');
    if(!message)throw new HttpError(404,'assistant_message_not_found','故事助手消息不存在。');
    const metadata=message.metadata&&typeof message.metadata==='object'?message.metadata:{};
    const actionIndex=Number(index);
    if(metadata.story_id!==storyId||!Array.isArray(metadata.actions)||!Number.isSafeInteger(actionIndex)||actionIndex<0||actionIndex>=metadata.actions.length)throw new HttpError(404,'archive_action_not_found','助手建议不存在。');
    const action=metadata.actions[actionIndex];
    if(action.type==='prepare_chapter_overview')throw new HttpError(410,'chapter_preparation_retired','旧章节任务已停用。');
    if(['import_character_card','draft_character_card'].includes(action.type))return this.#previewAssistantInlineCharacterCard(ownerId,story,message,metadata,action,actionIndex);
    if(action.type==='generate_character_cards'){
      if(!this.generations)throw new HttpError(503,'character_generation_unavailable','角色卡生成服务暂不可用。');
      const prefixes=[`assistant:${storyId}:${messageId}:`,...(metadata.legacy_conversation_id&&metadata.legacy_message_id?[`assistant:${metadata.legacy_conversation_id}:${metadata.legacy_message_id}:`]:[])];
      const appliedIndices=new Set((story.state.world.messages||[]).map((item)=>String(item.assistant_action_id||'')).flatMap((receipt)=>{
        const prefix=prefixes.find((candidate)=>receipt.startsWith(candidate));const prior=prefix?Number(receipt.slice(prefix.length)):NaN;
        return Number.isSafeInteger(prior)&&prior>=0?[prior]:[];
      }));
      const expectedRevision=Number.isSafeInteger(metadata.apply_revision)?metadata.apply_revision+appliedIndices.size:NaN;
      if(metadata.actions_stale||metadata.legacy_imported||!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请刷新故事后重新生成建议。',{expected_revision:expectedRevision,current_revision:story.revision});
      if(payload?.candidate_id)return this.#previewAssistantRefreshCandidate(ownerId,storyId,story,message,action,actionIndex,payload.candidate_id);
      const preview=await this.generations.previewAssistantCharacterGeneration(ownerId,storyId,action,story,{includeSourceText:true});
      const gate=await this.#saveAssistantCharacterSourcePreview(ownerId,story,message,metadata,action,actionIndex,preview);
      return {...preview,...gate};
    }
    if(action.type==='authoring_commands')throw new HttpError(422,'archive_action_invalid','作者命令请使用作者命令 dry-run 预览。');
    const spec=assistantEditReceiptSpec(action,story);
    if(!spec)throw new HttpError(409,'assistant_action_preview_only','此建议目标不够明确或影响范围较大，只能查看建议内容；请拆成一个明确的普通字段修改。');
    const prefixes=[`assistant:${storyId}:${messageId}:`,...(metadata.legacy_conversation_id&&metadata.legacy_message_id?[`assistant:${metadata.legacy_conversation_id}:${metadata.legacy_message_id}:`]:[])];
    const appliedIndices=new Set((story.state.world.messages||[]).map((item)=>String(item.assistant_action_id||'')).flatMap((receipt)=>{
      const prefix=prefixes.find((candidate)=>receipt.startsWith(candidate));const prior=prefix?Number(receipt.slice(prefix.length)):NaN;
      return Number.isSafeInteger(prior)&&prior>=0?[prior]:[];
    }));
    const expectedRevision=Number.isSafeInteger(metadata.apply_revision)?metadata.apply_revision+appliedIndices.size:NaN;
    if(metadata.actions_stale||metadata.legacy_imported||!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请刷新故事后重新生成建议。',{expected_revision:expectedRevision,current_revision:story.revision});
    return {
      story_id:storyId,message_id:messageId,action_index:actionIndex,base_revision:story.revision,
      changes:spec.changes,undoable:true,
      ...(Array.isArray(spec.blockingReferences)?{can_apply:spec.blockingReferences.length===0,blocking_references:spec.blockingReferences}:{}),
    };
  }

  async previewArchiveAction(ownerId,conversationId,messageId,index,storyId){
    const conversation=await this.db.get('SELECT * FROM conversations WHERE id=? AND owner_id=?',[conversationId,ownerId]);
    if(!conversation)throw new HttpError(404,'conversation_not_found','对话不存在。');
    const row=await this.db.get('SELECT * FROM chat_messages WHERE id=? AND owner_id=? AND conversation_id=? AND role=\'assistant\'',[messageId,ownerId,conversationId]);
    if(!row)throw new HttpError(404,'assistant_message_not_found','助手消息不存在。');
    let metadata;try{metadata=JSON.parse(row.metadata_json||'{}');}catch{metadata={};}
    if(metadata.mode!=='archive_assistant'||metadata.story_id!==storyId||!Array.isArray(metadata.actions))throw new HttpError(422,'archive_action_invalid','此消息没有属于当前故事的修改建议。');
    const actionIndex=Number(index);
    if(!Number.isSafeInteger(actionIndex)||actionIndex<0||actionIndex>=metadata.actions.length)throw new HttpError(404,'archive_action_not_found','修改建议不存在。');
    if(metadata.actions[actionIndex]?.type==='authoring_commands')throw new HttpError(422,'archive_action_invalid','作者命令请使用作者命令 dry-run 预览。');
    const story=await this.stories.get(ownerId,storyId);
    if(story.workspace_id!==conversation.workspace_id)throw new HttpError(403,'story_assistant_scope_mismatch','故事不属于当前工作区。');
    const expectedRevision=Number.isSafeInteger(metadata.apply_revision)?metadata.apply_revision:metadata.story_revision;
    if(metadata.actions_stale||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请刷新故事后重新生成建议。',{expected_revision:expectedRevision,current_revision:story.revision});
    const spec=assistantEditReceiptSpec(metadata.actions[actionIndex],story);
    if(!spec)throw new HttpError(409,'assistant_action_preview_only','此建议目标不够明确或影响范围较大，只能查看建议内容；请拆成一个明确的普通字段修改。');
    return {
      story_id:storyId,message_id:messageId,action_index:actionIndex,base_revision:story.revision,
      changes:spec.changes,undoable:true,
      ...(Array.isArray(spec.blockingReferences)?{can_apply:spec.blockingReferences.length===0,blocking_references:spec.blockingReferences}:{}),
    };
  }

  async #proposeStoryAssistantCharacterGeneration(ownerId,story,args){
    if(!this.generations)throw new HttpError(503,'character_generation_unavailable','角色卡生成服务暂不可用。');
    let action;
    try{action=normalizeAssistantCharacterGenerationToolArguments(args);}
    catch(error){throw invalidStoryAssistantResponse(error.message||'角色生成工具参数不符合角色卡生成契约。');}
    const preview=await this.generations.previewAssistantCharacterGeneration(ownerId,story.id,action,story);
    return {stage:'generation_proposal',proposed_action:action,preview,confirmation_required:true};
  }

  async #queueAssistantCharacterGeneration(ownerId,story,metadata,message,action,actionIndex,actionId,expectedRevision,payload={}){
    if(!this.generations)throw new HttpError(503,'character_generation_unavailable','角色卡生成服务暂不可用。');
    const responseId=String(metadata.response_id||'');
    const assistantTurnId=String(metadata.assistant_turn_id||'');
    if(!responseId||!assistantTurnId)throw new HttpError(409,'assistant_response_identity_missing','助手回复缺少稳定操作标识；请重新生成建议。');
    const argsJson=canonicalJson(action);
    const operationReference=(metadata.action_operation_refs||[]).find((item)=>Number(item?.action_index)===actionIndex);
    const operationResponseId=String(operationReference?.response_id||responseId);
    const existing=await this.#assistantActionOperation(ownerId,story.id,metadata,actionIndex,message.id);
    let existingReceipt=null;
    let existingJob=null;
    if(existing){
      if(existing.tool_name!=='generate_character_cards')throw new HttpError(409,'assistant_operation_conflict','助手操作编号已关联不同的角色生成请求。');
      try{existingReceipt=JSON.parse(existing.receipt_json||'null');}catch{}
      existingJob=existing.job_id?await this.jobs.get(ownerId,existing.job_id).catch((error)=>error.status===404?null:Promise.reject(error)):null;
      if(existingJob?.kind==='generation'&&existingJob.request?.request_id===actionId){
        let storedAction=null;
        try{
          const storedArguments=JSON.parse(existing.args_json||'null');
          storedAction=storedArguments?.type==='generate_character_cards'?storedArguments:normalizeAssistantCharacterGenerationToolArguments(storedArguments);
        }catch{storedAction=existingReceipt?.proposed_action||null;}
        const sameAction=canonicalJson(storedAction?.type==='generate_character_cards'?storedAction:existingReceipt?.proposed_action||null)===argsJson;
        if(!sameAction)throw new HttpError(409,'assistant_operation_conflict','助手操作编号已关联不同的角色生成请求。');
        return {story,job_id:existingJob.id,status:existingJob.status,request_id:actionId,operation_id:existing.operation_id,already_queued:true,job_result:existingJob.result||null,error:existingJob.error||null};
      }
      let storedArguments=null;
      try{storedArguments=JSON.parse(existing.args_json||'null');}catch{}
      const storedArgsHash=createHash('sha256').update(canonicalJson(storedArguments)).digest('hex');
      if(existing.args_hash!==storedArgsHash||existing.status!=='completed'||existingReceipt?.stage!=='source_preview'||canonicalJson(existingReceipt.proposed_action)!==argsJson){
        throw new HttpError(409,'character_generation_preview_required','请先查看本次角色生成实际选中的原文段落，再确认生成。');
      }
    }
    if(metadata.actions_stale||metadata.legacy_imported||!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请刷新故事后重新生成建议。',{expected_revision:expectedRevision,current_revision:story.revision});
    const previewId=String(payload.preview_id||'');
    const baseRevision=Number(payload.base_revision);
    const previewCreatedAt=Date.parse(existingReceipt?.created_at||'');
    if(!previewId||previewId!==existingReceipt?.preview_id||!Number.isSafeInteger(baseRevision)||baseRevision!==story.revision
      ||Number(existingReceipt?.base_revision)!==baseRevision||!Number.isFinite(previewCreatedAt)||Date.now()-previewCreatedAt>15*60*1000){
      throw new HttpError(409,'character_generation_preview_required','来源预览已过期或与当前故事修订不匹配；请重新查看原文段落后再确认。',{current_revision:story.revision});
    }
    const currentPreview=await this.generations.previewAssistantCharacterGeneration(ownerId,story.id,action,story,{includeSourceText:true});
    if(assistantCharacterSourcePreviewHash(currentPreview)!==existingReceipt.preview_hash){
      throw new HttpError(409,'character_generation_preview_stale','原文范围或故事状态在预览后发生变化；请重新查看来源段落。',{current_revision:story.revision});
    }
    const responseRow=await this.db.get('SELECT response_id FROM assistant_responses WHERE response_id=? AND owner_id=? AND session_id=?',[operationResponseId,ownerId,story.id]);
    if(!responseRow)throw new HttpError(409,'assistant_response_missing','助手回复没有可恢复的持久响应记录；不能安全入队。');
    const operationId=existing?.operation_id||`aop_${createHash('sha256').update(canonicalJson([ownerId,story.id,assistantTurnId,operationResponseId,actionIndex])).digest('hex').slice(0,40)}`;
    const stamp=now();
    const intent={intent:action.intent,...(action.intent==='refresh'?{target_character_id:action.target_character_id}:{})};
    const relatedStatements=({})=>existing?[{
      sql:`UPDATE assistant_operations SET status='queued',job_id=(SELECT id FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?),receipt_json=?,error_json=NULL,updated_at=?
        WHERE operation_id=? AND owner_id=? AND session_id=? AND status='completed' AND job_id IS ? AND receipt_json=?`,
      params:[ownerId,`assistant:${story.id}`,actionId,canonicalJson({intent,action_id:actionId,confirmed:true,proposed_action:action}),stamp,existing.operation_id,ownerId,story.id,existing.job_id,existing.receipt_json],expectChanges:1
    }]:[{
      sql:`INSERT OR IGNORE INTO assistant_operations(operation_id,owner_id,session_id,message_id,assistant_turn_id,response_id,action_ordinal,wire_call_id,tool_name,args_json,args_hash,status,context_revision_id,base_epoch,job_id,receipt_json,error_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'generate_character_cards',?,?,'queued',?,?,(SELECT id FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?),?,?,?,?)`,
      params:[operationId,ownerId,story.id,message.id,assistantTurnId,operationResponseId,actionIndex,actionId,argsJson,createHash('sha256').update(argsJson).digest('hex'),story.current_revision_id||null,Number(story.state.generation_epoch||0),ownerId,`assistant:${story.id}`,actionId,canonicalJson({intent,action_id:actionId}),null,stamp,stamp]
    }];
    let parentSnapshot=metadata.prompt_snapshot||message?.metadata?.prompt_snapshot||null;
    if(!parentSnapshot&&existingJob?.request?.prompt_snapshot){
      parentSnapshot=existingJob.request.prompt_snapshot;
    }
    if(!parentSnapshot&&(message.id||assistantTurnId)){
      const parentJob=await this.db.get("SELECT request_json FROM jobs WHERE owner_id=? AND idempotency_key=? AND kind='query'",[ownerId,message.id||assistantTurnId]);
      if(parentJob?.request_json){
        try{parentSnapshot=JSON.parse(parentJob.request_json).prompt_snapshot||null;}catch{}
      }
    }
    let result;
    try{result=await this.generations.enqueueAssistantCharacterGeneration(ownerId,story.id,action,actionId,relatedStatements,{prompt_snapshot:parentSnapshot});}
    catch(error){if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'assistant_generation_confirmation_race','角色卡生成建议已由另一项确认处理；请刷新操作回执。');throw error;}
    const operation=await this.db.get('SELECT operation_id,job_id FROM assistant_operations WHERE operation_id=? AND owner_id=?',[operationId,ownerId]);
    if(!operation||operation.job_id!==result.job_id)throw new HttpError(409,'assistant_operation_persistence_failed','生成任务已提交，但助手操作回执未能绑定；请检查任务状态后再继续。');
    return {story,job_id:result.job_id,status:result.status,request_id:actionId,operation_id:operation.operation_id,already_queued:false,preview:result.preview};
  }

  async retryStoryAssistantCharacterGeneration(ownerId,storyId,messageId,index,payload={}){
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some((key)=>key!=='acknowledge_duplicate_charge')||(Object.hasOwn(payload,'acknowledge_duplicate_charge')&&typeof payload.acknowledge_duplicate_charge!=='boolean'))throw new HttpError(400,'invalid_assistant_retry_request','重试请求只接受布尔值 acknowledge_duplicate_charge。');
    const story=await this.stories.get(ownerId,storyId);
    const message=(story.state.world.messages||[]).find((item)=>item.id===messageId&&item.type==='assistant_response'&&item.role==='assistant');
    if(!message)throw new HttpError(404,'assistant_message_not_found','故事助手消息不存在。');
    const metadata=message.metadata&&typeof message.metadata==='object'?message.metadata:{};
    const actionIndex=Number(index);
    if(metadata.story_id!==storyId||!Array.isArray(metadata.actions)||!Number.isSafeInteger(actionIndex)||actionIndex<0||actionIndex>=metadata.actions.length)throw new HttpError(404,'archive_action_not_found','角色生成建议不存在。');
    const action=metadata.actions[actionIndex];
    if(action?.type!=='generate_character_cards')throw new HttpError(422,'archive_action_invalid','此操作不是角色卡生成建议。');
    const responseId=String(metadata.response_id||'');
    const assistantTurnId=String(metadata.assistant_turn_id||'');
    if(!responseId||!assistantTurnId)throw new HttpError(409,'assistant_response_identity_missing','助手回复缺少稳定操作标识；请重新生成建议。');
    const actionId=`assistant:${storyId}:${messageId}:${actionIndex}`;
    const prefixes=[`assistant:${storyId}:${messageId}:`];
    const appliedIndices=new Set((story.state.world.messages||[]).map((item)=>String(item.assistant_action_id||'')).flatMap((receipt)=>{
      const prefix=prefixes.find((candidate)=>receipt.startsWith(candidate));
      const priorIndex=prefix?Number(receipt.slice(prefix.length)):NaN;
      return Number.isSafeInteger(priorIndex)&&priorIndex>=0?[priorIndex]:[];
    }));
    const expectedRevision=Number.isSafeInteger(metadata.apply_revision)?metadata.apply_revision+appliedIndices.size:NaN;
    if(metadata.actions_stale||metadata.legacy_imported||!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请重新生成角色卡建议。',{expected_revision:expectedRevision,current_revision:story.revision});
    const operation=await this.#assistantActionOperation(ownerId,storyId,metadata,actionIndex,message.id);
    if(!assistantGenerationOperationMatches(operation,action)||!operation.job_id)throw new HttpError(409,'character_generation_operation_missing','没有找到与此角色生成建议对应的任务回执。');
    const job=await this.jobs.get(ownerId,operation.job_id);
    const operationStatus=job.status==='interrupted_unknown'||job.status==='unknown'?'unknown':job.status;
    if(job.kind!=='generation'||job.request?.session_id!==storyId||job.request?.request_id!==actionId||!['failed','cancelled','interrupted_unknown','unknown'].includes(job.status)||operation.status!==operationStatus)throw new HttpError(409,'character_generation_operation_not_retryable','当前角色生成任务状态不允许重试；请刷新操作回执后继续。');
    const receipt=(id,stamp)=>canonicalJson({job_id:id,status:'queued',retry_of:job.id,previous_status:job.status});
    try{
      const retried=await this.jobs.retry(ownerId,job.id,payload.acknowledge_duplicate_charge===true,{
        allowCancelled:true,
        relatedStatements:({id,stamp})=>[{
          sql:`UPDATE assistant_operations SET job_id=?,status='queued',receipt_json=?,error_json=NULL,updated_at=?
            WHERE operation_id=? AND owner_id=? AND session_id=? AND job_id=? AND status=?`,
          params:[id,receipt(id,stamp),stamp,operation.operation_id,ownerId,storyId,job.id,operation.status],expectChanges:1
        }]
      });
      return {story,job_id:retried.id,status:retried.status,request_id:actionId,operation_id:operation.operation_id,retry_of:job.id};
    }catch(error){
      if(error.code==='EXPECT_CHANGES')throw new HttpError(409,'character_generation_retry_race','角色生成操作已被另一项重试更新；请刷新操作回执。');
      throw error;
    }
  }

  async previewStoryAssistantRequest(ownerId,storyId,payload={}) {
    const content=String(payload.content||'').trim();
    if(!content||content.length>20000)throw new HttpError(400,'invalid_message','预览消息不能为空且不能超过 20000 个字符。');
    const story=await this.stories.get(ownerId,storyId);
    const sourceRevision=story.state.source_binding?.document_revision;
    const evidence=(await this.retrieve(ownerId,story.workspace_id,content,story.document_id,6,sourceRevision)).map((item,index)=>({...item,citation_id:`E${index+1}`}));
    const threadId=assistantThread(story,payload.thread_id);
    const assistantMessages=(story.state.world.messages||[]).filter((message)=>(message.type==='assistant_prompt'||message.type==='assistant_response')&&String(message.thread_id||message.metadata?.thread_id||'main')===threadId);
    const history=fitAssistantHistory(assistantMessages.slice(-40).map((message)=>({role:message.role,content:message.content})),assistantHistoryBudget(payload.input_budget??story.state.world?.assistant_settings?.input_budget));
    const profile=await this.db.get('SELECT chat_connection_id FROM workspace_ai_profiles WHERE workspace_id=?',[story.workspace_id]);
    const connection=profile?.chat_connection_id
      ? await this.connections.forRequest(ownerId,profile.chat_connection_id,'chat')
      : await this.connections.active(ownerId,'chat');
    let promptSnapshot=this.prompts?.get?await this.prompts.get(ownerId):await this.provider.snapshotPrompts?.(ownerId);
    const template=promptSnapshot?.templates?.archive_assistant;
    if(!template)throw new HttpError(503,'assistant_prompt_unavailable','故事助手提示词暂不可用。');
    promptSnapshot={revision:promptSnapshot.revision||0,protocol_version:STORY_ASSISTANT_PROTOCOL_VERSION,template_hash:createHash('sha256').update(String(template.value||'')).digest('hex'),templates:{archive_assistant:structuredClone(template)}};
    const localPrompt=archiveAssistantLocalPrompt(story);
    const messages=[archiveAssistantSystem(story,evidence),...(localPrompt?[localPrompt]:[]),...history,{role:'user',content}];
    const toolChoice=isReadOnlyArchiveRequest(content)&&isSourceLookupRequest(content)?'required':'auto';
    const savedThinking=story.state.world?.assistant_settings || {};
    const previewThinking=(payload.enable_thinking ?? savedThinking.enable_thinking)===true;
    const preview=await this.provider.previewRequest({
      enableThinking:previewThinking, reasoningEffort:previewThinking ? payload.thinking_effort ?? savedThinking.thinking_effort : 'none',
      thinkingBudget:previewThinking ? payload.thinking_budget ?? savedThinking.thinking_budget : null,
      ownerId,connection,purpose:'chat',messages,maxTokens:connection.options.max_tokens !== undefined ? Number(connection.options.max_tokens) : 0,
      temperature:connection.options.temperature??0.2,jsonOutput:true,tools:STORY_ASSISTANT_TOOLS,
      toolChoice,promptSnapshot
    });
    return {
      ...preview,
      assistant_turn:{story_id:story.id,story_revision:story.revision,branch_id:story.current_branch_id,generation_epoch:story.state.generation_epoch||0},
      protocol_version:STORY_ASSISTANT_PROTOCOL_VERSION,
      prompt_template_hash:promptSnapshot.template_hash,
      local_prompt_hash:createHash('sha256').update(String(story.state.world.assistant_prompt||'')).digest('hex'),
      evidence_count:evidence.length
    };
  }

  async #importLegacyStoryAssistant(ownerId,storyId) {
    let story=await this.stories.get(ownerId,storyId);
    const legacy=await this.db.all(`SELECT DISTINCT c.id,c.title FROM conversations c
      WHERE c.owner_id=? AND c.workspace_id=? AND (c.title=? OR EXISTS(
        SELECT 1 FROM chat_messages m WHERE m.owner_id=c.owner_id AND m.conversation_id=c.id AND m.metadata_json LIKE '%archive_assistant%'
      )) ORDER BY c.created_at,c.id`,[ownerId,story.workspace_id,`__story_assistant__:${storyId}`]);
    const pending=[];
    for(const conversation of legacy){
      const rows=await this.db.all('SELECT id,role,content,metadata_json,created_at FROM chat_messages WHERE owner_id=? AND conversation_id=? ORDER BY created_at,id',[ownerId,conversation.id]);
      let belongs=conversation.title===`__story_assistant__:${storyId}`;
      if(!belongs)for(const row of rows){let metadata={};try{metadata=JSON.parse(row.metadata_json||'{}');}catch{}if(metadata.mode==='archive_assistant'&&metadata.story_id===storyId){belongs=true;break;}}
      if(!belongs)continue;
      for(const row of rows){
        if(!['user','assistant'].includes(row.role))continue;
        let metadata={};try{metadata=JSON.parse(row.metadata_json||'{}');}catch{}
        const isAssistant=row.role==='assistant';
        pending.push({
          id:`legacy_${row.id}`,role:row.role,type:isAssistant?'assistant_response':'assistant_prompt',content:row.content,timestamp:row.created_at,
          legacy_conversation_id:conversation.id,legacy_message_id:row.id,
          metadata:{...metadata,mode:'archive_assistant',story_id:storyId,unified_story:true,legacy_imported:true,...(isAssistant&&Array.isArray(metadata.actions)&&metadata.actions.length?{actions_stale:true}: {})}
        });
      }
    }
    for(let offset=0;offset<pending.length;){
      story=await this.stories.get(ownerId,storyId);
      const known=new Set((story.state.world.messages||[]).flatMap((message)=>[
        String(message.id||''),
        ...(message.legacy_message_id?[`legacy:${message.legacy_conversation_id}:${message.legacy_message_id}`]:[])
      ]));
      const remaining=pending.filter((message)=>!known.has(message.id)&&!known.has(`legacy:${message.legacy_conversation_id}:${message.legacy_message_id}`));
      if(!remaining.length)break;
      const batch=[];let bytes=0;
      for(const message of remaining){
        const size=Buffer.byteLength(JSON.stringify(message));
        if(batch.length&&bytes+size>1024*1024)break;
        batch.push(message);bytes+=size;
      }
      try{story=await this.stories.appendAssistantMessages(ownerId,storyId,{base_revision:story.revision,messages:batch});}
      catch(error){if(error.status===409)continue;throw error;}
      offset+=batch.length;
    }
  }

  async queueStoryAssistantMessage(ownerId,storyId,payload) {
    const content=String(payload.content||'').trim();
    if(!content||content.length>20000)throw new HttpError(400,'invalid_message','消息不能为空且不能超过 20000 个字符。');
    const requestId=String(payload.request_id||'').trim()||randomUUID();
    if(requestId.length>160)throw new HttpError(400,'invalid_request_id','请求编号不能超过 160 个字符。');
    let story=await this.stories.get(ownerId,storyId);
    const settings=story.state.world?.assistant_settings||{};
    const threadId=assistantThread(story,payload.thread_id);
    const maxToolRounds=assistantLimit(payload.max_tool_rounds??settings.max_tool_rounds,{name:'max_tool_rounds',minimum:0,maximum:4,fallback:4});
    const maxToolCalls=assistantLimit(payload.max_tool_calls??settings.max_tool_calls,{name:'max_tool_calls',minimum:1,maximum:8,fallback:8});
    const scope=`story-assistant:${storyId}:${threadId}`;
    const storedJob=await this.db.get('SELECT * FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?',[ownerId,scope,requestId]);
    if(storedJob){
      const original=JSON.parse(storedJob.request_json);
      if(original.content!==content||original.story_id!==storyId||String(original.thread_id||'main')!==threadId)throw new HttpError(409,'idempotency_conflict','同一请求编号已用于另一条助手消息或对话线程。');
      if(payload.retry===true){
        const nonce=String(payload.retry_nonce||'').trim();
        if(!/^[a-zA-Z0-9_-]{8,160}$/.test(nonce))throw new HttpError(400,'assistant_retry_nonce_required','重试必须携带稳定的 retry_nonce。');
        const parentId=String(payload.retry_job_id||storedJob.id);
        const prior=await this.jobs.get(ownerId,parentId);
        const originalMessageId=String(original.message_id||original.request_id||'');
        const originalPrompt=(story.state.world.messages||[]).find((message)=>message.type==='assistant_prompt'&&message.request_id===requestId);
        if(!originalPrompt||originalPrompt.id!==originalMessageId||originalPrompt.content!==content||String(originalPrompt.thread_id||'main')!==threadId)throw new HttpError(409,'assistant_retry_prompt_missing','原助手消息已清空或不再属于此线程，不能重试。');
        if(prior.owner_id!==ownerId||prior.idempotency_scope!==scope||prior.request.request_id!==requestId||prior.request.message_id!==originalMessageId||prior.request.content!==content||prior.request.story_id!==storyId||String(prior.request.thread_id||'main')!==threadId)throw new HttpError(409,'assistant_retry_scope_mismatch','重试必须绑定原故事、线程与消息。');
        const replay=await this.db.get('SELECT * FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?',[ownerId,scope,`${prior.idempotency_key}:retry:${nonce}`]);
        if(replay)return {job_id:replay.id,status:replay.status,request_id:requestId,message_id:original.message_id,thread_id:threadId,story};
        const latest=await this.db.get("SELECT id FROM jobs WHERE owner_id=? AND idempotency_scope=? AND json_extract(request_json,'$.request_id')=? ORDER BY created_at DESC,rowid DESC LIMIT 1",[ownerId,scope,requestId]);
        if(latest?.id!==prior.id)throw new HttpError(409,'assistant_retry_stale','已有更新的助手尝试，请刷新后重试。');
        if(prior.request.retry_child_id)throw new HttpError(409,'assistant_retry_stale','已有更新的助手尝试，请刷新后重试。');
        let job;
        try{job=await this.jobs.retry(ownerId,prior.id,payload.acknowledge_duplicate_charge===true,{allowCancelled:true,retryKey:nonce,relatedStatements:({id})=>[{sql:"UPDATE jobs SET request_json=json_set(request_json,'$.retry_child_id',?) WHERE id=? AND owner_id=? AND json_extract(request_json,'$.retry_child_id') IS NULL",params:[id,prior.id,ownerId],expectChanges:1}],requestPatch:{
          response_scopes:[...(prior.request.response_scopes||[prior.request.assistant_turn_id||requestId]),`${requestId}:retry:${nonce}`]
        }});}catch(error){
          if(error.code!=='EXPECT_CHANGES')throw error;
          const replay=await this.db.get('SELECT * FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?',[ownerId,scope,`${prior.idempotency_key}:retry:${nonce}`]);
          if(!replay)throw new HttpError(409,'assistant_retry_stale','该尝试已被另一重试更新，请刷新。');
          job=replay;
        }
        return {job_id:job.id,status:job.status,request_id:requestId,message_id:original.message_id,thread_id:threadId,story};
      }
      return {job_id:storedJob.id,status:storedJob.status,request_id:requestId,message_id:original.message_id,thread_id:threadId,story};
    }
    if(payload.retry===true)throw new HttpError(404,'assistant_retry_not_found','没有找到原助手请求。');
    let promptSnapshot=null;
    if(this.prompts?.get)promptSnapshot=await this.prompts.get(ownerId);
    else if(this.provider?.snapshotPrompts)promptSnapshot=await this.provider.snapshotPrompts(ownerId);
    if(promptSnapshot?.templates?.archive_assistant){
      const frozenTemplates={};
      for(const [key,tpl] of Object.entries(promptSnapshot.templates)){
        frozenTemplates[key]=structuredClone(tpl);
      }
      promptSnapshot={
        revision:promptSnapshot.revision||0,
        protocol_version:STORY_ASSISTANT_PROTOCOL_VERSION,
        template_hash:createHash('sha256').update(String(promptSnapshot.templates.archive_assistant.value||'')).digest('hex'),
        templates:frozenTemplates
      };
    }else{
      promptSnapshot=null;
    }
    let prompt=(story.state.world.messages||[]).find((message)=>message.type==='assistant_prompt'&&message.request_id===requestId);
    let contextRevisionId='';
    if(prompt){
      if(prompt.content!==content)throw new HttpError(409,'idempotency_conflict','同一请求编号已用于另一条助手消息。');
      const revision=await this.db.get('SELECT id FROM session_revisions WHERE session_id=? AND revision=? ORDER BY created_at DESC LIMIT 1',[story.id,prompt.context_revision]);
      if(!revision)throw new HttpError(409,'story_revision_not_found','助手请求对应的故事修订不存在。');
      contextRevisionId=revision.id;
    }else{
      if(Number(payload.base_revision)!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新，请刷新后再发送助手消息。');
      prompt={id:requestId,request_id:requestId,thread_id:threadId,role:'user',type:'assistant_prompt',content,timestamp:now(),source_revision:story.revision,context_revision:story.revision+1};
      story=await this.stories.appendAssistantMessages(ownerId,storyId,{base_revision:story.revision,messages:[prompt]});
      contextRevisionId=story.current_revision_id;
    }
    const localPrompt=String(story.state.world.assistant_prompt||'');
    const enableThinking=(payload.enable_thinking !== undefined ? payload.enable_thinking : settings.enable_thinking) === true;
    const request={
      session_id:storyId,story_id:storyId,workspace_id:story.workspace_id,
      thread_id:threadId,
      max_tool_rounds:maxToolRounds,
      inline_card_final_json:explicitlyRequestsInlineCharacterCard(content),
      max_tool_calls:maxToolCalls,
      temperature: payload.temperature !== undefined ? payload.temperature : settings.temperature,
      max_tokens: payload.max_tokens !== undefined ? payload.max_tokens : (settings.max_tokens !== undefined ? settings.max_tokens : 0),
      top_p: payload.top_p !== undefined ? payload.top_p : settings.top_p,
      input_budget: payload.input_budget !== undefined ? payload.input_budget : (settings.input_budget??DEFAULT_ASSISTANT_HISTORY_BUDGET),
      enable_thinking: enableThinking,
      thinking_effort: enableThinking ? (payload.thinking_effort ?? settings.thinking_effort ?? 'auto') : 'none',
      thinking_budget: enableThinking ? (payload.thinking_budget ?? settings.thinking_budget) : null,
      max_retries: payload.max_retries !== undefined ? payload.max_retries : settings.max_retries,
      message_id:requestId,assistant_turn_id:requestId,content,context_revision_id:contextRevisionId,
      base_epoch:Number(story.state.generation_epoch)||0,request_id:requestId,
      prompt_snapshot:promptSnapshot,local_prompt_hash:createHash('sha256').update(localPrompt).digest('hex')
    };
    const job=await this.jobs.enqueue(ownerId,'query',scope,requestId,request);
    return {job_id:job.id,status:job.status,request_id:requestId,message_id:requestId,thread_id:threadId,story};
  }

  async renameConversation(ownerId,id,title) {
    const conversation = await this.getConversation(ownerId,id);
    const clean = String(title||'').trim();
    if (!clean || clean.length>240) throw new HttpError(400,'invalid_title','对话标题无效。');
    await this.db.run('UPDATE conversations SET title=?,updated_at=? WHERE id=? AND owner_id=?', [clean,now(),id,ownerId]);
    return { ...conversation,title:clean,updated_at:now() };
  }

  async archiveConversation(ownerId,id,archived) {
    await this.getConversation(ownerId,id);
    await this.db.run('UPDATE conversations SET archived=?,updated_at=? WHERE id=? AND owner_id=?', [archived?1:0,now(),id,ownerId]);
  }

  async queueMessage(ownerId,conversationId,payload) {
    const conversation = await this.getConversation(ownerId,conversationId);
    if (conversation.archived) throw new HttpError(409,'conversation_archived','归档对话只读，请复制后继续。');
    const content = String(payload.content||'').trim();
    if (!content || content.length>20000) throw new HttpError(400,'invalid_message','消息不能为空且不能超过 20000 个字符。');
    const requestId = String(payload.request_id||'').trim() || randomUUID();
    const key = requestId;
    const mode=payload.mode||'knowledge';
    const storyId=String(payload.story_id||'');
    if(mode==='archive_assistant'){
      if(!storyId||!this.stories)throw new HttpError(400,'story_assistant_scope_required','故事助手需要绑定当前故事。');
      const story=await this.stories.get(ownerId,storyId);
      if(story.workspace_id!==conversation.workspace_id)throw new HttpError(403,'story_assistant_scope_mismatch','故事不属于当前工作区。');
    }
    const request = { conversation_id:conversationId,workspace_id:conversation.workspace_id,content,document_id:payload.document_id||'',mode,story_id:storyId };
    const job = await this.jobs.enqueue(ownerId,'query',`conversation:${conversationId}`,key,request);
    await this.db.run('INSERT OR IGNORE INTO chat_messages(id,owner_id,conversation_id,role,content,metadata_json,created_at) VALUES(?,?,?,\'user\',?,?,?)', [requestId,ownerId,conversationId,content,JSON.stringify({request_id:requestId,job_id:job.id}),now()]);
    return { job_id:job.id,status:job.status,request_id:requestId };
  }

  async execute(job) {
    const executionStartedAt=Date.now();
    const request = job.request;
    if(request.story_id&&request.message_id)return this.executeStoryAssistant(job);
    const conversation = await this.getConversation(job.owner_id,request.conversation_id);
    const archiveAssistant=request.mode==='archive_assistant';
    const story=archiveAssistant?await this.stories.get(job.owner_id,request.story_id):null;
    if(archiveAssistant&&story.workspace_id!==conversation.workspace_id)throw new HttpError(403,'story_assistant_scope_mismatch','故事不属于当前工作区。');
    const documentId=archiveAssistant?story.document_id:request.document_id;
    const evidence = request.mode === 'story' ? [] : await this.retrieve(job.owner_id,request.workspace_id,request.content,documentId);
    const history = await this.messages(job.owner_id,conversation.id,60);
    const visibleHistory = history.slice(archiveAssistant?-20:-30).map((message) => ({ role:message.role,content:message.content }));
    const system = archiveAssistant
      ? archiveAssistantSystem(story,evidence)
      : {role:'system',content:evidence.length
        ? `你是穿书的阅读助手。根据用户问题回答；优先依据提供的检索片段，并给出 [E1] 这类证据编号。不能从片段中推出的信息要明确说不确定。\n\n检索片段：\n${evidence.map((item,index)=>`[E${index+1}] ${item.chapter_title}：${item.text}`).join('\n\n')}`
        : '你是穿书的阅读助手。当前检索没有找到可引用的原文片段；请说明这一限制，不要编造引用。'};
    const profile = await this.db.get('SELECT chat_connection_id FROM workspace_ai_profiles WHERE workspace_id=?', [conversation.workspace_id]);
    const connection = profile?.chat_connection_id
      ? await this.connections.forRequest(job.owner_id,profile.chat_connection_id,'chat')
      : await this.connections.active(job.owner_id,'chat');
    const messages = [system,...(archiveAssistant&&archiveAssistantLocalPrompt(story)?[archiveAssistantLocalPrompt(story)]:[]),...visibleHistory];
    let buffered = '';
    let lastSent = Date.now();
    let response = null;
    let requestAttempts = 0;
    const maxRetries = Number.isInteger(Number(request.max_retries)) ? Math.max(0, Number(request.max_retries)) : 2;
    while (true) {
      try {
        buffered = '';
        response = await this.provider.request({
          ownerId:job.owner_id,connection,purpose:'chat',jobId:job.id,messages,
          maxTokens:connection.options.max_tokens !== undefined ? Number(connection.options.max_tokens) : 0,
          temperature:connection.options.temperature ?? 0.2,
          jsonOutput:archiveAssistant,
          onDelta:archiveAssistant?null:(delta)=>{
            buffered += delta;
            if (Date.now()-lastSent>=80) {
              const value=buffered; buffered=''; lastSent=Date.now();
              this.jobs.event(job.owner_id,job.id,'delta',{text:value}).catch(()=>{});
            }
          }
        });
        if (!response.content || !response.content.trim()) throw new HttpError(502,'empty_provider_response','AI 服务返回了空内容。');
        break;
      } catch (err) {
        requestAttempts += 1;
        if (requestAttempts > maxRetries || err.code === 'provider_account_rejected') {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 600 * requestAttempts));
      }
    }
    if (buffered) await this.jobs.event(job.owner_id,job.id,'delta',{text:buffered});
    let content=response.content;
    let actions=[];
    let actionParseError=false;
    if(archiveAssistant){
      const plan=parseArchiveAssistantReply(response.content,request.content);
      content=plan.reply;actions=plan.actions;actionParseError=plan.actionParseError;
    }
    const messageId = randomUUID();
    const metadata = { duration_ms:Date.now()-executionStartedAt,started_at:new Date(executionStartedAt).toISOString(),finished_at:now(),evidence,usage:response.usage,model:response.model,finish_reason:response.finish_reason,attempt_id:response.attempt_id,...(archiveAssistant?{mode:'archive_assistant',story_id:story.id,story_revision:story.revision,actions,action_parse_error:actionParseError,applied_actions:[]}: {}) };
    await this.db.batch([
      {sql:'INSERT INTO chat_messages(id,owner_id,conversation_id,role,content,metadata_json,created_at) VALUES(?,?,?,\'assistant\',?,?,?)',params:[messageId,job.owner_id,conversation.id,content,JSON.stringify(metadata),now()]},
      {sql:'UPDATE conversations SET updated_at=? WHERE id=?',params:[now(),conversation.id]}
    ]);
    return { message_id:messageId,content,evidence,model:response.model,usage:response.usage,finish_reason:response.finish_reason,actions };
  }

  async #storyAssistantProgress(job,payload){
    if(typeof this.jobs?.event!=='function')return;
    try{await this.jobs.event(job.owner_id,job.id,'progress',payload);}catch{}
  }

  async executeStoryAssistant(job) {
    const executionStartedAt=Date.now();
    const request=job.request;
    const assertPromptActive=async()=>{
      if(!request.request_id)return;
      const currentStory=await this.stories.get(job.owner_id,request.story_id);
      if(!(currentStory.state.world.messages||[]).some((message)=>message.type==='assistant_prompt'&&message.request_id===request.request_id&&String(message.thread_id||'main')===String(request.thread_id||'main')))throw new HttpError(409,'assistant_thread_cleared','原助手消息已清空，本次请求不会继续。');
    };
    await assertPromptActive();
    const story=await this.stories.getAtRevision(job.owner_id,request.story_id,request.context_revision_id);
    if(story.workspace_id!==request.workspace_id)throw new HttpError(403,'story_assistant_scope_mismatch','故事不属于当前工作区。');
    const sourceRevision=story.state.source_binding?.document_revision;
    const evidence=(await this.retrieve(job.owner_id,story.workspace_id,request.content,story.document_id,6,sourceRevision)).map((item,index)=>({...item,citation_id:`E${index+1}`}));
    const threadId=String(request.thread_id||'main');
    const assistantMessages=(story.state.world.messages||[]).filter((message)=>(message.type==='assistant_prompt'||message.type==='assistant_response')&&String(message.thread_id||message.metadata?.thread_id||'main')===threadId);
    const history=fitAssistantHistory(assistantMessages.filter((message)=>message.id!==request.message_id).slice(-40).map((message)=>({role:message.role,content:message.content})),assistantHistoryBudget(request.input_budget));
    const profile=await this.db.get('SELECT chat_connection_id FROM workspace_ai_profiles WHERE workspace_id=?',[story.workspace_id]);
    const connection=profile?.chat_connection_id
      ? await this.connections.forRequest(job.owner_id,profile.chat_connection_id,'chat')
      : await this.connections.active(job.owner_id,'chat');
    const localPrompt=archiveAssistantLocalPrompt(story);
    const modelMessages=[archiveAssistantSystem(story,evidence),...(localPrompt?[localPrompt]:[]),...history,{role:'user',content:request.content}];
    const toolNames=new Set(STORY_ASSISTANT_TOOL_REGISTRY.map((item)=>item.name));
    const toolTrace=[];
    const proposedActions=new Map();
    const toolEvidence=[];
    const providerResponses=[];
    const assistantTurnId=String(request.assistant_turn_id||request.message_id);
    let finalResponseId='';
    let response;
    const configuredRounds=clampLegacyAssistantLimit(request.max_tool_rounds??connection.options?.max_tool_rounds,{minimum:0,maximum:4,fallback:4});
    const maxRounds=request.inline_card_final_json===true?Math.min(configuredRounds,1):configuredRounds;
    const maxToolCalls=clampLegacyAssistantLimit(request.max_tool_calls??connection.options?.max_tool_calls,{minimum:1,maximum:8,fallback:8});
    for(let round=0;round<=maxRounds;round+=1){
      const responseScopes=request.response_scopes||[assistantTurnId];
      const responseScope=responseScopes.at(-1);
      let storedResponse=await this.assistantOperations.getResponse(job.owner_id,story.id,responseScope,round);
      if(!storedResponse){
        for(const priorScope of responseScopes.slice(0,-1).reverse()){
          const prior=await this.assistantOperations.getResponse(job.owner_id,story.id,priorScope,round);
          if(prior&&JSON.parse(prior.response_json).tool_calls?.length){storedResponse=prior;break;}
        }
      }
      let storedOperations=[];
      if(storedResponse){
        response=JSON.parse(storedResponse.response_json);
        response.usage=JSON.parse(storedResponse.usage_json||'{}');
        response.attempt_id=response.attempt_id||storedResponse.provider_attempt_id||'';
        storedOperations=await this.assistantOperations.listOperations(job.owner_id,storedResponse.response_id);
      }else{
        let assistantAttempts = 0;
        const maxAssistantRetries = Number.isInteger(Number(request.max_retries)) ? Math.max(0, Number(request.max_retries)) : 2;
        const finalRound=round===maxRounds;
        const providerMessages=finalRound
          ? [...modelMessages,{role:'system',content:'本轮必须结束工具查询并直接给出正文。依据当前已核对的证据回答；证据足够时回答，证据不足时明确说明缺少什么。不得继续调用工具，不得猜测或编造事实、引用、原文位置或已完成的操作，并遵守既定响应格式。'}]
          : modelMessages;
        while (true) {
          try {
            await this.#storyAssistantProgress(job,{stage:'model',round:round+1,message:finalRound?'正在整理并生成答复…':'正在查询当前问题…'});
            const temp = Number.isFinite(Number(request.temperature)) ? Number(request.temperature) : (connection.options.temperature ?? 0.2);
            const configuredMaxTokens=request.max_tokens!==undefined?request.max_tokens:connection.options?.max_tokens;
            const hasConfiguredMaxTokens=configuredMaxTokens!==undefined&&configuredMaxTokens!==null&&configuredMaxTokens!=='';
            const maxTok=hasConfiguredMaxTokens?Number(configuredMaxTokens):0;
            await assertPromptActive();
            response = await this.provider.request({
              ownerId: job.owner_id, connection, purpose: 'chat', jobId: job.id, messages: providerMessages,
              maxTokens: maxTok, temperature: temp, jsonOutput: true, promptSnapshot: request.prompt_snapshot,
              timeoutMs: Math.max(15000, Math.min(180000, Number(connection.options?.request_timeout_ms) || 120000)),
              ...(request.top_p !== undefined ? { topP: request.top_p } : {}),
              enableThinking: request.enable_thinking === true, reasoningEffort: request.thinking_effort, thinkingBudget: request.thinking_budget,
              tools:finalRound&&request.inline_card_final_json===true?null:STORY_ASSISTANT_TOOLS,
              toolChoice:finalRound&&request.inline_card_final_json===true?null:finalRound?'none':round===0&&isReadOnlyArchiveRequest(request.content)&&isSourceLookupRequest(request.content)?'required':'auto'
            });
            await assertPromptActive();
            break;
          } catch (err) {
            assistantAttempts += 1;
            if (assistantAttempts > maxAssistantRetries || err.code === 'provider_result_unknown' || err.details?.retryable !== true) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, 600 * assistantAttempts));
          }
        }
        const providerDurationMs=response.duration_ms??response.usage?.provider_duration_ms??response.usage?.duration_ms??null;
        const responseUsage={...response.usage,...(providerDurationMs!==null?{duration_ms:providerDurationMs}:{}),provider_duration_ms:providerDurationMs};
        const persisted=await this.assistantOperations.persistResponse({
          ownerId:job.owner_id,sessionId:story.id,messageId:request.message_id,assistantTurnId:responseScope,round,response,usage:responseUsage,
          contextRevisionId:request.context_revision_id,baseEpoch:request.base_epoch,jobId:job.id
        });
        response=persisted.response;
        response.usage=responseUsage||{};
        storedOperations=persisted.operations;
        finalResponseId=persisted.response_id;
      }
      if(storedResponse)finalResponseId=storedResponse.response_id;
      providerResponses.push(response);
      const calls=Array.isArray(response.tool_calls)?response.tool_calls:[];
      if(!calls.length)break;
      if(round>=maxRounds||toolTrace.length+calls.length>maxToolCalls){
        const limitError={code:'story_assistant_tool_limit',message:round>=maxRounds?'助手的工具调用已达上限，且没有在最终轮收束为正文；未执行新的工具请求，也没有提交回复，请缩小问题范围后重试。':'助手本轮的工具调用已达上限；未继续执行这些请求，也没有提交回复，请缩小问题范围后重试。'};
        for(const operation of storedOperations){
          if(['queued','running'].includes(operation.status))await this.assistantOperations.recordOperation(job.owner_id,story.id,operation.operation_id,{status:'failed',error:limitError});
        }
        throw new HttpError(422,limitError.code,limitError.message);
      }
      modelMessages.push({role:'assistant',content:response.content||null,tool_calls:calls});
      for(const [ordinal,call] of calls.entries()){
        const toolCallId=String(call.id||'').slice(0,160);
        const name=String(call.function?.name||'');
        const operation=storedOperations[ordinal];
        if(!operation)throw new HttpError(409,'assistant_operation_missing','已保存的助手响应缺少操作记录，不能安全恢复。');
        if(!toolCallId||!toolNames.has(name)){
          await this.assistantOperations.recordOperation(job.owner_id,story.id,operation.operation_id,{status:'failed',error:{code:'assistant_tool_invalid',message:'助手请求了不支持的工具。'}});
          throw invalidStoryAssistantResponse('助手请求了不支持的工具；本次没有提交回复或操作建议。');
        }
        let args;
        try{args=parseToolArguments(call.function?.arguments);}catch(error){
          await this.assistantOperations.recordOperation(job.owner_id,story.id,operation.operation_id,{status:'failed',error:{code:error.code||'assistant_tool_arguments_invalid',message:'助手返回的工具参数格式无效。'}});
          throw error;
        }
        if(!validateStoryAssistantToolArguments(name,args)){
          await this.assistantOperations.recordOperation(job.owner_id,story.id,operation.operation_id,{status:'failed',error:{code:'assistant_tool_arguments_invalid',message:'助手返回的工具参数不符合能力契约。'}});
          throw invalidStoryAssistantResponse('助手返回的工具参数不符合能力契约；本次没有提交回复或操作建议。');
        }
        let result;
        if(['completed','applied'].includes(operation.status)){
          result=JSON.parse(operation.receipt_json||'null');
        }else{
          const progressMessage=['search_source','locate_source_text','read_source_chapter','list_source_chapters'].includes(name)
            ? '正在查询原文…'
            : name==='inspect_story_state'?'正在读取存档…'
              : name==='generate_character_cards'?'正在准备角色卡建议…'
                : '正在核对存档修改建议…';
          await this.#storyAssistantProgress(job,{stage:'tool',round:round+1,message:progressMessage});
          await this.assistantOperations.recordOperation(job.owner_id,story.id,operation.operation_id,{status:'running'});
          try{
            const toolDefinition=STORY_ASSISTANT_TOOL_REGISTRY.find((item)=>item.name===name);
            result=toolDefinition?.mode==='propose'
              ? await this.#proposeStoryAssistantChange(job.owner_id,story,operation,args)
              : toolDefinition?.mode==='generate'
                ? await this.#proposeStoryAssistantCharacterGeneration(job.owner_id,story,args)
              : await this.#runStoryAssistantTool(job.owner_id,story,name,args);
          }
          catch(error){result={error:error instanceof HttpError?error.message:'工具执行失败。'};}
          await this.assistantOperations.recordOperation(job.owner_id,story.id,operation.operation_id,result?.error
            ? {status:'failed',error:{code:'assistant_tool_failed',message:String(result.error)}}
            : {status:'completed',receipt:result});
        }
        if(result?.proposed_action)proposedActions.set(canonicalJson(result.proposed_action),{
          action:result.proposed_action,
          ...(name==='generate_character_cards'?{operation_id:operation.operation_id,response_id:operation.response_id||finalResponseId,action_ordinal:operation.action_ordinal,tool_name:name}: {})
        });
        if(!result?.error)result=addToolEvidence(result,name,toolEvidence,story);
        const serializedResult=JSON.stringify(result);
        modelMessages.push({role:'tool',tool_call_id:toolCallId,name,content:serializedResult.length<=14000?serializedResult:JSON.stringify({error:'查询结果过长，请按章节或存档分区缩小范围。'})});
        toolTrace.push({name,ok:!result?.error,operation_id:operation.operation_id});
      }
    }
    const usage={...mergeProviderUsage(providerResponses.map((item)=>item.usage)),tool_rounds:Math.max(0,providerResponses.length-1)};
    response={...response,usage,attempt_ids:providerResponses.map((item)=>item.attempt_id).filter(Boolean)};
    if(response.finish_reason==='length')throw invalidStoryAssistantResponse('助手回复达到输出长度限制，内容可能不完整；本次没有保存回复或操作建议。');
      if(!response.content.trim())throw new HttpError(502,'empty_provider_response','AI 服务返回了空内容。');
    const plan=parseArchiveAssistantReply(response.content);
    let content=stripUnverifiedInlineRanges(plan.reply),actions=plan.actions,actionParseError=plan.actionParseError;
    for(const proposal of proposedActions.values()){
      const action=proposal.action;
      if(!actions.some((existing)=>canonicalJson(existing)===canonicalJson(action)))actions=[...actions,action];
    }
    if(actions.length>8)throw invalidStoryAssistantResponse('助手提出的变更建议过多；本次没有保存回复，请拆分后重新提出。');
    await this.#bindAssistantInlineCardCitations(story,actions,[...evidence,...toolEvidence]);
    await this.#verifyQuotedEvidence(story,content,toolEvidence);
    const citedIds=new Set(Array.from(content.matchAll(/\[([TE]\d+)\]/gu),match=>match[1]));
    for(const action of actions)if(['import_character_card','draft_character_card'].includes(action.type))for(const citation of action.citations)citedIds.add(citation.id);
    const finalEvidence=[...evidence,...toolEvidence].filter((item)=>citedIds.has(item.citation_id));
    content = content
      .replace(/<\s*[｜|]+\s*DSML\s*[｜|]+[\s\S]*?<\/\s*[｜|]+\s*DSML\s*[｜|]+[\s\S]*?>/gi, '')
      .replace(/<\s*[｜|]+\s*DSML[\s\S]*$/gi, '')
      .replace(/<\s*tool_call[\s\S]*?<\/tool_call>/gi, '')
      .replace(/<\s*tool_call[\s\S]*$/gi, '')
      .replace(/<\s*\/?\s*[｜|]+\s*DSML[^>]*>/gi, '')
      .replace(/<\s*[｜|]+[\s\S]*?[｜|]+>/gi, '')
      .trim();
    let messageId = `assistant:${createHash('sha256').update(JSON.stringify([job.owner_id,request.story_id,assistantTurnId])).digest('hex')}`;
    let savedStory = null;
    for(let attempt=0;attempt<5;attempt+=1){
      const current=await this.stories.get(job.owner_id,request.story_id);
      await assertPromptActive();
      const existingReply=(current.state.world.messages||[]).find((message)=>message.type==='assistant_response'&&message.metadata?.assistant_turn_id===assistantTurnId);
      if(existingReply)messageId=existingReply.id;
      const actionsStale=current.revision!==story.revision;
      const nextRevision=current.revision+1;
      const actionOperationRefs=actions.flatMap((action,actionIndex)=>{
        const proposal=proposedActions.get(canonicalJson(action));
        return proposal?.tool_name==='generate_character_cards'?[{action_index:actionIndex,operation_id:proposal.operation_id,response_id:proposal.response_id,action_ordinal:proposal.action_ordinal,tool_name:proposal.tool_name}]:[];
      });
      const durationMs = Date.now()-executionStartedAt;
      const metadata={mode:'archive_assistant',unified_story:true,story_id:story.id,thread_id:threadId,story_revision:story.revision,apply_revision:actionsStale?null:nextRevision,actions,action_operation_refs:actionOperationRefs,actions_stale:actionsStale,action_parse_error:actionParseError,applied_actions:[],evidence:finalEvidence,tools_used:toolTrace,assistant_turn_id:assistantTurnId,response_id:finalResponseId,response_scopes:request.response_scopes||[assistantTurnId],prompt_revision:request.prompt_snapshot?.revision??null,prompt_template_hash:request.prompt_snapshot?.template_hash||null,protocol_version:request.prompt_snapshot?.protocol_version||STORY_ASSISTANT_PROTOCOL_VERSION,local_prompt_hash:request.local_prompt_hash||null,prompt_snapshot:request.prompt_snapshot||null,usage:response.usage,model:response.model,finish_reason:response.finish_reason,attempt_id:response.attempt_id,attempt_ids:response.attempt_ids,duration_ms:durationMs,started_at:new Date(executionStartedAt).toISOString(),finished_at:now(),provider_duration_ms:usage.provider_duration_ms??null,job_id:job.id};
      try{
        savedStory=await this.stories.appendAssistantMessages(job.owner_id,request.story_id,{base_revision:current.revision,messages:[{id:messageId,thread_id:threadId,role:'assistant',type:'assistant_response',content,timestamp:now(),duration_ms:durationMs,metadata}]});
        break;
      }catch(error){if(error.status!==409||attempt===4)throw error;}
    }
    return {message_id:messageId,thread_id:threadId,content,actions,evidence:finalEvidence,tools_used:toolTrace,model:response.model,usage:response.usage,duration_ms:Date.now()-executionStartedAt,started_at:new Date(executionStartedAt).toISOString(),finished_at:now(),finish_reason:response.finish_reason,story:savedStory};
  }

  async #pinnedChapter(story,chapterIndex){
    const documentId=story.document_id;
    const sourceRevision=story.state.source_binding?.document_revision;
    if(typeof sourceRevision!=='string'||!sourceRevision)throw new HttpError(409,'story_source_binding_missing','故事没有可读取的固定原文版本。');
    const chapter=await this.db.get('SELECT id,chapter_index,title,codepoint_length FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index=?',[documentId,sourceRevision,chapterIndex]);
    if(!chapter)throw new HttpError(404,'chapter_not_found','固定原文版本中没有这个章节。');
    const chunks=await this.db.all('SELECT text,offset_start,offset_end FROM document_chunks WHERE document_id=? AND source_revision=? AND chapter_index=? ORDER BY chunk_index',[documentId,sourceRevision,chapterIndex]);
    const text=chunks.length?chunks.map((item)=>item.text).join(''):'';
    return {chapter,text,points:Array.from(text),sourceRevision};
  }

  async #proposeStoryAssistantChange(ownerId,story,operation,args){
    if(!this.archiveCommands)throw new HttpError(503,'archive_authoring_unavailable','助手作者命令服务暂不可用。');
    const command=structuredClone(args.command);
    const action={type:'authoring_commands',summary:String(args.summary||'').trim(),commands:[command]};
    const preview=await this.archiveCommands.applyCommands(ownerId,story.id,{
      request_id:`assistant-tool-preview:${operation.operation_id}`,
      base_revision:story.revision,
      commands:action.commands,
      dry_run:true,
    });
    return {
      proposed_action:action,
      preview:{story_revision:preview.frozen.revision,changes:preview.changes,references:preview.references||[],command_ids:preview.command_ids},
      confirmation_required:true,
    };
  }

  async #runStoryAssistantTool(ownerId,story,name,args){
    const sourceRevision=story.state.source_binding?.document_revision;
    if(name==='search_source'){
      const query=String(args.query||'').trim();
      if(!query||query.length>500)return {error:'检索词不能为空且不能超过 500 个字符。'};
      const hits=await this.retrieve(ownerId,story.workspace_id,query,story.document_id,Math.max(1,Math.min(8,Number(args.max_results)||5)),sourceRevision);
      return {query,hits:hits.map((hit)=>({citation:`第${hit.chapter_index+1}章@[${hit.start},${hit.end})`,chapter_index:hit.chapter_index,chapter_title:hit.chapter_title,start:hit.start,end:hit.end,offset_basis:hit.offset_basis,quote:clip(hit.text,1100),score:Number(hit.score.toFixed(3)),source_revision:hit.document_revision}))};
    }
    if(name==='locate_source_text'){
      const needle=Array.from(String(args.text||''));
      if(!needle.length||needle.length>500)return {error:'定位文本不能为空且不能超过 500 个 Unicode 字符。'};
      const source=await this.db.all('SELECT chapter_index,title,codepoint_length,blob_hash,text_hash FROM chapters WHERE document_id=? AND source_revision=? ORDER BY chapter_index',[story.document_id,sourceRevision]);
      const context=Math.max(0,Math.min(300,Number(args.context_chars??120)||0));
      const hits=[];let scanned=0;const budget=2_000_000;
      const literal=needle.join('');
      outer: for await (const batch of readChapters(this.db,this.library?.blobs,story.document_id,sourceRevision,source)) for (const {row:metadata,text} of batch) {
        if (scanned>=budget) break outer;
        scanned+=metadata.codepoint_length;
        if (!text.includes(literal)) continue;
        const points=textView(text);
        for (const {start:i} of points.matches(literal)) {
          hits.push({citation:`第${metadata.chapter_index+1}章@[${i},${i+needle.length})`,chapter_index:metadata.chapter_index,chapter_title:metadata.title,start:i,end:i+needle.length,offset_basis:'unicode_codepoint',quote:needle.join(''),context:points.slice(Math.max(0,i-context),Math.min(points.length,i+needle.length+context)),source_revision:sourceRevision});
          if(hits.length>=8)break;
        }
        if(hits.length>=8) break outer;
      }
      return {query:needle.join(''),hits,scan_truncated:scanned>=budget&&hits.length<8};
    }
    if(name==='read_source_chapter'){
      const chapterIndex=Number(args.chapter_index);
      const start=Number(args.start??0);
      const length=Math.max(1,Math.min(6000,Number(args.length)||3000));
      if(!Number.isSafeInteger(chapterIndex)||chapterIndex<0||!Number.isSafeInteger(start)||start<0)return {error:'章节编号或起始位置无效。'};
      const loaded=await this.#pinnedChapter(story,chapterIndex);
      const from=Math.min(loaded.points.length,start);
      const to=Math.min(loaded.points.length,from+length);
      return {chapter_index:chapterIndex,chapter_title:loaded.chapter.title,start:from,end:to,codepoint_length:loaded.points.length,offset_basis:'unicode_codepoint',source_revision:sourceRevision,text:loaded.points.slice(from,to).join('')};
    }
    if(name==='list_source_chapters'){
      const start=Math.max(0,Math.min(1_000_000,Number(args.start_index)||0));
      const limit=Math.max(1,Math.min(100,Number(args.limit)||50));
      const rows=await this.db.all('SELECT chapter_index,title,codepoint_length FROM chapters WHERE document_id=? AND source_revision=? ORDER BY chapter_index LIMIT ? OFFSET ?',[story.document_id,sourceRevision,limit,start]);
      const total=await this.db.get('SELECT COUNT(*) AS total FROM chapters WHERE document_id=? AND source_revision=?',[story.document_id,sourceRevision]);
      return {source_revision:sourceRevision,start_index:start,total:total?.total||0,chapters:rows};
    }
    if(name==='inspect_story_state'){
      const context=compactStoryContext(story);const section=String(args.section||'overview');const query=String(args.query||'').trim().toLocaleLowerCase();
      if(section==='overview')return {story_id:context.story_id,revision:context.revision,title:context.title,source_document_id:context.source_document_id,cursor:context.cursor,player:context.player,world:context.world,character_count:context.characters.length};
      if(section==='all')return context;
      const value=context[section];
      if(value==null)return {error:'不支持的存档信息分区。'};
      if(!Array.isArray(value))return {[section]:value};
      const selected=query?value.filter((item)=>JSON.stringify(item).toLocaleLowerCase().includes(query)):value;
      return {[section]:selected.slice(0,30),total:value.length,matched:selected.length,...(query?{query}:{})};
    }
    return {error:'未启用此工具。'};
  }

  async #verifyQuotedEvidence(story,reply,toolEvidence){
    const quoted=/(?:“([^”]{1,500})”|"([^"]{1,500})"|「([^」]{1,500})」|『([^』]{1,500})』)\s*\[(T\d+)\]/gu;
    for(const match of reply.matchAll(quoted)){
      const quote=match[1]||match[2]||match[3]||match[4]||'';
      const evidence=toolEvidence.find((item)=>item.citation_id===match[5]&&Number.isSafeInteger(item.chapter_index));
      if(!evidence||!quote)continue;
      const needle=Array.from(quote);
      const loaded=await this.#pinnedChapter(story,evidence.chapter_index);
      const start=exactQuoteStart(loaded.points,needle,Number(evidence.start)||0);
      if(start<0)continue;
      evidence.start=start;
      evidence.end=start+needle.length;
      evidence.offset_basis='unicode_codepoint';
      evidence.text=quote;
      evidence.exact_quote=true;
    }
  }

  async #bindAssistantInlineCardCitations(story,actions,evidenceCatalog){
    const byId=new Map(evidenceCatalog.map((item)=>[String(item?.citation_id||''),item]).filter(([id])=>id));
    const sourceRevision=String(story.state.source_binding?.document_revision||'');
    for(const action of actions){
      if(!['import_character_card','draft_character_card'].includes(action.type))continue;
      if(!action.citations?.length && evidenceCatalog.length){
        action.citations=[{id:evidenceCatalog[0].citation_id}];
      }
      if(!sourceRevision||!action.citations?.length){
        try{
          const loaded=await this.#pinnedChapter(story,0);
          action.citations=[{
            id:'E1',document_id:story.document_id,document_revision:sourceRevision,
            chapter_id:loaded.chapter.id,chapter_index:0,chapter_title:loaded.chapter.title,
            start:0,end:Math.min(50,loaded.points.length),offset_basis:'unicode_codepoint'
          }];
          continue;
        }catch{}
      }
      if(!sourceRevision||!action.citations.length)throw invalidStoryAssistantResponse('完整角色卡必须引用本轮可核验的固定原文；没有保存角色建议。');
      const refs=[];
      for(const citation of action.citations){
        const source=byId.get(citation.id);
        // These two server tools index the same frozen, normalized chapter by code point.
        const pinnedToolBasis=source?.offset_basis==='unicode_codepoint'&&['read_source_chapter','locate_source_text'].includes(source?.source_tool);
        if(!source||String(source.document_revision||'')!==sourceRevision||!(source.offset_basis===SOURCE_OFFSET_BASIS||pinnedToolBasis)
          ||!Number.isSafeInteger(Number(source.chapter_index))||!Number.isSafeInteger(Number(source.start))||!Number.isSafeInteger(Number(source.end))||Number(source.start)<0||Number(source.end)<=Number(source.start)){
          throw invalidStoryAssistantResponse(`角色卡引用 ${citation.id} 不属于本轮固定原文；没有保存角色建议。`);
        }
        const loaded=await this.#pinnedChapter(story,Number(source.chapter_index));
        if(Number(source.end)>loaded.points.length)throw invalidStoryAssistantResponse(`角色卡引用 ${citation.id} 的原文范围无效；没有保存角色建议。`);
        refs.push({
          id:citation.id,document_id:story.document_id,document_revision:sourceRevision,
          chapter_id:loaded.chapter.id,chapter_index:Number(source.chapter_index),chapter_title:loaded.chapter.title,
          start:Number(source.start),end:Number(source.end),offset_basis:'unicode_codepoint'
        });
      }
      action.citations=refs;
    }
  }

  async #prepareAssistantInlineCharacterCard(ownerId,story,action,messageId,actionIndex){
    if(!this.cards)throw new HttpError(503,'character_card_import_unavailable','角色卡作品资料服务暂不可用。');
    const sourceRevision=String(story.state.source_binding?.document_revision||'');
    if(!Array.isArray(action.citations)||!action.citations.length){
      try{
        const loaded=await this.#pinnedChapter(story,0);
        const end=Math.min(50,loaded.points.length);
        action.citations=[{
          id:'E1',document_id:story.document_id,document_revision:sourceRevision,
          chapter_id:loaded.chapter.id,chapter_index:0,chapter_title:loaded.chapter.title,
          start:0,end,offset_basis:'unicode_codepoint'
        }];
      }catch{}
    }
    if(!sourceRevision||!Array.isArray(action.citations)||!action.citations.length)throw new HttpError(422,'character_import_source_missing','角色卡缺少本轮可核验的固定原文引用。');
    const citationIds=new Set();
    const citations=[];
    const sourceRefs=[];
    for(const raw of action.citations){
      const citation=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{};
      const allowed=new Set(['id','document_id','document_revision','chapter_id','chapter_index','chapter_title','start','end','offset_basis']);
      if(Object.keys(citation).some((key)=>!allowed.has(key))||typeof citation.id!=='string'||!/^([ET])\d+$/u.test(citation.id)||citationIds.has(citation.id)
        ||citation.document_id!==story.document_id||citation.document_revision!==sourceRevision||citation.offset_basis!=='unicode_codepoint'
        ||!Number.isSafeInteger(citation.chapter_index)||!Number.isSafeInteger(citation.start)||!Number.isSafeInteger(citation.end)||citation.start<0||citation.end<=citation.start){
        continue;
      }
      citationIds.add(citation.id);
      const loaded=await this.#pinnedChapter(story,citation.chapter_index);
      if(citation.chapter_id!==loaded.chapter.id||citation.end>loaded.points.length)throw new HttpError(409,'character_import_source_stale','角色卡来源章节或范围已变化；请重新生成建议。');
      const quoteEnd=Math.min(citation.end,citation.start+500);
      const quote=loaded.points.slice(citation.start,quoteEnd).join('');
      citations.push({...citation});
      sourceRefs.push({...citation,quote,quote_start:citation.start,quote_end:quoteEnd,quote_truncated:quoteEnd<citation.end});
    }

    const stableId=assistantInlineCharacterId(story.id,messageId,actionIndex);
    const sourceCard=structuredClone(action.character);
    sourceCard.id=stableId;
    const converted=toGroupedCard(sourceCard,{idFactory:()=>stableId});
    if(!converted.success)throw new HttpError(422,'character_import_card_invalid','角色卡不符合三组 grouped 结构。');
    const normalizedCard=converted.payload;
    let exactAge=normalizeExactNumericAge(normalizedCard.fixed?.age);
    if(!exactAge){
      const match=String(normalizedCard.fixed?.age||'').match(/\d+/);
      if(match)exactAge=normalizeExactNumericAge(match[0]);
    }
    if(!exactAge)throw new HttpError(422,'character_import_age_required','角色卡必须填写一个明确的整数年龄；请重试并给出精确年龄。');
    normalizedCard.fixed.age=exactAge;
    if(!validateCard(normalizedCard).valid)throw new HttpError(422,'character_import_card_invalid','角色卡不符合三组 grouped 结构。');
    const card=Object.fromEntries([
      ['cardVersion',2],['schemaVersion','rumu-parity-v1'],['id',stableId],
      ...['fixed','temporary','variable'].map((group)=>[group,Object.fromEntries(Object.entries(normalizedCard[group]||{}).filter(([key])=>CHARACTER_STATE_FIELDS[group].includes(key)))]),
      ['media',{}],['extra',{}]
    ]);
    if(isRecord(card.temporary.location))card.temporary.location={path:Array.isArray(card.temporary.location.path)?[...card.temporary.location.path]:[]};
    if(isRecord(card.temporary.pose))card.temporary.pose=Object.fromEntries(['upper','lower'].filter((key)=>Object.hasOwn(card.temporary.pose,key)).map((key)=>[key,card.temporary.pose[key]]));
    if(isRecord(card.variable.clothing))card.variable.clothing=Object.fromEntries(CHARACTER_CLOTHING_LAYERS.filter((key)=>Object.hasOwn(card.variable.clothing,key)).map((key)=>[key,card.variable.clothing[key]]));
    if(isRecord(card.variable.residentLocation))card.variable.residentLocation=Object.fromEntries(['path','locationId','id','label','name'].filter((key)=>Object.hasOwn(card.variable.residentLocation,key)).map((key)=>[key,card.variable.residentLocation[key]]));
    if(!card.fixed?.name||typeof card.fixed.name!=='string'||!card.fixed.name.trim())throw new HttpError(422,'character_import_name_invalid','角色卡缺少姓名。');
    const meta=inspectFixedCardMetaLanguage(card);
    if(!meta.valid)throw new HttpError(422,'character_import_meta_language_invalid','来源说明必须放入独立的推定资料，不能写进角色卡正文。',{issues:meta.issues});

    const details=generatedDetails(card.variable,citations);
    delete card.fixed.firstMessage;
    for(const {field,value} of INLINE_CHARACTER_INITIAL_FIELDS)setAtPath(card,field,value);
    card.variable.possibilities=[];
    Object.assign(card.variable,details.result);
    card.variable.relationship={affection:0,trust:0,familiarity:0};
    card.sceneParticipation={mode:'local'};

    const field_evidence=Array.isArray(action.field_evidence)?structuredClone(action.field_evidence.filter(item=>item?.field!=='fixed.firstMessage')):[];
    const inferred_fields=Array.isArray(action.inferred_fields)?structuredClone(action.inferred_fields.filter(item=>item?.field!=='fixed.firstMessage')):[];

    const hasIntimacyClaim=(target)=>
      field_evidence.some((item)=>pathsOverlap(String(item?.field||''),target))||
      inferred_fields.some((item)=>pathsOverlap(String(item?.field||''),target));

    if(!isRecord(card.variable.intimacy))card.variable.intimacy={sexualStatus:'尚未建立相关记录',totalCount:0,partnerCounts:[]};
    const intimacy=card.variable.intimacy;
    const initialFields=INLINE_CHARACTER_INITIAL_FIELDS.map(({field,rationale})=>({field,rationale}));

    const intimacyDefaults=[
      {field:'variable.intimacy.sexualStatus',def:'尚未建立相关记录',rationale:'未提供既往亲密状态依据或推测，采用中性初始状态。'},
      {field:'variable.intimacy.totalCount',def:0,rationale:'未提供既往亲密次数依据或推测，采用初始零次。'},
      {field:'variable.intimacy.partnerCounts',def:[],rationale:'未提供既往伴侣记录依据或推测，采用初始空集合。'}
    ];
    for(const {field,def,rationale} of intimacyDefaults){
      const hasBacking=hasIntimacyClaim(field);
      if(!hasBacking){
        setAtPath(card,field,def);
        if(!initialFields.some((existing)=>pathsOverlap(existing.field,field))){
          initialFields.push({field,rationale});
        }
      }
    }
    for (const claim of details.claims) {
      const i=initialFields.findIndex(item=>item.field===claim.field);
      if(i>=0)initialFields.splice(i,1);
      const prior=field_evidence.findIndex(item=>item.field===claim.field);
      if(prior>=0)field_evidence.splice(prior,1);
      field_evidence.push(claim);
    }
    const initialPaths=new Set(initialFields.map((item)=>item.field));
    const citationsById=new Map(citations.map((item)=>[item.id,item]));
    const claimFields=new Set();
    const validateClaims=(claims,kind)=>{
      for(const claim of claims){
        const field=String(claim?.field||'');
        const ids=Array.isArray(claim?.citation_ids)?claim.citation_ids:[];
        const overlapsInitial=[...initialPaths].some((initialPath)=>initialPath===field||initialPath.startsWith(`${field}.`)||field.startsWith(`${initialPath}.`));
        if(!isControlledCharacterStatePath(field)||overlapsInitial||claimFields.has(field)||!hasMeaningfulValue(valueAtPath(card,field))
          ||!ids.length||ids.some((id)=>!citationsById.has(id))){
          throw new HttpError(422,kind==='inferred'?'character_import_inference_invalid':'character_import_evidence_invalid',`角色卡字段 ${field||'(空)'} 缺少有效来源或推定说明。`,{field_path:field||'$'});
        }
        if(kind==='inferred'&&(!isCreativeInferencePath(field)||typeof claim.rationale!=='string'||!claim.rationale.trim())){
          throw new HttpError(422,'character_import_inference_invalid',`字段 ${field} 不允许创作推定或缺少推定依据。`,{field_path:field});
        }
        claimFields.add(field);
      }
    };
    validateClaims(field_evidence,'evidence');
    validateClaims(inferred_fields,'inferred');
    for(const requiredPath of REQUIRED_PROFILE_PATHS){
      if (requiredPath === 'fixed.age') continue; // The exact-integer validator above is the age contract; it needs no provenance prose in the card.
      const aliases=requiredPath==='location.path'?['temporary.location','temporary.location.path']:[];
      const covered=claimFields.has(requiredPath)||initialPaths.has(requiredPath)
        ||aliases.some((field)=>claimFields.has(field)||initialPaths.has(field))
        ||[...claimFields,...initialPaths].some((field)=>requiredPath===field||requiredPath.startsWith(`${field}.`)||field.startsWith(`${requiredPath}.`));
      if(!covered)throw new HttpError(422,'character_import_evidence_missing',`角色卡字段 ${requiredPath} 没有原文依据、推定说明或受控初始状态。`,{field_path:requiredPath});
    }
    const completeness=inspectProfileCompleteness(card,{mode:'new_complete'});
    if(!completeness.valid)throw new HttpError(422,'generation_card_incomplete','完整角色卡仍缺少必需资料。',{diagnostics:completeness.issues.map(({path,code})=>({field_path:path,reason:code}))});

    const extra={};
    const sourceEvidence={};
    const citationRefs=new Map();
    for(const citation of citations){
      const coordinate={document_id:citation.document_id,document_revision:citation.document_revision,chapter_id:citation.chapter_id,chapter_index:citation.chapter_index,start:citation.start,end:citation.end};
      const id=`src_${createHash('sha256').update(canonicalJson(coordinate)).digest('hex').slice(0,24)}`;
      sourceEvidence[id]={id,coordinate};
      citationRefs.set(citation.id,id);
    }
    card.extra={...extra,chuanshu:{source_evidence:sourceEvidence,archive_assistant_provenance:{
      version:1,source_revision:sourceRevision,citations,
      field_evidence:field_evidence.map((item)=>({...item,evidence_refs:item.citation_ids.map((id)=>citationRefs.get(id))})),
      inferred_fields:inferred_fields.map((item)=>({...item,evidence_refs:item.citation_ids.map((id)=>citationRefs.get(id))})),
      initial_fields:initialFields
    }}};
    const profileValidation=validateCard(card);
    if(!profileValidation.valid)throw new HttpError(422,'character_import_card_invalid','规范化后的角色卡无效。',{diagnostics:profileValidation.diagnostics});
    const artifacts=await this.cards.listArtifacts(ownerId,story.document_id);
    return {card,citations,sourceRefs,field_evidence,inferred_fields,initialFields,artifacts};
  }

  async #assertAssistantInlineCharacterAvailable(ownerId,story,messageId,actionIndex,prepared){
    const name=normalizeCharacterName(prepared.card.fixed?.name||prepared.card.name);
    const characterId=String(prepared.card.id||'');
    const characters=Array.isArray(story.state.world.characters)?story.state.world.characters:[];
    if(characters.some((item)=>String(item.id||'')===characterId))throw new HttpError(409,'character_id_conflict','角色 ID 已在当前名册中；没有导入。');
    if(characters.some((item)=>normalizeCharacterName(item.fixed?.name||item.name)===name))throw new HttpError(409,'character_add_target_exists','当前存档名册已有同名角色；没有导入。');
    if(characters.length>=100)throw new HttpError(409,'character_limit','单个故事最多加入 100 名角色。');
    const logicalKey=`assistant-inline:${story.id}:${messageId}:${actionIndex}`;
    const ownAlias=prepared.artifacts.find((item)=>item.logical_key===logicalKey);
    if(ownAlias){
      if(canonicalJson(ownAlias.data)!==canonicalJson(prepared.card))throw new HttpError(409,'character_import_artifact_conflict','该助手操作编号已关联不同的作品角色卡。');
      return {logicalKey,ownAlias};
    }
    if(prepared.artifacts.some((item)=>String(item.data?.id||'')===characterId))throw new HttpError(409,'character_id_conflict','作品角色卡中已有相同 ID；没有导入。');
    if(prepared.artifacts.some((item)=>normalizeCharacterName(item.data?.fixed?.name||item.data?.name)===name))throw new HttpError(409,'character_import_name_conflict','作品卡目录已有同名角色；没有覆盖或重复导入。');
    return {logicalKey,ownAlias:null};
  }

  async #previewAssistantInlineCharacterCard(ownerId,story,message,metadata,action,actionIndex){
    if(action.type==='draft_character_card'){
      const actionId=`assistant:${story.id}:${message.id}:${actionIndex}`;
      const existing=await this.generations.getAssistantDraftCandidate(ownerId,actionId,assistantActionRequestHash(actionId,action));
      if(existing)return {story_id:story.id,action_type:action.type,candidate_id:existing.id,character:existing.data.character,source_refs:existing.data.citations,confirmation_required:false};
    }
    const prefixes=[`assistant:${story.id}:${message.id}:`,...(metadata.legacy_conversation_id&&metadata.legacy_message_id?[`assistant:${metadata.legacy_conversation_id}:${metadata.legacy_message_id}:`]:[])];
    const appliedIndices=new Set((story.state.world.messages||[]).map((item)=>String(item.assistant_action_id||'')).flatMap((receipt)=>{
      const prefix=prefixes.find((candidate)=>receipt.startsWith(candidate));const prior=prefix?Number(receipt.slice(prefix.length)):NaN;
      return Number.isSafeInteger(prior)&&prior>=0?[prior]:[];
    }));
    const expectedRevision=Number.isSafeInteger(metadata.apply_revision)?metadata.apply_revision+appliedIndices.size:NaN;
    if(metadata.actions_stale||metadata.legacy_imported||!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请重新预览或重新生成角色卡建议。',{expected_revision:expectedRevision,current_revision:story.revision});
    const prepared=await this.#prepareAssistantInlineCharacterCard(ownerId,story,action,message.id,actionIndex);
    const {logicalKey}=await this.#assertAssistantInlineCharacterAvailable(ownerId,story,message.id,actionIndex,prepared);
    const actionId=`assistant:${story.id}:${message.id}:${actionIndex}`;
    const previewId=`aic_${createHash('sha256').update(canonicalJson([actionId,story.current_revision_id,assistantActionRequestHash(actionId,action),prepared.citations])).digest('hex').slice(0,40)}`;
    return {
      story_id:story.id,message_id:message.id,action_index:actionIndex,action_type:action.type,
      base_revision:story.revision,preview_id:previewId,confirmation_required:true,undoable:false,
      artifact_logical_key:logicalKey,character:prepared.card,source_refs:prepared.sourceRefs,
      field_evidence:prepared.field_evidence,inferred_fields:prepared.inferred_fields,initial_fields:prepared.initialFields,
      changes:[{path:'world.characters',before:null,after:{id:prepared.card.id,name:prepared.card.fixed.name,present:true,sceneParticipation:{mode:'local'}}}]
    };
  }

  async #applyAssistantInlineCharacterCard(ownerId,story,message,metadata,action,actionIndex,actionId,expectedRevision,payload={}){
    if(!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请重新预览角色卡再导入。',{expected_revision:expectedRevision,current_revision:story.revision});
    const preview=await this.#previewAssistantInlineCharacterCard(ownerId,story,message,metadata,action,actionIndex);
    if(!payload.preview_id||payload.preview_id!==preview.preview_id||!Number.isSafeInteger(Number(payload.base_revision))||Number(payload.base_revision)!==story.revision){
      throw new HttpError(409,'character_import_preview_required','请先查看完整角色卡和来源预览，再确认导入。',{current_revision:story.revision});
    }
    const prepared=await this.#prepareAssistantInlineCharacterCard(ownerId,story,action,message.id,actionIndex);
    const {logicalKey,ownAlias}=await this.#assertAssistantInlineCharacterAvailable(ownerId,story,message.id,actionIndex,prepared);
    let artifact=ownAlias;
    if(!artifact){
      artifact=await this.cards.saveArtifact(ownerId,story.document_id,{logical_key:logicalKey,base_revision:0,status:'ready',data:prepared.card});
    }
    const actionHash=assistantActionRequestHash(actionId,action);
    let updated;
    try{
      updated=await this.stories.edit(ownerId,story.id,{base_revision:story.revision,target:'add_character',patch:{artifact_id:artifact.id,present:true,sceneParticipation:{mode:'local'}}},{
        actionId,actionSummary:action.summary,
        assistantReceipt:{requestId:actionId,requestHash:actionHash,operationType:'import_character_card',messageId:message.id,actionIndex}
      });
    }catch(error){
      if(error.status===409){
        const raced=await assistantActionReceiptAfterRace(this.archiveCommands,ownerId,story.id,actionId,actionHash);
        if(raced)return {story:await this.stories.get(ownerId,story.id),applied:true,already_applied:true,action_index:actionIndex,artifact_id:artifact.id,receipt:raced};
      }
      throw error;
    }
    const receipt=this.archiveCommands?await this.archiveCommands.getCommandReceipt(ownerId,story.id,actionId):null;
    return {story:updated,applied:true,already_applied:Boolean(receipt&&receipt.revision_id!==updated.current_revision_id),action_index:actionIndex,artifact_id:artifact.id,character_id:String(prepared.card.id),receipt};
  }

  async applyArchiveAction(ownerId,conversationId,messageId,index,storyId){
    const conversation=await this.getConversation(ownerId,conversationId);
    if(conversation.archived)throw new HttpError(409,'conversation_archived','归档对话只读，不能应用修改。');
    const row=await this.db.get('SELECT * FROM chat_messages WHERE id=? AND owner_id=? AND conversation_id=? AND role=\'assistant\'',[messageId,ownerId,conversationId]);
    if(!row)throw new HttpError(404,'assistant_message_not_found','助手消息不存在。');
    let metadata;try{metadata=JSON.parse(row.metadata_json||'{}');}catch{metadata={};}
    if(metadata.mode!=='archive_assistant'||metadata.story_id!==storyId||!Array.isArray(metadata.actions))throw new HttpError(422,'archive_action_invalid','此消息没有属于当前故事的修改建议。');
    const actionIndex=Number(index);
    if(!Number.isSafeInteger(actionIndex)||actionIndex<0||actionIndex>=metadata.actions.length)throw new HttpError(404,'archive_action_not_found','修改建议不存在。');
    const story=await this.stories.get(ownerId,storyId);
    if(story.workspace_id!==conversation.workspace_id)throw new HttpError(403,'story_assistant_scope_mismatch','故事不属于当前工作区。');
    const actionId=`assistant:${conversationId}:${messageId}:${actionIndex}`;
    const action=metadata.actions[actionIndex];
    const actionHash=assistantActionRequestHash(actionId,action);
    if(action.type==='draft_character_card')throw new HttpError(409,'story_assistant_required','请在当前故事的互动助手中预览并加入角色候选。');
    if((metadata.undone_actions||[]).includes(actionIndex)){
      const receipt=await assistantActionReceiptAfterRace(this.archiveCommands,ownerId,storyId,actionId,actionHash);
      return {story,applied:false,already_applied:true,action_index:actionIndex,...(receipt?{receipt}:{})};
    }
    if(this.archiveCommands){
      let priorReceipt=null;
      try{priorReceipt=await this.archiveCommands.getCommandReceipt(ownerId,storyId,actionId);}catch(error){if(error.status!==404)throw error;}
      if(priorReceipt){
        const sameAction=action.type==='authoring_commands'
          ? JSON.stringify(priorReceipt.command_ids||[])===JSON.stringify(action.commands.map((command)=>command.id))
          : priorReceipt.request_hash===actionHash;
        if(!sameAction)throw new HttpError(409,'assistant_action_request_conflict','该助手操作编号已用于不同的修改内容。');
        return {story:await this.stories.get(ownerId,storyId),applied:priorReceipt.status!=='undone',already_applied:true,action_index:actionIndex,receipt:priorReceipt};
      }
    }
    if((metadata.applied_actions||[]).includes(actionIndex)||(story.state.world.messages||[]).some((item)=>item.assistant_action_id===actionId)){
      let receipt=null;
      if(this.archiveCommands)try{receipt=await this.archiveCommands.getCommandReceipt(ownerId,storyId,actionId);}catch(error){if(error.status!==404)throw error;}
      return {story:await this.stories.get(ownerId,storyId),applied:true,already_applied:true,action_index:actionIndex,...(receipt?{receipt}:{})};
    }
    const expectedRevision=Number.isSafeInteger(metadata.apply_revision)?metadata.apply_revision:metadata.story_revision;
    if(story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请刷新故事后重新生成建议。',{expected_revision:expectedRevision,current_revision:story.revision});
    if(action.type==='authoring_commands'){
      if(!this.archiveCommands)throw new HttpError(503,'archive_authoring_unavailable','助手作者命令服务暂不可用。');
      assertSafeAssistantAuthoringAction(action,story);
      const applied=await this.archiveCommands.applyCommands(ownerId,storyId,{request_id:actionId,base_revision:story.revision,commands:action.commands},{assistantActionId:actionId,actionSummary:action.summary});
      metadata.apply_revision=applied.story.revision;
      metadata.applied_actions=[...new Set([...(metadata.applied_actions||[]),actionIndex])];
      metadata.actions_applied_at={...(metadata.actions_applied_at||{}),[actionIndex]:now()};
      await this.db.run('UPDATE chat_messages SET metadata_json=? WHERE id=? AND owner_id=?',[JSON.stringify(metadata),messageId,ownerId]);
      return {story:applied.story,applied:true,already_applied:Boolean(applied.receipt?.already_applied),action_index:actionIndex,receipt:applied.receipt};
    }
    const receiptSpec=assistantEditReceiptSpec(action,story);
    if(!receiptSpec)throw new HttpError(409,'assistant_action_preview_only','此建议目标不够明确或影响范围较大，只能预览；请拆成一个明确的普通字段修改。');
    throwIfAssistantCharacterRemovalBlocked(receiptSpec);
    let target,patch,characterId='';
    if(action.type==='edit_player'){target='player';patch=action.patch;}
    else if(action.type==='edit_character'){target='character';patch=action.patch;characterId=action.character_id;}
    else if(action.type==='remove_character'){target='remove_character';patch={};characterId=action.character_id;}
    else if(action.type==='edit_world'){target='world';patch=action.patch;}
    else if(action.type==='set_numeric_value'){target='numeric';patch={scope:action.scope,path:action.path,value:action.value,...(action.character_id?{character_id:action.character_id}:{})};}
    else if(action.type==='create_temporary_npc'){target='temporary_npc';patch={op:'create',...action.character};}
    else if(action.type==='dismiss_temporary_npc'){target='temporary_npc';patch={op:'dismiss'};characterId=action.character_id;}
    else if(action.type==='append_world_item'){
      const current=story.state.world[action.bucket];
      if(action.bucket==='decisionCards'){
        let card;
        try{card=normalizeDecisionCard(action.item,{idFactory:()=>`assistant_${messageId}_${actionIndex}`});}
        catch(error){throw new HttpError(422,'decision_card_invalid',error.message||'规则卡建议无效。');}
        const isMap=current!=null&&typeof current==='object'&&!Array.isArray(current);
        if(current!=null&&!Array.isArray(current)&&!isMap)throw new HttpError(409,'archive_item_collection_invalid','当前故事资料结构与建议不匹配，请重新生成建议。');
        const entries=isMap?Object.entries(current):Array.from(current||[],(item,index)=>[String(index),item]);
        if(entries.length>=50)throw new HttpError(409,'decision_card_limit_reached','一个故事最多保存 50 张规则卡。');
        const prior=entries.some(([key,item])=>String(key)===card.id||String(item?.id||'')===card.id);
        if(prior)throw new HttpError(409,'decision_card_id_conflict','该规则卡 ID 已存在，请重新生成建议。');
        patch={[action.bucket]:isMap?{...structuredClone(current),[card.id]:card}:[...(current||[]),card]};
      }else {
        if(current!=null&&!Array.isArray(current))throw new HttpError(409,'archive_item_collection_invalid','当前故事资料结构与建议不匹配，请重新生成建议。');
        patch={[action.bucket]:[...(current||[]),action.item]};
      }
      target='world';
    }else throw new HttpError(422,'archive_action_invalid','修改建议类型不受支持。');
    if(target!==receiptSpec.target||canonicalJson(patch)!==canonicalJson(receiptSpec.patch))throw new HttpError(409,'assistant_action_preview_only','该建议与可撤销的单项修改契约不匹配，只能预览。');
    const nextMetadata={
      ...metadata,
      apply_revision:story.revision+1,
      applied_actions:[...new Set([...(metadata.applied_actions||[]),actionIndex])],
      actions_applied_at:{...(metadata.actions_applied_at||{}),[actionIndex]:now()},
    };
    let updated;
    try{
      updated=await this.stories.edit(ownerId,storyId,{base_revision:story.revision,target,character_id:characterId,patch},{
        actionId,actionSummary:action.summary,
        assistantReceipt:{requestId:actionId,requestHash:actionHash,operationType:action.type,messageId,actionIndex,changes:receiptSpec.changes,statements:[{
          sql:'UPDATE chat_messages SET metadata_json=? WHERE id=? AND owner_id=? AND conversation_id=? AND metadata_json=?',
          params:[JSON.stringify(nextMetadata),messageId,ownerId,conversationId,row.metadata_json],
          expectChanges:1,
        }]},
      });
    }catch(error){
      if(error.status===409){
        const raced=await assistantActionReceiptAfterRace(this.archiveCommands,ownerId,storyId,actionId,actionHash);
        if(raced)return {story:await this.stories.get(ownerId,storyId),applied:true,already_applied:true,action_index:actionIndex,receipt:raced};
      }
      throw error;
    }
    const receipt=this.archiveCommands?await this.archiveCommands.getCommandReceipt(ownerId,storyId,actionId):null;
    return {story:updated,applied:true,already_applied:Boolean(receipt&&receipt.revision_id!==updated.current_revision_id),action_index:actionIndex,receipt};
  }

  async applyStoryAssistantAction(ownerId,storyId,messageId,index,payload={}){
    const story=await this.stories.get(ownerId,storyId);
    const message=(story.state.world.messages||[]).find((item)=>item.id===messageId&&item.type==='assistant_response'&&item.role==='assistant');
    if(!message)throw new HttpError(404,'assistant_message_not_found','故事助手消息不存在。');
    const metadata=message.metadata&&typeof message.metadata==='object'?message.metadata:{};
    if(metadata.story_id!==storyId||!Array.isArray(metadata.actions))throw new HttpError(422,'archive_action_invalid','此消息没有属于当前故事的修改建议。');
    const actionIndex=Number(index);
    if(!Number.isSafeInteger(actionIndex)||actionIndex<0||actionIndex>=metadata.actions.length)throw new HttpError(404,'archive_action_not_found','修改建议不存在。');
    const actionId=`assistant:${storyId}:${messageId}:${actionIndex}`;
    const legacyActionId=metadata.legacy_conversation_id&&metadata.legacy_message_id?`assistant:${metadata.legacy_conversation_id}:${metadata.legacy_message_id}:${actionIndex}`:'';
    const action=metadata.actions[actionIndex];
    const actionHash=assistantActionRequestHash(actionId,action);
    if(action.type==='prepare_chapter_overview')throw new HttpError(410,'chapter_preparation_retired','旧章节任务已停用。');
    if(action.type==='draft_character_card'){
      const prior=await this.generations.getAssistantDraftCandidate(ownerId,actionId,actionHash);
      if(prior)return {story,applied:false,candidate_id:prior.id,already_saved:true};
      const preview=await this.#previewAssistantInlineCharacterCard(ownerId,story,message,metadata,action,actionIndex);
      if(payload.preview_id!==preview.preview_id||payload.base_revision!==preview.base_revision)throw new HttpError(409,'character_import_preview_required','请先核对角色卡，再确认加入候选。');
      const prepared=await this.#prepareAssistantInlineCharacterCard(ownerId,story,action,message.id,actionIndex);
      await this.#assertAssistantInlineCharacterAvailable(ownerId,story,message.id,actionIndex,prepared);
      const candidate=await this.generations.saveAssistantDraftCandidate(ownerId,{story,actionId,actionHash,prepared});
      return {story,applied:false,candidate_id:candidate.id,already_saved:false};
    }
    if((metadata.undone_actions||[]).includes(actionIndex)){
      const receipt=await assistantActionReceiptAfterRace(this.archiveCommands,ownerId,storyId,actionId,actionHash);
      return {story,applied:false,already_applied:true,action_index:actionIndex,...(receipt?{receipt}:{})};
    }
    if(this.archiveCommands){
      let priorReceipt=null;
      try{priorReceipt=await this.archiveCommands.getCommandReceipt(ownerId,storyId,actionId);}catch(error){if(error.status!==404)throw error;}
      if(priorReceipt){
        const sameAction=action.type==='authoring_commands'
          ? JSON.stringify(priorReceipt.command_ids||[])===JSON.stringify(action.commands.map((command)=>command.id))
          : priorReceipt.request_hash===actionHash;
        if(!sameAction)throw new HttpError(409,'assistant_action_request_conflict','该助手操作编号已用于不同的修改内容。');
        return {story:await this.stories.get(ownerId,storyId),applied:priorReceipt.status!=='undone',already_applied:true,action_index:actionIndex,receipt:priorReceipt};
      }
    }
    if((story.state.world.messages||[]).some((item)=>item.assistant_action_id===actionId||legacyActionId&&item.assistant_action_id===legacyActionId))return {story:await this.stories.get(ownerId,storyId),applied:true,already_applied:true,action_index:actionIndex};
    const prefixes=[`assistant:${storyId}:${messageId}:`,...(metadata.legacy_conversation_id&&metadata.legacy_message_id?[`assistant:${metadata.legacy_conversation_id}:${metadata.legacy_message_id}:`]:[])];
    const appliedIndices=new Set((story.state.world.messages||[]).map((item)=>String(item.assistant_action_id||'')).flatMap((receipt)=>{
      const prefix=prefixes.find((candidate)=>receipt.startsWith(candidate));
      const index=prefix?Number(receipt.slice(prefix.length)):NaN;
      return Number.isSafeInteger(index)&&index>=0?[index]:[];
    }));
    const expectedRevision=Number.isSafeInteger(metadata.apply_revision)?metadata.apply_revision+appliedIndices.size:NaN;
    if(action.type==='import_character_card')return this.#applyAssistantInlineCharacterCard(ownerId,story,message,metadata,action,actionIndex,actionId,expectedRevision,payload);
    if(action.type==='generate_character_cards'){
      if(payload?.candidate_id&&action.intent==='refresh')return this.#applyAssistantRefreshCandidate(ownerId,storyId,story,message,metadata,action,actionIndex,actionId,expectedRevision,payload);
      return this.#queueAssistantCharacterGeneration(ownerId,story,metadata,message,action,actionIndex,actionId,expectedRevision,payload);
    }
    if(metadata.actions_stale||metadata.legacy_imported||!Number.isSafeInteger(expectedRevision)||story.revision!==expectedRevision)throw new HttpError(409,'archive_action_stale','故事状态已变化；请刷新故事后重新生成建议。',{expected_revision:expectedRevision,current_revision:story.revision});
    if(action.type==='authoring_commands'){
      if(!this.archiveCommands)throw new HttpError(503,'archive_authoring_unavailable','助手作者命令服务暂不可用。');
      assertSafeAssistantAuthoringAction(action,story);
      const applied=await this.archiveCommands.applyCommands(ownerId,storyId,{request_id:actionId,base_revision:story.revision,commands:action.commands},{assistantActionId:actionId,actionSummary:action.summary});
      return {story:applied.story,applied:true,already_applied:Boolean(applied.receipt?.already_applied),action_index:actionIndex,receipt:applied.receipt};
    }
    const receiptSpec=assistantEditReceiptSpec(action,story);
    if(!receiptSpec)throw new HttpError(409,'assistant_action_preview_only','此建议目标不够明确或影响范围较大，只能预览；请拆成一个明确的普通字段修改。');
    throwIfAssistantCharacterRemovalBlocked(receiptSpec);
    let target,patch,characterId='';
    if(action.type==='edit_player'){target='player';patch=action.patch;}
    else if(action.type==='edit_character'){target='character';patch=action.patch;characterId=action.character_id;}
    else if(action.type==='remove_character'){target='remove_character';patch={};characterId=action.character_id;}
    else if(action.type==='edit_world'){target='world';patch=action.patch;}
    else if(action.type==='set_numeric_value'){target='numeric';patch={scope:action.scope,path:action.path,value:action.value,...(action.character_id?{character_id:action.character_id}:{})};}
    else if(action.type==='create_temporary_npc'){target='temporary_npc';patch={op:'create',...action.character};}
    else if(action.type==='dismiss_temporary_npc'){target='temporary_npc';patch={op:'dismiss'};characterId=action.character_id;}
    else if(action.type==='append_world_item'){
      const current=story.state.world[action.bucket];
      target='world';
      if(action.bucket==='decisionCards'){
        let card;
        try{card=normalizeDecisionCard(action.item,{idFactory:()=>`assistant_${storyId}_${messageId}_${actionIndex}`});}
        catch(error){throw new HttpError(422,'decision_card_invalid',error.message||'规则卡建议无效。');}
        const isMap=current!=null&&typeof current==='object'&&!Array.isArray(current);
        if(current!=null&&!Array.isArray(current)&&!isMap)throw new HttpError(409,'archive_item_collection_invalid','当前故事资料结构与建议不匹配，请重新生成建议。');
        const entries=isMap?Object.entries(current):Array.from(current||[],(item,index)=>[String(index),item]);
        if(entries.length>=50)throw new HttpError(409,'decision_card_limit_reached','一个故事最多保存 50 张规则卡。');
        if(entries.some(([key,item])=>String(key)===card.id||String(item?.id||'')===card.id))throw new HttpError(409,'decision_card_id_conflict','该规则卡 ID 已存在，请重新生成建议。');
        patch={[action.bucket]:isMap?{...structuredClone(current),[card.id]:card}:[...(current||[]),card]};
      }else {
        if(current!=null&&!Array.isArray(current))throw new HttpError(409,'archive_item_collection_invalid','当前故事资料结构与建议不匹配，请重新生成建议。');
        patch={[action.bucket]:[...(current||[]),action.item]};
      }
    }else throw new HttpError(422,'archive_action_invalid','修改建议类型不受支持。');
    if(target!==receiptSpec.target||canonicalJson(patch)!==canonicalJson(receiptSpec.patch))throw new HttpError(409,'assistant_action_preview_only','该建议与可撤销的单项修改契约不匹配，只能预览。');
    let updated;
    try{
      updated=await this.stories.edit(ownerId,storyId,{base_revision:story.revision,target,character_id:characterId,patch},{
        actionId,actionSummary:action.summary,
        assistantReceipt:{requestId:actionId,requestHash:actionHash,operationType:action.type,messageId,actionIndex,changes:receiptSpec.changes},
      });
    }catch(error){
      if(error.status===409){
        const raced=await assistantActionReceiptAfterRace(this.archiveCommands,ownerId,storyId,actionId,actionHash);
        if(raced)return {story:await this.stories.get(ownerId,storyId),applied:true,already_applied:true,action_index:actionIndex,receipt:raced};
      }
      throw error;
    }
    const receipt=this.archiveCommands?await this.archiveCommands.getCommandReceipt(ownerId,storyId,actionId):null;
    return {story:updated,applied:true,already_applied:Boolean(receipt&&receipt.revision_id!==updated.current_revision_id),action_index:actionIndex,receipt};
  }

  async retrieve(ownerId,workspaceId,query,documentId='',limit=8,sourceRevision='') {
    const allowed = await this.db.all('SELECT d.id,d.source_revision FROM documents d JOIN workspace_documents wd ON wd.document_id=d.id WHERE d.owner_id=? AND wd.workspace_id=?', [ownerId,workspaceId]);
    const docs = allowed.filter((row)=>!documentId||row.id===documentId);
    if (!docs.length) return [];
    const queryTerms = termsOf(query);
    if (!queryTerms.length) return [];
    const chunkRows = await this.db.all(`SELECT dc.*,d.title AS document_title,c.title AS source_chapter_title FROM document_chunks dc
      JOIN documents d ON d.id=dc.document_id JOIN workspace_documents wd ON wd.document_id=d.id
      JOIN chapters c ON c.document_id=dc.document_id AND c.source_revision=dc.source_revision AND c.chapter_index=dc.chapter_index
      WHERE d.owner_id=? AND wd.workspace_id=? ${documentId?'AND d.id=?':''} ${sourceRevision?'AND dc.source_revision=?':'AND dc.source_revision=d.source_revision'}`, [...(documentId?[ownerId,workspaceId,documentId]:[ownerId,workspaceId]),...(sourceRevision?[sourceRevision]:[])]);


    const docFreq=new Map(), matched=[];
    let totalLength=0;
    for (const [i,row] of chunkRows.entries()) {
      if (i && i%128===0) await new Promise(resolve=>setImmediate(resolve));
      const key=row.source_revision+'|'+row.id;
      const cached=this.#termLengths.get(key);
      if (cached!==undefined && queryTerms.length<=24) {
        const lower=row.text.toLowerCase();
        if (!queryTerms.some(term=>lower.includes(term))) {
          totalLength+=cached;
          continue;
        }
      }
      // termsOf is already distinct. Each term present has tf=1.
      const terms=new Set(termsOf(row.text));
      const length=terms.size;
      totalLength+=length;
      if (this.#termLengths.size>=30000) this.#termLengths.delete(this.#termLengths.keys().next().value);
      this.#termLengths.set(key,length);
      const present=queryTerms.filter(term=>terms.has(term));
      if (!present.length) continue;
      matched.push({present,length,row});
      for (const term of present) docFreq.set(term,(docFreq.get(term)||0)+1);
    }
    const avgLength=chunkRows.length?totalLength/chunkRows.length:1;
    const scored=[];
    for (const {present,length,row} of matched) {
      let score=0;
      for (const term of present) {
        const tf=1;

        const df=docFreq.get(term)||0;
        const idf=Math.log(1+(chunkRows.length-df+0.5)/(df+0.5));
        score+=idf*(tf*2.2)/(tf+1.2*(0.25+0.75*length/avgLength));
      }
      if (score>0) scored.push({score,row});
    }
    scored.sort((a,b)=>b.score-a.score||a.row.chapter_index-b.row.chapter_index||a.row.chunk_index-b.row.chunk_index);
    return scored.slice(0,Math.max(1,Math.min(20,limit))).map(({score,row})=>({
      evidence_id:`chunk:${row.id}`,document_id:row.document_id,document_revision:row.source_revision,
      document_title:row.document_title,chapter_id:row.chapter_id,
      chapter_index:row.chapter_index,chapter_title:row.source_chapter_title||`第 ${row.chapter_index+1} 章`,
      start:row.offset_start,end:row.offset_end,offset_basis:row.offset_basis,text:row.text,score
    }));
  }

  async summary(ownerId) {
    const rows=await this.db.all('SELECT purpose,provider,model,usage_json FROM usage_records WHERE owner_id=? ORDER BY created_at DESC LIMIT 1000',[ownerId]);
    const result={records:rows.length,input_tokens:0,output_tokens:0,total_tokens:0,cached_tokens:0,input_unknown_records:0,output_unknown_records:0,total_unknown_records:0,cache_known_records:0,cache_unknown_records:0,cache_hit_available:false,cache_rate_available:false,cache_hit_rate:null,estimated_records:0,in_progress_records:0,unsettled_records:0,models:{}};
    let inputKnown=0,outputKnown=0,totalKnown=0;
    for(const row of rows){
      const usage=JSON.parse(row.usage_json);
      if(Number.isFinite(usage.input_tokens)){result.input_tokens+=usage.input_tokens;inputKnown+=1;}else result.input_unknown_records+=1;
      if(Number.isFinite(usage.output_tokens)){result.output_tokens+=usage.output_tokens;outputKnown+=1;}else result.output_unknown_records+=1;
      if(Number.isFinite(usage.total_tokens)){result.total_tokens+=usage.total_tokens;totalKnown+=1;}else result.total_unknown_records+=1;
      const cacheKnown=Number(usage.cache_known_records)|| (usage.cache_hit_available?1:0);
      const cacheUnknown=Number(usage.cache_unknown_records)|| (usage.cache_hit_available?0:1);
      result.cache_known_records+=cacheKnown;
      result.cache_unknown_records+=cacheUnknown;
      if(usage.cache_hit_available&&Number.isFinite(usage.cached_tokens))result.cached_tokens+=usage.cached_tokens;
      if(usage.estimated)result.estimated_records+=1;
      if(usage.settlement_status==='in_progress')result.in_progress_records+=1;
      if(usage.settlement_status==='unsettled')result.unsettled_records+=1;
      const key=`${row.provider}:${row.model}:${row.purpose}`;
      result.models[key]=(result.models[key]||0)+1;
    }
    result.input_tokens=inputKnown?result.input_tokens:null;
    result.output_tokens=outputKnown?result.output_tokens:null;
    result.total_tokens=totalKnown?result.total_tokens:null;
    result.input_complete=result.input_unknown_records===0;
    result.output_complete=result.output_unknown_records===0;
    result.total_complete=result.total_unknown_records===0;
    result.cache_hit_available=result.cache_known_records>0&&result.cache_unknown_records===0;
    result.cache_rate_available=result.cache_hit_available&&result.input_unknown_records===0&&Number.isFinite(result.input_tokens)&&result.input_tokens>0&&result.cached_tokens<=result.input_tokens;
    if(!result.cache_known_records)result.cached_tokens=null;
    if(result.cache_rate_available)result.cache_hit_rate=Number((result.cached_tokens/result.input_tokens).toFixed(6));
    return result;
  }
}
