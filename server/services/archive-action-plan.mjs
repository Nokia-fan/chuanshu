import { randomUUID } from 'node:crypto';
import { normalizeDecisionCard } from '../../shared/domain/decision-card-contract.mjs';
import { inspectFixedCardMetaLanguage, isCreativeInferencePath } from '../../shared/domain/character-profile-contract.mjs';
import { toGroupedCard, validateCard } from '../../shared/domain/card-adapter.mjs';
import { isControlledCharacterStatePath } from '../../shared/domain/character-state-schema.mjs';

const MAX_REPLY_CHARS = 20000;
const MAX_ACTIONS = 8;
const MAX_ACTION_BYTES = 2 * 1024 * 1024;
const ITEM_BUCKETS = new Set(['records','memories','worldbook','skills','decisionCards']);
const AUTHORING_COMMAND_TYPES = new Set(['decision_card','worldbook','skill','event','record','memory','schedule','message','world_profile','player_profile','spatial_link']);

function normalizeGenerateCharacterCardsAction(action, summary) {
  const allowed = new Set(['type','summary','intent','target_names','target_character_id','selected_chapter_indices','candidate_limit','input_budget']);
  if (Object.keys(action).some((key) => !allowed.has(key))) throw new Error('generate_character_cards 含有不支持的字段。');
  if (!['add','refresh'].includes(action.intent)) throw new Error('generate_character_cards.intent 无效。');
  if (!Array.isArray(action.target_names) || action.target_names.length < 1 || action.target_names.length > 5) throw new Error('generate_character_cards.target_names 必须包含 1 到 5 个名称。');
  const target_names = [...new Set(action.target_names.map((name) => {
    if (typeof name !== 'string') throw new Error('target_names 中的名称必须是字符串。');
    return text(name, 'target name', 120, true);
  }))];
  if (action.intent === 'refresh') {
    if (target_names.length !== 1) throw new Error('refresh 只能指定一个目标名称。');
    if (typeof action.target_character_id !== 'string') throw new Error('refresh 必须填写 target_character_id。');
  } else if (Object.hasOwn(action, 'target_character_id')) throw new Error('add 不能填写 target_character_id。');
  const normalized = {
    type: action.type,
    summary,
    intent: action.intent,
    target_names,
  };
  if (action.intent === 'refresh') normalized.target_character_id = text(action.target_character_id, 'target_character_id', 160, true);
  if (action.selected_chapter_indices !== undefined) {
    if (!Array.isArray(action.selected_chapter_indices) || action.selected_chapter_indices.length > 24) throw new Error('selected_chapter_indices 必须是最多 24 项的数组。');
    if (action.selected_chapter_indices.some((index) => !Number.isSafeInteger(index) || index < 0)) throw new Error('selected_chapter_indices 必须是非负安全整数。');
    normalized.selected_chapter_indices = [...new Set(action.selected_chapter_indices)];
  }
  for (const [key, fallback, minimum, maximum] of [
    ['candidate_limit', 1, 1, 5],
    ['input_budget', 12000, 1, 100000],
  ]) {
    const value = action[key] === undefined ? fallback : action[key];
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${key} 必须是 ${minimum} 到 ${maximum} 的安全整数。`);
    normalized[key] = value;
  }
  return normalized;
}

export function normalizeAssistantCharacterGenerationToolArguments(input) {
  const args = object(input, 'generate_character_cards');
  const summary = typeof args.summary === 'string' && args.summary.trim()
    ? args.summary.trim()
    : args.intent === 'refresh' ? '刷新角色卡' : '生成角色卡';
  return normalizeGenerateCharacterCardsAction({ type: 'generate_character_cards', ...args, summary }, summary);
}

function normalizeRemoveCharacterAction(action, summary) {
  const allowed = new Set(['type', 'summary', 'character_id']);
  if (Object.keys(action).some((key) => !allowed.has(key))) throw new Error('remove_character 含有不支持的字段。');
  return {
    type: action.type,
    summary,
    character_id: text(action.character_id, 'character_id', 160, true),
  };
}

function hasForbiddenNestedKey(value, depth = 0) {
  if (depth > 32) return true;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenNestedKey(item, depth + 1));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, item]) => ['__proto__', 'prototype', 'constructor'].includes(key) || hasForbiddenNestedKey(item, depth + 1));
}

function normalizeInlineCharacterImportAction(action, summary) {
  const allowed = new Set(['type', 'summary', 'character', 'citations', 'field_evidence', 'inferred_fields']);
  if (Object.keys(action).some((key) => !allowed.has(key))) throw new Error('import_character_card 含有不支持的字段。');
  if (hasForbiddenNestedKey(action)) throw new Error('import_character_card 包含受保护字段。');
  const rawCard = object(action.character, 'character');
  if (!['fixed', 'temporary', 'variable'].every((key) => rawCard[key] && typeof rawCard[key] === 'object' && !Array.isArray(rawCard[key]))) {
    throw new Error('character 必须包含 fixed、temporary、variable 三组完整资料。');
  }
  const converted = toGroupedCard(rawCard, { idFactory: () => randomUUID() });
  if (!converted.success || !validateCard(converted.payload).valid) throw new Error('character 不符合完整 grouped 角色卡结构。');
  const card = converted.payload;
  if (!card.id) card.id = randomUUID();
  const meta = inspectFixedCardMetaLanguage(card);
  if (!meta.valid) throw new Error('character 固定资料不得混入“推断”等来源说明；请放入 inferred_fields。');

  const citations = Array.isArray(action.citations) ? action.citations : [];
  const ids = new Set();
  const normalizedCitations = [];
  for (const citation of citations.slice(0, 12)) {
    if (!citation || typeof citation !== 'object') continue;
    if (Object.keys(citation).some((key) => key !== 'id')) throw new Error('citation 只能引用已核验的 id，不能自行提供原文坐标。');
    const id = typeof citation.id === 'string' ? citation.id.trim() : '';
    if (/^[ET]\d+$/u.test(id) && !ids.has(id)) {
      ids.add(id);
      normalizedCitations.push({ id });
    }
  }
  const normalizeClaims = (input, kind) => {
    if (input == null || !Array.isArray(input)) return [];
    const seen = new Set();
    const result = [];
    for (const item of input.slice(0, 100)) {
      if (!item || typeof item !== 'object') continue;
      const field = typeof item.field === 'string' ? item.field.trim() : '';
      if (!isControlledCharacterStatePath(field) || seen.has(field)) continue;
      if (kind === 'inferred_fields' && !isCreativeInferencePath(field)) throw new Error(`${kind} 字段不允许创作推定。`);
      seen.add(field);
      const rationale = kind === 'inferred_fields' ? (typeof item.rationale === 'string' && item.rationale.trim() ? item.rationale.trim().slice(0, 1000) : '合理创作补全') : undefined;
      const rawCitations = Array.isArray(item.citation_ids) ? item.citation_ids : [];
      const citation_ids = rawCitations.filter((id) => typeof id === 'string' && ids.has(id)).slice(0, 12);
      result.push({ field, ...(rationale ? { rationale } : {}), citation_ids: [...new Set(citation_ids)] });
    }
    return result;
  };
  return {
    type: action.type,
    summary,
    character: card,
    citations: normalizedCitations,
    field_evidence: normalizeClaims(action.field_evidence, 'field_evidence'),
    inferred_fields: normalizeClaims(action.inferred_fields, 'inferred_fields')
  };
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象。`);
  return value;
}

function text(value, label, max = 4000, required = false) {
  const result = String(value ?? '').trim();
  if ((required && !result) || result.length > max) throw new Error(`${label} 无效。`);
  return result;
}

function characterProfileText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 必须是非空文本。`);
  return value.trim();
}

function location(value) {
  if (value == null) return undefined;
  const input = object(value, 'location');
  const path = Array.isArray(input.path) ? input.path.map((part) => text(part, '地点', 120, true)).slice(0, 12) : [];
  if (!path.length) throw new Error('地点至少需要一个路径段。');
  return { path };
}

function normalizePatch(input, allowed, label) {
  const patch = object(input, `${label}.patch`);
  if (Object.keys(patch).some((key) => !allowed.has(key))) throw new Error(`${label}.patch 含有不支持的字段。`);
  return structuredClone(patch);
}

function normalizeAction(input) {
  const action = object(input, 'action');
  const summary = text(action.summary, 'action.summary', 500, true);
  if (action.type === 'generate_character_cards') return normalizeGenerateCharacterCardsAction(action, summary);
  if (['import_character_card','draft_character_card'].includes(action.type)) return normalizeInlineCharacterImportAction(action, summary);
  if (action.type === 'remove_character') return normalizeRemoveCharacterAction(action, summary);
  if (action.type === 'set_numeric_value') {
    const scope = text(action.scope, 'scope', 20, true);
    if (!['player','character','world'].includes(scope)) throw new Error('数值修改范围无效。');
    if (typeof action.value !== 'number' || !Number.isFinite(action.value) || Math.abs(action.value) > 1_000_000_000_000) throw new Error('value 必须是有限且绝对值不超过 1e12 的数字。');
    if (!Array.isArray(action.path) || action.path.length < 1 || action.path.length > 12) throw new Error('path 必须是 1 到 12 段的字段路径。');
    const path = action.path.map((part) => text(part, 'path segment', 120, true));
    if (path.some((part) => ['__proto__','prototype','constructor'].includes(part))) throw new Error('path 包含受保护字段。');
    if (scope === 'character') return { type: action.type, summary, scope, character_id: text(action.character_id, 'character_id', 160, true), path, value: action.value };
    if (action.character_id != null) throw new Error('player/world 数值修改不能填写 character_id。');
    return { type: action.type, summary, scope, path, value: action.value };
  }
  if (action.type === 'edit_player') {
    const patch = normalizePatch(action.patch, new Set(['name','role','background','behavior','pose','location']), action.type);
    for (const key of ['name','role','background','behavior']) if (key in patch) patch[key] = text(patch[key], key, key === 'background' ? 2000 : 1000);
    if ('pose' in patch) {
      const pose = normalizePatch(patch.pose, new Set(['upper','lower']), 'pose');
      for (const key of Object.keys(pose)) pose[key] = text(pose[key], `pose.${key}`, 500);
      patch.pose = pose;
    }
    if ('location' in patch) patch.location = location(patch.location);
    return { type: action.type, summary, patch };
  }
  if (action.type === 'edit_character') {
    const patch = normalizePatch(action.patch, new Set(['fixed','temporary','variable','location','present']), action.type);
    if ('fixed' in patch) {
      const fixed = normalizePatch(patch.fixed, new Set(['name','gender','role','description','background','firstMessage','age','mbti','personalityKeywords','identityKeywords','hairColor','appearance','body']), 'fixed');
      if (Object.keys(fixed).length !== 1) throw new Error('固定角色资料建议每次只能修改一个字段。');
      for (const [key, value] of Object.entries(fixed)) {
        if (key === 'personalityKeywords' || key === 'identityKeywords') {
          if (!Array.isArray(value) || value.length < 1 || value.some((item) => typeof item !== 'string' || !item.trim())) throw new Error(`${key} 必须是至少一项的非空文本列表。`);
          fixed[key] = value.map((item) => item.trim());
        } else {
          fixed[key] = characterProfileText(value, `fixed.${key}`);
        }
      }
      if (!inspectFixedCardMetaLanguage({ fixed }).valid) throw new Error('固定角色资料只写角色内容，来源说明请放在独立元数据中。');
      patch.fixed = fixed;
    }
    if ('temporary' in patch) {
      const temporary = normalizePatch(patch.temporary, new Set(['behavior','expression','psychology','holdingItem']), 'temporary');
      for (const key of Object.keys(temporary)) temporary[key] = text(temporary[key], `temporary.${key}`, 1200);
      patch.temporary = temporary;
    }
    if ('variable' in patch) {
      const variable = normalizePatch(patch.variable, new Set(['attitude','relationship']), 'variable');
      if ('attitude' in variable) variable.attitude = text(variable.attitude, 'variable.attitude', 1200);
      if ('relationship' in variable) {
        const relationship = normalizePatch(variable.relationship, new Set(['affection','trust','familiarity','obedience']), 'relationship');
        for (const [key, value] of Object.entries(relationship)) {
          const number = Number(value);
          if (!Number.isFinite(number) || number < -100 || number > 100) throw new Error(`relationship.${key} 超出范围。`);
          relationship[key] = Math.round(number);
        }
        variable.relationship = relationship;
      }
      patch.variable = variable;
    }
    if ('location' in patch) patch.location = location(patch.location);
    if ('present' in patch && typeof patch.present !== 'boolean') throw new Error('present 必须是布尔值。');
    return { type: action.type, summary, character_id: text(action.character_id, 'character_id', 160, true), patch };
  }
  if (action.type === 'edit_world') {
    const patch = normalizePatch(action.patch, new Set(['background','prompt','location','time','timeNote']), action.type);
    for (const key of ['background','prompt','time','timeNote']) if (key in patch) patch[key] = text(patch[key], key, key === 'prompt' ? 4000 : 1000);
    if ('location' in patch) patch.location = location(patch.location);
    return { type: action.type, summary, patch };
  }
  if (action.type === 'create_temporary_npc') {
    const character = object(action.character, 'character');
    const normalized = {
      name: text(character.name, 'character.name', 120, true),
      role: text(character.role, 'character.role', 160, true),
      description: text(character.description, 'character.description', 1200)
    };
    if ('location' in character) normalized.location = location(character.location);
    return { type: action.type, summary, character: normalized };
  }
  if (action.type === 'dismiss_temporary_npc') {
    return { type: action.type, summary, character_id: text(action.character_id, 'character_id', 160, true) };
  }
  if (action.type === 'append_world_item') {
    const bucket = text(action.bucket, 'bucket', 40, true);
    if (!ITEM_BUCKETS.has(bucket)) throw new Error('bucket 不在支持的故事资料范围内。');
    const item = object(action.item, 'item');
    const allowed = bucket === 'records' ? new Set(['title','content','source','kind'])
      : bucket === 'memories' ? new Set(['title','content','summary','importance','source'])
        : bucket === 'worldbook' ? new Set(['title','content','triggers','keywords','source_range','unlock_condition'])
          : bucket === 'skills' ? new Set(['name','description','instructions','triggers','keywords','source_range','unlock_condition'])
            : bucket === 'decisionCards' ? new Set(['name','instructions','state','enabled'])
              : new Set(['title','description','content','triggers','keywords','source_range','unlock_condition']);
    if (Object.keys(item).some((key) => !allowed.has(key))) throw new Error(`${bucket} 条目包含不支持的字段。`);
    const normalized = {};
    for (const [key, value] of Object.entries(item)) {
      if (typeof value === 'string') normalized[key] = text(value, `item.${key}`, bucket === 'decisionCards' && key === 'instructions' ? 12000 : bucket === 'decisionCards' && key === 'name' ? 100 : 6000, ['title','name','content','instructions'].includes(key));
      else if (Array.isArray(value)) normalized[key] = value.map((part) => text(part, `item.${key}`, 160)).slice(0, 30);
      else if (value && typeof value === 'object') normalized[key] = structuredClone(value);
      else if (typeof value === 'number' || typeof value === 'boolean' || value == null) normalized[key] = value;
      else throw new Error(`item.${key} 类型无效。`);
    }
    if (!Object.keys(normalized).length) throw new Error('item 不能为空。');
    if (bucket === 'decisionCards') {
      try { Object.assign(normalized, normalizeDecisionCard({ ...normalized, id: randomUUID() })); }
      catch (error) { throw new Error(error.message || 'decision card invalid'); }
    } else normalized.id = randomUUID();
    return { type: action.type, summary, bucket, item: normalized };
  }
  if (action.type === 'authoring_commands') {
    if (!Array.isArray(action.commands) || action.commands.length < 1 || action.commands.length > 20) throw new Error('authoring_commands.commands 必须包含 1 到 20 条命令。');
    const ids = new Set();
    const commands = action.commands.map((command) => {
      object(command, 'authoring command');
      if (Object.keys(command).some((key) => !['id','op','entity_type','entity_id','patch'].includes(key))) throw new Error('authoring command 含有不支持的字段。');
      const id = text(command.id, 'command.id', 100, true);
      if (ids.has(id)) throw new Error('authoring command id 必须唯一。');
      ids.add(id);
      const op = text(command.op, 'command.op', 20, true);
      if (!['create','update','delete','enable'].includes(op)) throw new Error('authoring command op 无效。');
      const entity_type = text(command.entity_type, 'command.entity_type', 40, true);
      if (!AUTHORING_COMMAND_TYPES.has(entity_type)) throw new Error('authoring command entity_type 不受支持。');
      const entity_id = text(command.entity_id, 'command.entity_id', 100, true);
      if (command.patch != null && (!command.patch || typeof command.patch !== 'object' || Array.isArray(command.patch))) throw new Error('authoring command patch 必须是对象。');
      return { id, op, entity_type, entity_id, ...(command.patch == null ? {} : { patch: structuredClone(command.patch) }) };
    });
    return { type: action.type, summary, commands };
  }
  throw new Error('action.type 不受支持。');
}

export function normalizeArchiveActionPlan(value) {
  const plan = object(value, 'assistant response');
  const reply = text(plan.reply, 'reply', MAX_REPLY_CHARS, true);
  const input = plan.actions ?? [];
  if (!Array.isArray(input) || input.length > MAX_ACTIONS) throw new Error(`actions 必须是最多 ${MAX_ACTIONS} 项的数组。`);
  const actions = input.map(normalizeAction);
  if (Buffer.byteLength(JSON.stringify(actions)) > MAX_ACTION_BYTES) throw new Error('action plan 超过大小限制。');
  return { reply, actions };
}

export function parseArchiveActionPlan(raw) {
  let text = String(raw || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) text = fenced[1].trim();
  return normalizeArchiveActionPlan(JSON.parse(text));
}

export const ARCHIVE_ACTION_TYPES = Object.freeze([
  'edit_player','edit_character','remove_character','edit_world','set_numeric_value','create_temporary_npc','dismiss_temporary_npc','append_world_item','authoring_commands','generate_character_cards','import_character_card','draft_character_card'
]);
