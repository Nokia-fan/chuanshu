import { prepareCharacterSource, sourceContext } from './generation-source-plan.mjs';
import { generationLocations, locationFields } from './generation-locations.mjs';
import { generatedDetails, normalizePossibilities } from './character-details.mjs';
import { promptMessage, renderPrompt } from './prompt-service.mjs';
import { describeIntimacyPartners, partnerDescription, inspectCharacterCardMetaLanguage, inspectProfileCompleteness, isCreativeInferencePath, normalizeCharacterItemAbsence, normalizeExactNumericAge, REQUIRED_PROFILE_PATHS } from '../../shared/domain/character-profile-contract.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { CHARACTER_GENERATION_PROMPT_VERSION, CHARACTER_INFERENCE_PROMPT_VERSION, CHARACTER_TEXT_STATE_VERSION } from '../../shared/schema/versions.mjs';
import { validateCard, toGroupedCard } from '../../shared/domain/card-adapter.mjs';
import { projectCharacterAtSource } from '../../shared/domain/character-visibility.mjs';
import {
  MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS,
  CHARACTER_STATE_FIELDS,
  inspectCharacterClothing,
  isCharacterStateArrayPath,
  isCharacterInferenceAllowedPath,
  isControlledCharacterStatePath
} from '../../shared/domain/character-state-schema.mjs';
import { HttpError } from '../http/errors.mjs';
import { buildGenerationEvidence, parseGenerationOutput, resolveGenerationEvidence } from './generation-output.mjs';
import { effectiveCharacterFieldLocks, refreshStoryCharacter } from '../../shared/domain/character-card-refresh.mjs';
import { placeNewRosterCharacter, synchronizeStoryLocations } from '../../shared/domain/story-location-state.mjs';
import { sanitizeAndParseJson } from '../http/json-repair.mjs';
import { mergeProviderUsage } from './token-usage.mjs';
import { adaptCandidateToStandardShape } from './character-candidate-adapter.mjs';
import { findExplicitCharacterAge } from '../../shared/domain/character-generation-quality.mjs';

const now = () => new Date().toISOString();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const MAX_CANDIDATES = 40;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const definedObject = (value) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
const REQUIRED_CARD_FIELDS = {...CHARACTER_STATE_FIELDS,fixed:CHARACTER_STATE_FIELDS.fixed.filter(field=>field!=='firstMessage')};
const NEW_CHARACTER_INITIAL_VALUES = Object.freeze([
  ['fixed.firstMessage', '', '新角色初始卡不预填剧情中的后续对白。'],
  ['temporary.present', true, '新角色卡按首次出场的初始实例处理；此值不是后文生死结局。'],
  ['temporary.behavior', '等待互动', '新角色尚未开始本段互动；这是中性初始行为，不是原作事实。'],
  ['temporary.expression', '平静', '新角色尚未进入本段剧情情绪；这是中性初始表情，不是原作事实。'],
  ['temporary.expressionKey', 'neutral', '新角色尚未进入本段剧情情绪；这是中性初始表情键，不是原作事实。'],
  ['temporary.psychology', '平常', '新角色尚未经历本段剧情心理变化；这是中性初始心理，不是原作事实。'],
  ['temporary.pose.upper', '自然放松', '新角色尚未进入本段剧情动作；这是中性上身姿态，不是原作事实。'],
  ['temporary.pose.lower', '自然站立', '新角色尚未进入本段剧情动作；这是中性下身姿态，不是原作事实。'],
  ['temporary.effects', [], '初始卡不继承首次出场之后出现的伤势或状态效果。'],
  ['temporary.scheduleExceptions', [], '新角色卡不继承后续剧情形成的临时日程例外。'],
  ['variable.attitude', '中立', '新角色实例尚未与当前玩家建立剧情态度；这是初始值，不是原作事实。'],
  ['variable.relationship.affection', 0, '新角色实例从零关系增量开始；这是初始计数，不是原作事实。'],
  ['variable.relationship.trust', 0, '新角色实例从零关系增量开始；这是初始计数，不是原作事实。'],
  ['variable.relationship.familiarity', 0, '新角色实例从零关系增量开始；这是初始计数，不是原作事实。'],
  ['variable.intimacy.sexualStatus', '尚未建立相关记录', '新角色实例的亲密状态初始字段，不表示原作中的既往经历。'],
  ['variable.intimacy.totalCount', 0, '新角色实例从零次开始记录；这是初始计数，不表示原作经历。'],
  ['variable.intimacy.partnerCounts', [], '新角色实例从空关系计数开始记录；这是初始状态，不表示原作经历。'],
  ['variable.memories', [], '新角色实例没有已积累的互动记忆；这是初始空集合，不是原作事实。'],
  ['variable.effects', [], '新角色卡不继承首次出场之后出现的伤势或状态效果。'],
  ['variable.sceneActivity', '', '新角色卡不继承原文窗口末尾的当前场景活动。'],
  ['variable.development', [], '新角色实例没有已积累的互动成长；这是初始空集合，不是原作事实。']
].map(([field, value, rationale]) => Object.freeze({ field, value, rationale })));
const MAX_NEW_CHARACTER_INITIAL_FIELDS = NEW_CHARACTER_INITIAL_VALUES.length + 8;

const CHARACTER_GENERATION_CONTRACTS = Object.freeze({
  new_character_initial_state_v1: Object.freeze({
    id: 'new_character_initial_state_v1',
    instructions: Object.freeze([
      '适用于新角色模板和新增角色。冻结原文可以通读以确认长期固定身份、稳定性格、首次出场时的年龄、容貌和体态，但候选卡的状态时点是角色首次出场或一个中性初始点，不是原文窗口末尾。',
      '服务端负责中性状态、来源归类及缺项补全。创作补全不当作原文事实，引用用 E 编号；未引用的推定由程序写入 citation_ids:[]。用户点名要求的年龄优先。不要把之后发生的伤势、死亡和关系变化带入开局。'
    ])
  }),
  existing_character_refresh_v1: Object.freeze({
    id: 'existing_character_refresh_v1',
    instructions: Object.freeze([
      '适用于刷新已有角色。只提出有冻结原文依据的资料更新，不为角色重新建立初始状态，不输出重置现有记忆、成长、关系、亲密计数、衣装、位置或其他运行态的值。',
      '当前故事变量和人工锁由服务端按现有状态合并；只在 initial_fields 中标记真正的新卡初始字段，不要把剧情末尾状态冒充角色初始态。'
    ])
  })
});

function generationContractFor(profilePolicy) {
  const key = profilePolicy === 'refresh_existing' ? 'existing_character_refresh_v1' : 'new_character_initial_state_v1';
  return CHARACTER_GENERATION_CONTRACTS[key];
}

function safeGenerationIssues(issues) {
  if (!Array.isArray(issues)) return [];
  return issues.slice(0, 64).map((issue) => ({
    path: typeof issue?.path === 'string' ? issue.path.slice(0, 160) : '$',
    code: typeof issue?.code === 'string' ? issue.code.slice(0, 100) : 'invalid'
  }));
}

function invalidCardShapeError(issues) {
  const safeIssues = safeGenerationIssues(issues);
  const first = safeIssues[0] || { path: '$', code: 'invalid_card_shape' };
  return new HttpError(422, 'generation_card_invalid', '角色候选不符合角色卡格式。', {
    field_path: first.path,
    reason: first.code,
    issues: safeIssues
  });
}

function completenessModeForProfilePolicy(policy) {
  if (policy === 'complete') return 'new_complete';
  if (policy === 'refresh_existing') return 'refresh_existing';
  return 'legacy_read';
}

function isCompleteProfilePolicy(policy) {
  return policy === 'complete' || policy === 'refresh_existing';
}

function normalizeEnqueuedProfilePolicy(policy) {
  if (policy == null || policy === 'complete') return 'complete';
  if (policy === 'refresh_existing') return 'refresh_existing';
  if (policy === 'legacy' || policy === 'legacy_read') return 'legacy_read';
  throw new HttpError(400, 'profile_policy_invalid', '角色资料策略无效。');
}

function assertProfileComplete(card, mode) {
  const inspection = inspectProfileCompleteness(card, { mode });
  if (inspection.valid) return;
  throw new HttpError(422, 'generation_card_incomplete', `角色 ${card.fixed?.name || ''} 资料尚未完整。`, {
    field_path: inspection.issues[0].path,
    missing: inspection.issues.map((issue) => issue.path),
    reason: 'profile_incomplete',
    issues: inspection.issues
  });
}

function chunkTargetNames(names) {
  if (!Array.isArray(names) || names.length <= 3) return [names];
  const total = names.length;
  const chunks = [];
  let start = 0;
  while (start < total) {
    const remaining = total - start;
    let size = 3;
    if (remaining === 4) size = 2;
    else if (remaining === 5) size = 3;
    else size = Math.min(3, remaining);
    chunks.push(names.slice(start, start + size));
    start += size;
  }
  return chunks;
}

const INFERENCE_FIELD_LIMITS = Object.freeze({
  'temporary.expression': 1000, 'temporary.pose.upper': 600, 'temporary.pose.lower': 600,
  'variable.hairStyle': 400
});
const UNBOUNDED_INFERENCE_FIELDS = new Set(['fixed.age','fixed.hairColor','fixed.appearance','fixed.body']);

function inferenceFieldLimit(field) {
  if (UNBOUNDED_INFERENCE_FIELDS.has(field)) return Number.POSITIVE_INFINITY;
  return INFERENCE_FIELD_LIMITS[field] ?? (field.startsWith('variable.clothing.') ? MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS : null);
}

function fieldValue(root, path) {
  return String(path).split('.').reduce((value, key) => value && typeof value === 'object' ? value[key] : undefined, root);
}

function fieldPatch(path, value) {
  const parts = path.split('.');
  const root = {};
  let current = root;
  for (const part of parts.slice(0, -1)) current = current[part] = {};
  current[parts.at(-1)] = value;
  return root;
}

function sourceRangeFromWindow(window, documentId, documentRevision) {
  const range = window?.consumption_range;
  if (!range || !window?.text || typeof window.text !== 'string') throw new HttpError(422, 'inference_source_unavailable', '当前故事没有可用于补全的已解锁原文窗口。');
  const start = Number(range.start), end = Number(range.end), chapterIndex = Number(range.chapter_index);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || !Number.isSafeInteger(chapterIndex)
    || Array.from(window.text).length !== end - start || range.document_id !== documentId || range.document_revision !== documentRevision
    || !range.chapter_id || !range.chapter_sha256) {
    throw new HttpError(409, 'inference_source_invalid', '当前原文窗口的来源坐标不完整或已变化，无法安全补全。');
  }
  return {
    document_id: documentId, document_revision: documentRevision,
    chapter_id: String(range.chapter_id), chapter_index: chapterIndex,
    chapter_title: String(window.scene_label || ''), chapter_sha256: String(range.chapter_sha256),
    normalizer_version: String(range.normalizer_version || ''), offset_basis: String(range.offset_basis || ''),
    start, end
  };
}

function sourceWindowMatches(state, requested) {
  try {
    const actual = sourceRangeFromWindow(state.cursor?.active_window, state.source_binding?.document_id, state.source_binding?.document_revision);
    return canonicalJson(actual) === canonicalJson(requested);
  } catch { return false; }
}

function assertInferenceFieldAvailable(character, state, field) {
  if (!(isCharacterInferenceAllowedPath(field) || (complete && isCreativeInferencePath(field))) || !isControlledCharacterStatePath(field)) throw new HttpError(400, 'inference_field_invalid', '该字段不支持推定补全。');
  const range = state.cursor?.active_window?.consumption_range || {};
  const view = projectCharacterAtSource(character, {
    chapter_index: Number(range.chapter_index ?? state.cursor?.chapter_index ?? 0),
    active_end: Number(range.end ?? state.cursor?.next_offset ?? 0),
    document_revision: state.source_binding?.document_revision
  }, { audience: 'story_reader', sourceRevision: state.source_binding?.document_revision, branchId: state.branch_id, requireKnown: false });
  const unavailable = (view?.unavailable_paths || []).find((item) => item.path === field || field.startsWith(`${item.path}.`));
  if (unavailable) throw new HttpError(409, unavailable.status === 'future' ? 'inference_field_future' : 'inference_field_unverified', unavailable.status === 'future' ? '该字段只有未来时点资料，当前不能补全。' : '该字段已有无法核实的旧资料，当前不能覆盖。');
  const value = fieldValue(view, field);
  if (value !== undefined && value !== null && String(value).trim()) throw new HttpError(409, 'inference_field_not_missing', '该字段已有当前可见值；推定补全不会覆盖已有资料。');
  return view;
}

function inferencePrompt(request, sourceText) {
  return [
    { ...promptMessage('character_inference', {characterName: request.character_name, field: request.field}) },
    { role: 'user', content: canonicalJson({ task: 'infer_one_character_field', field: request.field, character_name: request.character_name, source_range: request.source_range, source_text: [{ source_id: 'S1', chapter_index: request.source_range.chapter_index, start: request.source_range.start, end: request.source_range.end, text: sourceText }] }) }
  ];
}

function cleanScope(payload, document) {
  const keyword = payload.keyword_spec && typeof payload.keyword_spec === 'object' ? payload.keyword_spec : {};
  const targetNames = [...new Set((Array.isArray(payload.target_names) ? payload.target_names : []).map((name) => String(name).trim()).filter(Boolean))];
  if (targetNames.length > 20 || targetNames.some((name) => name.length > 120)) throw new HttpError(400, 'generation_targets_invalid', '指定角色姓名最多 20 个，每个不超过 120 个字符。');
  return {
    document_id: document.id,
    document_revision: document.source_revision,
    mode: payload.mode === 'keyword' ? 'keyword' : payload.mode === 'combined' ? 'combined' : 'chapter',
    ...(payload.source_books!==undefined ? {source_books:payload.source_books,workspace_id:payload.workspace_id} : {}),
    selected_chapter_indices: Array.isArray(payload.selected_chapter_indices)
      ? [...new Set(payload.selected_chapter_indices.map(Number).filter(Number.isSafeInteger))]
      : [],
    target_names: targetNames,
    keyword_spec: {
      patterns: [...new Set((Array.isArray(keyword.patterns) ? keyword.patterns : []).map((pattern) => String(pattern).trim()).filter(Boolean))],
      terms: [...new Set((Array.isArray(keyword.terms) ? keyword.terms : []).map((term) => String(term).trim()).filter(Boolean))],
      left_chars: Number.isFinite(Number(keyword.left_chars)) ? Math.max(0, Math.min(20000, Number(keyword.left_chars))) : 500,
      right_chars: Number.isFinite(Number(keyword.right_chars)) ? Math.max(0, Math.min(20000, Number(keyword.right_chars))) : 500,
      align_mode: String(keyword.align_mode || 'exact').slice(0, 40)
    },
    input_budget: Math.max(1, Math.min(1000000, Number(payload.input_budget) || 12000))
  };
}

function specifiedNames(request) {
  const params = request.parameters;
  if (params.assistant_application_intent) return [];
  // A refresh may only reuse the player's verified name on the original card.
  if (params.profile_policy === 'refresh_existing') return params.regeneration?.specified_name ? [params.regeneration.specified_name] : [];
  return request.scope.target_names || [];
}

function safeConnection(snapshot) {
  return Object.fromEntries(Object.entries({
    id: snapshot.id,
    name: snapshot.name,
    provider: snapshot.provider,
    base_url: snapshot.base_url,
    chat_model: snapshot.chat_model,
    rewrite_model: snapshot.rewrite_model,
    embedding_model: snapshot.embedding_model,
    revision: snapshot.revision,
    secret_ref: snapshot.secret_ref,
    purpose: snapshot.purpose || 'chat',
    model: snapshot.model || snapshot.chat_model,
    options: structuredClone(snapshot.options || {})
  }).filter(([, value]) => value !== undefined));
}

function parseJson(text) {
  const value = String(text || '').trim();
  if (Buffer.byteLength(value) > MAX_RESPONSE_BYTES) throw new HttpError(422, 'generation_response_too_large', '模型返回内容超出候选处理上限。');
  const parsed = sanitizeAndParseJson(value);
  if (parsed !== null && typeof parsed === 'object') return parsed;
  throw new HttpError(422, 'generation_json_invalid', '模型返回内容不是有效的候选 JSON。');
}

function rawCandidateName(raw) {
  const card = raw?.character ?? raw?.card ?? {};
  const fixed = isRecord(card.fixed) ? card.fixed : card;
  return String(fixed.name ?? card.name ?? '').trim();
}

function sourceIndex(ranges) {
  return new Map(ranges.map((range, index) => [`S${index + 1}`, range]));
}

function exactQuoteOffsets(text, quote) {
  const chars = Array.from(text || '');
  const cleanQuote = quote.trim();
  const quoteChars = Array.from(cleanQuote);
  if (!quoteChars.length) return [];
  const offsets = [];
  outer: for (let start = 0; start <= chars.length - quoteChars.length; start += 1) {
    for (let current = 0; current < quoteChars.length; current += 1) {
      if (chars[start + current] !== quoteChars[current]) continue outer;
    }
    offsets.push(start);
  }
  return offsets;
}

function normalizeCitations(raw, ranges, { complete = false } = {}) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new HttpError(422, 'generation_citations_invalid', '候选必须提供有效的原文引用。');
  const available = sourceIndex(ranges);
  const citations = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    let sourceId = String(item?.source_id || '');
    let quote = typeof item?.quote === 'string' ? item.quote : '';
    if (!quote.trim() || quote.length > 2000) {
      if (complete) continue;
      throw new HttpError(422, 'generation_citation_out_of_scope', '候选引用无法对应到本次原文范围。');
    }
    let range = available.get(sourceId);
    let offset = range ? exactQuoteOffsets(range.text, quote)[0] ?? -1 : -1;
    if (offset < 0 && range) {
      const stripped = quote.trim().replace(/^([“"‘'「『\s…\.]{1,3})/, '').replace(/([”"’'」』\s…\.]{1,3})$/, '').trim();
      if (stripped && stripped !== quote.trim()) {
        const strippedOffsets = exactQuoteOffsets(range.text, stripped);
        if (strippedOffsets.length === 1) {
          offset = strippedOffsets[0];
          quote = stripped;
        }
      }
    }
    if (item.source_offset !== undefined) {
      const suppliedOffset = item.source_offset;
      if (!range || !Number.isSafeInteger(suppliedOffset) || suppliedOffset < 0 || Array.from(range.text).slice(suppliedOffset, suppliedOffset + Array.from(quote).length).join('') !== quote) {
        if (complete) continue;
        throw new HttpError(422, 'generation_citation_out_of_scope', '证据坐标没有对应到原文。');
      }
      offset = suppliedOffset;
    }
    if (offset < 0) {
      let exactMatches = ranges.flatMap((candidate, rangeIndex) => exactQuoteOffsets(candidate.text, quote)
        .map((candidateOffset) => ({ range: candidate, offset: candidateOffset, source_id: `S${rangeIndex + 1}` })));
      if (!exactMatches.length) {
        const stripped = quote.trim().replace(/^([“"‘'「『\s…\.]{1,3})/, '').replace(/([”"’'」』\s…\.]{1,3})$/, '').trim();
        if (stripped && stripped !== quote.trim()) {
          exactMatches = ranges.flatMap((candidate, rangeIndex) => exactQuoteOffsets(candidate.text, stripped)
            .map((candidateOffset) => ({ range: candidate, offset: candidateOffset, source_id: `S${rangeIndex + 1}` })));
          if (exactMatches.length === 1) quote = stripped;
        }
      }
      if (exactMatches.length > 1) {
        if (complete) exactMatches = [exactMatches[0]];
        else throw new HttpError(422, 'generation_citation_ambiguous', '候选引用在本次原文范围内有多个精确位置。');
      }
      if (!exactMatches.length) {
        if (complete) continue;
        throw new HttpError(422, 'generation_citation_out_of_scope', '候选引用内容不在本次原文范围内。');
      }
      ({ range, offset, source_id: sourceId } = exactMatches[0]);
    }
    const cleanQuote = quote.trim();
    const quoteChars = Array.from(cleanQuote);
    const id = String(item.id || `C${index + 1}`);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || seen.has(id)) {
      if (complete) continue;
      throw new HttpError(422, 'generation_citation_invalid', '候选引用编号无效或重复。');
    }
    seen.add(id);
    citations.push({
      id,
      document_id: range.document_id,
      document_revision: range.document_revision,
      chapter_id: range.chapter_id,
      chapter_index: range.chapter_index,
      chapter_title: range.chapter_title,
      start: range.start + offset,
      end: range.start + offset + quoteChars.length,
      quote: cleanQuote
    });
  }
  if (!citations.length) {
    throw new HttpError(422, 'generation_citation_out_of_scope', '候选引用内容不在本次原文范围内。');
  }
  return citations;
}

function hasCardValue(value) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasCardValue);
  return Boolean(value && typeof value === 'object' && Object.values(value).some(hasCardValue));
}

function hasInformativeCardValue(value) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (Array.isArray(value)) return value.some(hasInformativeCardValue);
  return Boolean(value && typeof value === 'object' && Object.values(value).some(hasInformativeCardValue));
}

function valueAt(root, path) {
  return String(path).split('.').reduce((value, key) => value && typeof value === 'object' ? value[key] : undefined, root);
}

function assignAt(root, path, value) {
  const parts = String(path).split('.');
  let target = root;
  for (const key of parts.slice(0, -1)) target = target[key] && typeof target[key] === 'object' ? target[key] : (target[key] = {});
  target[parts.at(-1)] = structuredClone(value);
}

function pathsOverlap(left, right) {
  return left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);
}

function sameCanonicalValue(left, right) {
  if (left === undefined || right === undefined) return left === right;
  return canonicalJson(left) === canonicalJson(right);
}

function changedCardPaths(before, after, path = '') {
  if (isRecord(before) && isRecord(after)) {
    const paths = [];
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      paths.push(...changedCardPaths(before[key], after[key], path ? `${path}.${key}` : key));
    }
    return paths;
  }
  if (sameCanonicalValue(before, after)) return [];
  return path ? [path] : [];
}

function assertCandidateIdentityUnchanged(candidate, payload, updatedCharacter) {
  const currentCharacter = candidate.data.character || {};
  const lockedCharacterFields = ['id', 'cardVersion', 'schemaVersion', 'extra'];
  for (const field of lockedCharacterFields) {
    if (payload.character && Object.hasOwn(payload.character, field)
      && !sameCanonicalValue(payload.character[field], currentCharacter[field])) {
      throw new HttpError(422, 'candidate_identity_locked', '候选内部身份、来源扩展和卡片版本由系统绑定，不能通过高级 JSON 修改。', { field_path: field });
    }
    if (currentCharacter[field] === undefined) delete updatedCharacter[field];
    else updatedCharacter[field] = structuredClone(currentCharacter[field]);
  }

  const boundFields = ['owner_id', 'status', 'created_at', 'document_id', 'source_revision', 'request_hash', 'request_id', 'job_id', 'attempt_id', 'logical_key', 'source', 'citations', 'origin', 'story_application_context', 'assistant_application_intent', 'application', 'receipt', 'data_hash', 'data_json', 'manual_edits', 'edit_provenance'];
  for (const field of boundFields) {
    if (Object.hasOwn(payload, field) && !sameCanonicalValue(payload[field], candidate[field] ?? candidate.data[field])) {
      throw new HttpError(422, 'candidate_identity_locked', '候选的作品、来源和操作回执绑定由系统管理，不能通过编辑请求修改。', { field_path: field });
    }
  }
  if (Object.hasOwn(payload, 'candidate_id') && String(payload.candidate_id) !== String(candidate.id)) {
    throw new HttpError(422, 'candidate_identity_locked', '候选内部 ID 由系统绑定，不能通过编辑请求修改。', { field_path: 'candidate_id' });
  }
  if (Object.hasOwn(payload, 'id') && ![String(candidate.id), String(currentCharacter.id || '')].includes(String(payload.id))) {
    throw new HttpError(422, 'candidate_identity_locked', '候选或角色内部 ID 由系统绑定，不能通过编辑请求修改。', { field_path: 'id' });
  }
}

function applyNewCharacterInitialState(candidate) {
  const root = candidate.character ?? candidate.card;
  if (!isRecord(root)) return;
  if (Array.isArray(candidate.initial_fields) && candidate.initial_fields.length > MAX_NEW_CHARACTER_INITIAL_FIELDS) {
    throw new HttpError(422, 'generation_initial_field_invalid', '初始状态字段数量超出上限。');
  }

  const hasIntimacyClaim = (target) =>
    (candidate.field_evidence || []).some((item) => pathsOverlap(String(item?.field || ''), target)) ||
    (candidate.inferred_fields || []).some((item) => pathsOverlap(String(item?.field || ''), target));

  const intimacyPaths = new Set([
    'variable.intimacy.sexualStatus',
    'variable.intimacy.totalCount',
    'variable.intimacy.partnerCounts'
  ]);

  const appliedEntries = [];
  for (const entry of NEW_CHARACTER_INITIAL_VALUES) {
    if (intimacyPaths.has(entry.field) && hasIntimacyClaim(entry.field)) {
      continue;
    }
    assignAt(root, entry.field, entry.value);
    appliedEntries.push(entry);
  }

  const resetPaths = appliedEntries.map(({ field }) => field);
  if (Array.isArray(candidate.field_evidence)) {
    candidate.field_evidence = candidate.field_evidence
      .filter((claim) => !resetPaths.some((path) => pathsOverlap(String(claim?.field || ''), path)));
  }
  if (Array.isArray(candidate.inferred_fields)) {
    candidate.inferred_fields = candidate.inferred_fields
      .filter((claim) => !resetPaths.some((path) => pathsOverlap(String(claim?.field || ''), path)));
  }
  if (candidate.initial_fields === undefined || Array.isArray(candidate.initial_fields)) {
    const initialFields = Array.isArray(candidate.initial_fields) ? candidate.initial_fields : [];
    candidate.initial_fields = initialFields
      .filter((claim) => !resetPaths.some((path) => pathsOverlap(String(typeof claim === 'string' ? claim : claim?.field || ''), path)))
      .concat(appliedEntries.map(({ field, rationale }) => ({ field, rationale })));
  }
}

function candidateClaims(data) {
  const citationMap = new Map((data.citations || []).map((citation) => [citation.id, citation]));
  const inferred = new Map((data.inferred_fields || []).map((item) => [item.field, item]));
  const evidence = new Map((data.field_evidence || []).map((item) => [item.field, item]));
  const initial = new Map((data.initial_fields || []).map((item) => [item.field, item]));
  const manual = new Map((data.manual_edits || []).filter((item) => typeof item?.field === 'string').map((item) => [item.field, item]));
  if (data.specified_name && data.specified_name === data.character?.fixed?.name && !manual.has('fixed.name')) {
    manual.set('fixed.name', { field: 'fixed.name', specified: true });
  }
  const fields = new Set([...initial.keys(), ...inferred.keys(), ...evidence.keys(), ...manual.keys()]);
  return [...fields].map((field) => {
    const initialValue = initial.get(field);
    const inference = inferred.get(field);
    const manualValue = manual.get(field);
    const citationIds = initialValue || manualValue ? [] : inference?.citation_ids || evidence.get(field)?.citation_ids || [];
    const citations = citationIds
      .map((id) => citationMap.get(id)).filter(Boolean)
      .map(({ document_id, document_revision, chapter_id, chapter_index, start, end }) => ({ document_id, document_revision, chapter_id, chapter_index, start, end }));
    const value = valueAt(data.character, field);
    if (!hasCardValue(value) && !initialValue && !manualValue) return null;
    return {
      field,
      certainty: manualValue ? 'user' : initialValue ? 'initial' : inference ? 'inferred' : 'explicit',
      ...(manualValue ? { source: manualValue.specified ? 'player_target' : 'manual' } : {}),
      ...(manualValue?.known_from ? { known_from: manualValue.known_from } : {}),
      ...(initialValue?.rationale ? { rationale: initialValue.rationale } : inference?.rationale ? { rationale: inference.rationale } : {}),
      value_sha256: digest(canonicalJson(value === undefined ? null : value)),
      citations
    };
  }).filter(Boolean);
}

function sourceCoordinate(citations = []) {
  const valid = citations.filter((item) => Number.isSafeInteger(Number(item.chapter_index)) && Number.isSafeInteger(Number(item.end)) && item.document_revision);
  const revisions = new Set(valid.map((item) => String(item.document_revision)));
  if (revisions.size !== 1 || new Set(valid.map(item=>item.document_id).filter(Boolean)).size>1) return null;
  const latest = valid.reduce((best, item) => !best || Number(item.chapter_index) > best.chapter_index
    || (Number(item.chapter_index) === best.chapter_index && Number(item.end) > best.end)
    ? { chapter_index: Number(item.chapter_index), end: Number(item.end), chapter_id: item.chapter_id || null }
    : best, null);
  return latest ? { document_revision: [...revisions][0], ...latest } : null;
}

function firstSourceCoordinate(citations = []) {
  const valid = citations.filter((item) => Number.isSafeInteger(Number(item.chapter_index)) && Number.isSafeInteger(Number(item.end)) && item.document_revision);
  const revisions = new Set(valid.map((item) => String(item.document_revision)));
  if (revisions.size !== 1 || new Set(valid.map(item=>item.document_id).filter(Boolean)).size>1) return null;
  const first = valid.reduce((best, item) => !best || Number(item.chapter_index) < best.chapter_index
    || (Number(item.chapter_index) === best.chapter_index && Number(item.start ?? item.end) < best.start)
    ? { chapter_index: Number(item.chapter_index), start: Number(item.start ?? item.end), end: Number(item.end), chapter_id: item.chapter_id || null }
    : best, null);
  return first ? { document_revision: [...revisions][0], chapter_index: first.chapter_index, end: first.end, chapter_id: first.chapter_id } : null;
}

function manualCandidateAnchor(data) {
  const citationMap = new Map((data.citations || []).map((citation) => [citation.id, citation]));
  const nameClaims = [...(data.field_evidence || []), ...(data.inferred_fields || [])].filter((item) => item?.field === 'fixed.name');
  const nameCitations = nameClaims.flatMap((item) => item.citation_ids || []).map((id) => citationMap.get(id)).filter(Boolean);
  return firstSourceCoordinate(nameCitations.length ? nameCitations : data.citations || []);
}

function compareSourceCoordinates(left, right) {
  if (!left || !right || left.document_revision !== right.document_revision) return null;
  if (left.chapter_index !== right.chapter_index) return left.chapter_index > right.chapter_index ? 1 : -1;
  if (left.end !== right.end) return left.end > right.end ? 1 : -1;
  return 0;
}

function currentValueClaim(claims, field, value) {
  const hash = digest(canonicalJson(value));
  return [...claims].reverse().find((claim) => claim?.field === field
    && (claim.applied_value_sha256 || claim.value_sha256) === hash);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function preservedRecord(value) {
  if (isRecord(value)) return { ...value };
  return value === undefined ? {} : { legacy_value: structuredClone(value) };
}

function mergeArrayValue(path, previous, incoming) {
  if (!['variable.memories', 'variable.development'].includes(path) || !Array.isArray(previous) || !Array.isArray(incoming)) return structuredClone(incoming);
  const merged = structuredClone(previous);
  for (const item of incoming) {
    if (!merged.some((prior) => canonicalJson(prior) === canonicalJson(item))) merged.push(structuredClone(item));
  }
  return merged;
}

function evidenceReference(citation) {
  const coordinate = definedObject({ document_id: citation.document_id, document_revision: citation.document_revision, chapter_id: citation.chapter_id, chapter_index: citation.chapter_index, start: citation.start, end: citation.end });
  return { id: `src_${digest(canonicalJson(coordinate)).slice(0, 24)}`, coordinate };
}

function appendObservations(existing, candidateData, claims, { artifactId, revision }, statuses) {
  const extra = preservedRecord(existing.extra);
  const previousChuanshu = extra.chuanshu;
  const chuanshu = preservedRecord(previousChuanshu);
  const evidenceStore = preservedRecord(chuanshu.source_evidence);
  const characterState = preservedRecord(chuanshu.character_state);
  const nestedObservations = characterState.observations;
  const topLevelState = isRecord(existing.character_state) ? existing.character_state : {};
  const topLevelObservations = topLevelState.observations;
  const observations = [];
  const seenObservationIds = new Set();
  for (const item of [
    ...(Array.isArray(nestedObservations) ? nestedObservations : []),
    ...(Array.isArray(topLevelObservations) ? topLevelObservations : [])
  ]) {
    const id = item && typeof item === 'object' ? String(item.id || '') : '';
    if (id && seenObservationIds.has(id)) continue;
    if (id) seenObservationIds.add(id);
    observations.push(item);
  }
  if (nestedObservations !== undefined && !Array.isArray(nestedObservations) && characterState.observations_legacy_value === undefined) {
    characterState.observations_legacy_value = structuredClone(nestedObservations);
  }
  if (topLevelObservations !== undefined && !Array.isArray(topLevelObservations) && characterState.top_level_observations_legacy_value === undefined) {
    characterState.top_level_observations_legacy_value = structuredClone(topLevelObservations);
  }
  for (const claim of claims) {
    const evidenceRefs = [];
    for (const citation of claim.citations) {
      const ref = evidenceReference(citation);
      evidenceStore[ref.id] = evidenceStore[ref.id] || ref.coordinate;
      evidenceRefs.push(ref.id);
    }
    const priorObservation = [...observations].reverse().find((item) => item?.field === claim.field && item?.application_status === 'applied');
    const observation = {
      id: `obs_${randomUUID()}`,
      field: claim.field,
      value: structuredClone(valueAt(candidateData.character, claim.field)),
      value_sha256: claim.value_sha256,
      certainty: claim.certainty,
      origin: claim.source === 'manual' ? 'user' : claim.certainty === 'initial' ? 'initial' : 'generation',
      known_from: claim.known_from || sourceCoordinate(claim.citations),
      effective_at: claim.known_from || sourceCoordinate(claim.citations),
      evidence_refs: evidenceRefs,
      artifact_revision_id: artifactId,
      artifact_revision: revision,
      application_status: statuses.get(claim.field) || 'observed',
      ...(statuses.get(claim.field) === 'applied' && priorObservation ? { supersedes: priorObservation.id } : {})
    };
    observations.push(observation);
  }
  characterState.version ??= 1;
  characterState.observations = observations;
  chuanshu.text_state_version = 2;
  chuanshu.source_evidence = evidenceStore;
  chuanshu.character_state = characterState;
  existing.extra = { ...extra, chuanshu };
}

function mergeCharacterRevision(existingInput, candidateData, artifact) {
  const existing = existingInput ? structuredClone(existingInput) : structuredClone(candidateData.character);
  const extra = preservedRecord(existing.extra);
  const rawLegacy = extra.legacy;
  const legacy = preservedRecord(rawLegacy);
  const rawGenerationClaims = legacy.generation_claims;
  const previousClaims = Array.isArray(rawGenerationClaims) ? rawGenerationClaims : [];
  const nextClaims = candidateClaims(candidateData);
  const conflicts = Array.isArray(legacy.profile_enrichment_conflicts) ? [...legacy.profile_enrichment_conflicts] : [];
  const statuses = new Map();

  if (existingInput && nextClaims.some((claim) => claim.field === 'variable.clothing' || claim.field.startsWith('variable.clothing.'))) {
    const clothing = valueAt(existing, 'variable.clothing');
    if (typeof clothing === 'string') {
      const chuanshu = preservedRecord(extra.chuanshu);
      if (chuanshu.legacy_clothing_text === undefined) chuanshu.legacy_clothing_text = clothing;
      else if (chuanshu.legacy_clothing_text !== clothing) {
        const history = Array.isArray(chuanshu.legacy_clothing_history) ? [...chuanshu.legacy_clothing_history] : [];
        history.push(chuanshu.legacy_clothing_text);
        chuanshu.legacy_clothing_history = history.slice(-100);
        chuanshu.legacy_clothing_text = clothing;
      }
      existing.extra = { ...extra, chuanshu };
      assignAt(existing, 'variable.clothing', inspectCharacterClothing(clothing).layers);
    }
  }

  for (const claim of nextClaims) {
    const field = claim.field;
    const incomingValue = valueAt(candidateData.character, field);
    const currentValue = valueAt(existing, field);
    if (!existingInput) {
      claim.applied_value_sha256 = claim.value_sha256;
      statuses.set(field, 'applied');
      continue;
    }
    if (['variable.memories','variable.possibilities'].includes(field) && Array.isArray(incomingValue) && Array.isArray(currentValue) && claim.source !== 'manual') {
      const merged = structuredClone(currentValue);
      for (const item of incomingValue) {
        if (!merged.some(x=>x?.id===item.id || (field==='variable.memories' ? (x?.text??x)===item.text : x?.condition===item.condition)))
          merged.push(structuredClone(item));
      }
      assignAt(existing,field,merged);
      claim.applied_value_sha256 = digest(canonicalJson(merged));
      statuses.set(field,'applied');
      continue;
    }
    if (claim.source === 'manual') {
      assignAt(existing, field, incomingValue);
      claim.applied_value_sha256 = digest(canonicalJson(incomingValue));
      const previous = currentValueClaim(previousClaims, field, currentValue);
      const previousCoordinate = sourceCoordinate(previous?.citations || []);
      if (previousCoordinate && (!claim.known_from || compareSourceCoordinates(previousCoordinate, claim.known_from) === 1)) claim.known_from = previousCoordinate;
      statuses.set(field, 'applied');
      continue;
    }
    if (!hasInformativeCardValue(currentValue)) {
      assignAt(existing, field, incomingValue);
      statuses.set(field, 'applied');
      continue;
    }
    if (canonicalJson(currentValue) === canonicalJson(incomingValue)) {
      statuses.set(field, 'observed');
      continue;
    }
    const previous = currentValueClaim(previousClaims, field, currentValue);
    const priorCoordinate = sourceCoordinate(previous?.citations || []);
    const nextCoordinate = sourceCoordinate(claim.citations);
    const order = compareSourceCoordinates(nextCoordinate, priorCoordinate);
    const unchangedInference = previous && (previous.certainty === 'inferred' || previous.certainty == null)
      && (previous.applied_value_sha256 || previous.value_sha256) === digest(canonicalJson(currentValue));
    const isFixed = field.startsWith('fixed.');
    if (order === 1 && (!isFixed || unchangedInference)) {
      const merged = mergeArrayValue(field, currentValue, incomingValue);
      assignAt(existing, field, merged);
      claim.applied_value_sha256 = digest(canonicalJson(merged));
      statuses.set(field, 'applied');
      continue;
    }
    conflicts.push({
      field,
      old_value: structuredClone(currentValue),
      proposed_value: structuredClone(incomingValue),
      old_source: priorCoordinate,
      proposed_source: nextCoordinate,
      reason: order === null ? 'source_revision_incomparable' : order === 0 ? 'same_source_coordinate' : 'not_later_than_current',
      requires_review: true
    });
    statuses.set(field, 'conflict');
  }

  const nextSource = sourceCoordinate(candidateData.citations || []);
  const oldSource = legacy.profile_last_source || null;
  const sourceOrder = compareSourceCoordinates(nextSource, oldSource);
  const nextLegacy = {
    ...legacy,
    ...(rawGenerationClaims !== undefined && !Array.isArray(rawGenerationClaims) && legacy.generation_claims_legacy_value === undefined
      ? { generation_claims_legacy_value: structuredClone(rawGenerationClaims) } : {}),
    generation_claims: [...previousClaims, ...nextClaims],
    ...(conflicts.length ? { profile_enrichment_conflicts: conflicts.slice(-100) } : {}),
    ...(sourceOrder === 1 ? { profile_last_source: nextSource } : oldSource ? { profile_last_source: oldSource } : nextSource ? { profile_last_source: nextSource } : {})
  };
  existing.extra = { ...preservedRecord(existing.extra), legacy: nextLegacy };
  appendObservations(existing, candidateData, nextClaims, artifact, statuses);
  return existing;
}

function rejectCardPlaceholders(value) {
  if (typeof value === 'string') {
    if (/^(?:未设定|未知|不详|待补充|待完善|暂无|无)$/u.test(value.trim())) {
      throw new HttpError(422, 'generation_card_incomplete', '候选包含未提供依据的占位值；请改为空值或扩大原文范围后重新生成。', { reason: 'placeholder_value' });
    }
    return;
  }
  if (Array.isArray(value)) { for (const item of value) rejectCardPlaceholders(item); return; }
  if (value && typeof value === 'object') for (const item of Object.values(value)) rejectCardPlaceholders(item);
}

function validateGeneratedCardContent(card, { skipPlaceholders = false, rejectMetaLanguage = false } = {}) {
  if (!card.fixed || !card.temporary || !card.variable || card.cardVersion !== 2 || card.schemaVersion !== 'rumu-parity-v1') {
    throw new HttpError(422, 'generation_card_invalid', '候选必须使用本项目的三组角色卡格式。');
  }
  for (const [group, fields] of Object.entries(REQUIRED_CARD_FIELDS)) {
    const missing = fields.find((field) => field !== 'possibilities' && !Object.hasOwn(card[group], field));
    if (missing) {
      throw new HttpError(422, 'generation_card_incomplete', `角色卡 ${group} 分组字段不完整；请按完整角色卡结构重试。`, {
        field_path: `${group}.${missing}`,
        reason: 'missing_required_field'
      });
    }
  }
  if (!skipPlaceholders) rejectCardPlaceholders(card);
  if (rejectMetaLanguage) {
    const metaLanguage = inspectCharacterCardMetaLanguage(card);
    if (!metaLanguage.valid) {
      const issue = metaLanguage.issues[0];
      throw new HttpError(422, 'generation_card_meta_language_invalid', '来源说明不能写在角色卡字段中，请只保留角色资料本身。', {
        field_path: issue.path,
        reason: issue.code,
        issues: metaLanguage.issues
      });
    }
  }
  const informativeFields = ['role', 'description', 'background', 'personalityKeywords', 'identityKeywords', 'appearance', 'body'];
  const populated = informativeFields.filter((field) => hasCardValue(card.fixed[field]));
  if (!populated.length) {
    throw new HttpError(422, 'generation_card_incomplete', '固定资料过少，暂不能作为完整角色卡应用；请扩大原文范围后重试。', {
      field_path: 'fixed',
      reason: 'no_evidence_backed_identity_or_trait'
    });
  }
  const clothing = inspectCharacterClothing(card.variable.clothing);
  if (!clothing.valid || clothing.format !== 'layered') {
    const issues = safeGenerationIssues(clothing.errors);
    throw new HttpError(422, 'generation_clothing_invalid', clothing.errors[0]?.message || '新生成角色卡的衣装必须使用八层衣装对象。', {
      field_path: issues[0]?.path || 'variable.clothing',
      reason: issues[0]?.code || 'invalid_clothing',
      issues
    });
  }
  const oversizedLayer = Object.entries(clothing.layers).find(([, value]) => typeof value === 'string' && Array.from(value).length > MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS);
  if (oversizedLayer) {
    const fieldPath = `variable.clothing.${oversizedLayer[0]}`;
    throw new HttpError(422, 'generation_clothing_invalid', '衣装层不能超过 400 个 Unicode 码点。', {
      field_path: fieldPath,
      reason: 'clothing_layer_too_long',
      issues: [{ path: fieldPath, code: 'clothing_layer_too_long' }]
    });
  }
  card.variable.clothing = clothing.layers;
  const checkArrayPaths = (value, path) => {
    if (Array.isArray(value)) {
      if (!isCharacterStateArrayPath(path) && !['temporary.location.path','variable.residentLocation.path'].includes(path)) throw new HttpError(422, 'generation_array_path_invalid', '角色卡包含未受控的数组字段。', { field_path: path.slice(0, 160) });
      return;
    }
    if (isRecord(value)) for (const [key, item] of Object.entries(value)) checkArrayPaths(item, `${path}.${key}`);
  };
  for (const group of Object.keys(REQUIRED_CARD_FIELDS)) checkArrayPaths(card[group], group);
}

function supplementAgeForCharacter(name, prompt, candidateNames = []) {
  const characterName = String(name || '').trim();
  const source = String(prompt || '');
  if (!characterName || !source) return null;
  const escaped = characterName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const number = '([0-9]{1,3}|[零〇一二两三四五六七八九十百]{1,4})';
  const afterName = new RegExp(`${escaped}\\s*(?:的\\s*)?(?:年龄|年纪)?\\s*(?:(?:明确|指定|调整|设|设定|设置)?(?:为|是|到|成)|[:：=])?\\s*${number}\\s*(?:周岁|岁)`, 'u');
  const beforeName = new RegExp(`${number}\\s*(?:周岁|岁)\\s*(?:的\\s*)?${escaped}`, 'u');
  for (const pattern of [afterName, beforeName]) {
    const match = source.match(pattern);
    const age = match ? normalizeExactNumericAge(`${match[1]}岁`) : null;
    if (age) return age;
  }
  if (candidateNames.length <= 1) {
    const singleAge = new RegExp(`(?:年龄|年纪)(?:要求|设定|设为|设置为|调整为|明确为|是|为|[:：=])?\\s*${number}\\s*(?:周岁|岁)`, 'u').exec(source);
    if (singleAge) return normalizeExactNumericAge(`${singleAge[1]}岁`);
  }
  return null;
}

function normalizeCandidate(rawInput, ranges, batchIndex, { sparse = false, complete = false, completeness_mode = 'legacy_read', candidate_names = [], specified_names = [], local_prompt = '' } = {}) {
  const raw = adaptCandidateToStandardShape(rawInput);
  const cardInput = raw.character ?? raw.card;
  if (!cardInput || typeof cardInput !== 'object' || Array.isArray(cardInput)) throw new HttpError(422, 'generation_card_invalid', '角色候选缺少有效的角色卡。');
  const rawName = cardInput.fixed?.name ?? cardInput.name ?? cardInput.character?.fixed?.name ?? cardInput.character?.name;
  const ageFact = completeness_mode === 'new_complete'
    ? findExplicitCharacterAge(ranges, String(rawName || ''), candidate_names)
    : null;
  const userAge = completeness_mode === 'new_complete'
    ? supplementAgeForCharacter(rawName, local_prompt, candidate_names)
    : null;
  const citationRows = Array.isArray(raw.citations) ? [...raw.citations] : [];
  let ageCitationId = null;
  if (!userAge && ageFact && ageFact.approximate === false) {
    const usedIds = new Set(citationRows.map((item) => String(item?.id || '')));
    ageCitationId = 'age_fact';
    for (let suffix = 2; usedIds.has(ageCitationId); suffix += 1) ageCitationId = `age_fact_${suffix}`;
    citationRows.push({ id: ageCitationId, source_id: ageFact.source_id, quote: ageFact.quote, source_offset: ageFact.offset });
  }
  const citations = normalizeCitations(citationRows, ranges, { complete });
  const identified = sparse ? completeGeneratedCard(structuredClone(cardInput)) : structuredClone(cardInput);
  if (!identified.id && !(identified.character && identified.character.id)) {
    if (identified.kind === 'character' && identified.character && typeof identified.character === 'object') identified.character.id = randomUUID();
    else identified.id = randomUUID();
  }
  const converted = toGroupedCard(identified, { idFactory: () => randomUUID() });
  let card;
  if (!converted.success) {
    if (complete) card = completeGeneratedCard(identified);
    else throw invalidCardShapeError(converted.diagnostics);
  } else {
    card = converted.payload;
  }
  if (userAge) {
    // A name-bound instruction is an author constraint and intentionally overrides source age.
    card.fixed.age = userAge;
    raw.field_evidence = Array.isArray(raw.field_evidence) ? raw.field_evidence.filter((item) => item?.field !== 'fixed.age') : [];
    raw.inferred_fields = Array.isArray(raw.inferred_fields) ? raw.inferred_fields.filter((item) => item?.field !== 'fixed.age') : [];
  } else if (ageFact && ageFact.approximate === false) {
    card.fixed.age = normalizeExactNumericAge(ageFact.value) || '';
    raw.field_evidence = Array.isArray(raw.field_evidence) ? raw.field_evidence.filter((item) => item?.field !== 'fixed.age') : [];
    raw.inferred_fields = Array.isArray(raw.inferred_fields) ? raw.inferred_fields.filter((item) => item?.field !== 'fixed.age') : [];
    raw.field_evidence.push({ field: 'fixed.age', citation_ids: [ageCitationId] });
  } else if (completeness_mode === 'new_complete') {
    // Require one concrete age; vague labels and ranges become a missing field and enter repair.
    const modelAge = normalizeExactNumericAge(card.fixed.age);
    card.fixed.age = modelAge || '';
    raw.inferred_fields = Array.isArray(raw.inferred_fields) ? raw.inferred_fields.filter((item) => item?.field !== 'fixed.age') : [];
    if (!modelAge) raw.field_evidence = Array.isArray(raw.field_evidence) ? raw.field_evidence.filter((item) => item?.field !== 'fixed.age') : [];
  }

  // 防御性规范化：如果模型将原本应为 string 的字段输出了数字（如 fixed.age: 17），安全转为字符串
  const textFields = [
    'fixed.name', 'fixed.gender', 'fixed.role', 'fixed.description', 'fixed.background', 'fixed.firstMessage',
    'fixed.age', 'fixed.mbti', 'fixed.hairColor', 'fixed.appearance', 'fixed.body',
    'temporary.behavior', 'temporary.expression', 'temporary.expressionKey', 'temporary.psychology', 'temporary.holdingItem',
    'temporary.pose.upper', 'temporary.pose.lower',
    'variable.hairStyle', 'variable.socialIdentity', 'variable.attitude', 'variable.sceneActivity'
  ];
  const placeholderPattern = /^(?:未设定|未知|不详|待补充|待完善|暂无|无|未明确)$/u;
  for (const path of textFields) {
    const val = valueAt(card, path);
    if (typeof val === 'number') assignAt(card, path, String(val));
    else if (typeof val === 'string' && complete && ['fixed.hairColor', 'variable.hairStyle', 'fixed.age', 'fixed.mbti'].includes(path)
      && placeholderPattern.test(val.trim())) assignAt(card, path, '');
  }
  if (isRecord(card.variable?.clothing)) {
    for (const [layerKey, layerVal] of Object.entries(card.variable.clothing)) {
      if (typeof layerVal === 'number') card.variable.clothing[layerKey] = String(layerVal);
      else if (typeof layerVal === 'string' && complete && placeholderPattern.test(layerVal.trim())) card.variable.clothing[layerKey] = '';
    }
  }

  if (complete && (typeof card.temporary?.present !== 'boolean')) {
    if (card.temporary) card.temporary.present = true;
  }

  const validation = validateCard(card);
  if (!validation.valid) {
    if (complete) card = completeGeneratedCard(card);
    else throw invalidCardShapeError(validation.diagnostics);
  }
  validateGeneratedCardContent(card, { skipPlaceholders: complete, rejectMetaLanguage: complete });
  if (typeof card.temporary?.present !== 'boolean') throw new HttpError(422, 'generation_card_invalid', '角色卡的临时在场字段必须是布尔值。', { field_path: 'temporary.present' });
  delete card.media;
  const name = card.fixed?.name ?? card.name ?? card.character?.fixed?.name ?? card.character?.name;
  if (typeof name !== 'string' || !name.trim()) throw new HttpError(422, 'generation_card_name_missing', '角色候选缺少姓名。');
  if (complete) assertProfileComplete(card, completeness_mode);

  const byId = new Map(citations.map((item) => [item.id, item]));
  if (Array.isArray(raw.inferred_fields)) {
    const nameInferenceIndex = raw.inferred_fields.findIndex((item) => item?.field === 'fixed.name');
    if (nameInferenceIndex >= 0) {
      const nameInference = raw.inferred_fields.splice(nameInferenceIndex, 1)[0];
      raw.field_evidence = Array.isArray(raw.field_evidence) ? raw.field_evidence : [];
      if (!raw.field_evidence.some((item) => item?.field === 'fixed.name')) {
        const proposedCitationIds = Array.isArray(nameInference.citation_ids) && nameInference.citation_ids.length
          ? nameInference.citation_ids
          : Array.isArray(nameInference.citations) && nameInference.citations.length
          ? nameInference.citations
          : [];
        const citationIds = proposedCitationIds.filter((id) => byId.get(String(id))?.quote.includes(name));
        if (citationIds.length) {
          raw.field_evidence.push({ field: 'fixed.name', citation_ids: citationIds });
        }
      }
    }
  }
  if (complete && Array.isArray(raw.field_evidence) && !raw.field_evidence.some((item) => item?.field === 'fixed.name')) {
    const nameCitation = citations.find((citation) => citation.quote.includes(name));
    if (nameCitation) raw.field_evidence.push({ field: 'fixed.name', citation_ids: [String(nameCitation.id)] });
  }

  // Only an exact target from the frozen player request can supply a name.
  // A group reference provides context, never evidence for a made-up label.
  const playerNamed = complete && specified_names.includes(name)
    && !citations.some(citation => citation.quote.includes(name));
  if (playerNamed) {
    raw.field_evidence = (raw.field_evidence || []).filter(item => item?.field !== 'fixed.name');
  }
  if (raw.initial_fields !== undefined && !Array.isArray(raw.initial_fields)) throw new HttpError(422, 'generation_initial_field_invalid', '初始状态字段必须是数组。');
  const rawInitial = Array.isArray(raw.initial_fields) ? raw.initial_fields : [];
  const maxInitialFields = completeness_mode === 'refresh_existing' ? 20 : MAX_NEW_CHARACTER_INITIAL_FIELDS;
  if (rawInitial.length > maxInitialFields) throw new HttpError(422, 'generation_initial_field_invalid', '初始状态字段数量超出上限。');
  const initial = [];
  for (const item of rawInitial) {
    if (typeof item === 'string') {
      const text = item.trim();
      let field = '';
      if (text.includes('sexualStatus')) field = 'variable.intimacy.sexualStatus';
      else if (text.includes('totalCount')) field = 'variable.intimacy.totalCount';
      else if (text.includes('partnerCounts')) field = 'variable.intimacy.partnerCounts';
      else if (text.includes('memories')) field = 'variable.memories';
      else if (text.includes('development')) field = 'variable.development';
      else if (text.includes('firstMessage')) field = 'fixed.firstMessage';
      if (field) initial.push({ field, rationale: text });
      continue;
    }
    if (isRecord(item)) {
      let field = typeof item.field === 'string' ? item.field.trim() : '';
      if (field.startsWith('intimacy.')) field = `variable.${field}`;
      initial.push({ ...item, field });
      continue;
    }
    initial.push(item);
  }
  const initialFields = [];
  const supportedPaths = new Set();
  for (const item of initial) {
    const field = typeof item?.field === 'string' ? item.field.trim() : '';
    const rationale = typeof item?.rationale === 'string' ? item.rationale.trim() : typeof item?.reason === 'string' ? item.reason.trim() : '';
    const initialValue = valueAt(card, field);
    const baseline = NEW_CHARACTER_INITIAL_VALUES.find((entry) => entry.field === field);
    const isNeutralHoldingItem = field === 'temporary.holdingItem' && (initialValue === '空手' || initialValue === '' || initialValue == null);
    const allowed = completeness_mode !== 'refresh_existing' && (
      (baseline && canonicalJson(initialValue) === canonicalJson(baseline.value)) || isNeutralHoldingItem
    );
    if (!allowed) {
      if (['variable.memories', 'variable.development', 'fixed.firstMessage'].includes(field)) {
        if (!hasInformativeCardValue(initialValue)) continue;
        if (!complete) {
          throw new HttpError(422, 'generation_initial_field_invalid', '仅允许新角色使用受控的初始状态值，且必须说明这是初始值而非原作事实。', { field_path: field.slice(0, 160) });
        }
      } else {
        throw new HttpError(422, 'generation_initial_field_invalid', '仅允许新角色使用受控的初始状态值，且必须说明这是初始值而非原作事实。', { field_path: field.slice(0, 160) });
      }
    }
    if (!rationale || rationale.length > 1000 || supportedPaths.has(field)) {
      throw new HttpError(422, 'generation_initial_field_invalid', '仅允许新角色使用受控的初始状态值，且必须说明这是初始值而非原作事实。', { field_path: field.slice(0, 160) });
    }
    supportedPaths.add(field);
    initialFields.push({ field, rationale });
  }
  if (raw.inferred_fields !== undefined && !Array.isArray(raw.inferred_fields)) {
    if (!complete) throw new HttpError(422, 'generation_inference_invalid', '推定字段必须是数组。');
  }
  const inferred = Array.isArray(raw.inferred_fields) ? raw.inferred_fields : [];
  if (inferred.length > 100) throw new HttpError(422, 'generation_inference_invalid', '推定字段数量超出上限。');
  const inferredFields = [];
  for (const item of inferred) {
    let field = typeof item?.field === 'string' ? item.field.trim() : '';
    if (field === 'fixed.hairStyle') field = 'variable.hairStyle';
    if (field === 'temporary.location.path') field = 'temporary.location';
    if (field === 'variable.residentLocation.path') field = 'variable.residentLocation';
    const rationale = typeof item?.rationale === 'string' ? item.rationale.trim() : '';
    const citationIds = Array.isArray(item?.citation_ids) ? [...new Set(item.citation_ids.map(String))]
      : Array.isArray(item?.citations) ? [...new Set(item.citations.map((c) => String(c?.id || c?.evidence_id || c)))]
      : [];
    const authorCompletion = complete && rationale.startsWith('作者创作补全（非原作事实）');
    let effectiveCitationIds = citationIds;
    if (complete) {
      effectiveCitationIds = effectiveCitationIds.filter((id) => byId.has(id));
      if (!effectiveCitationIds.length && citations.length && !authorCompletion) {
        effectiveCitationIds = [String(citations[0].id)];
      }
    } else if (!effectiveCitationIds.length && citations.length) {
      effectiveCitationIds = [String(citations[0].id)];
    }
    const isAllowedInference = isCharacterInferenceAllowedPath(field) || (complete && isCreativeInferencePath(field));
    if (!isAllowedInference) {
      if (field && Array.isArray(raw.field_evidence) && raw.field_evidence.some((e) => e?.field === field)) {
        continue;
      }
      if (complete && (field.startsWith('variable.relationship.') || field === 'fixed.firstMessage')) {
        raw.field_evidence = Array.isArray(raw.field_evidence) ? raw.field_evidence : [];
        if (!raw.field_evidence.some((e) => e?.field === field)) {
          raw.field_evidence.push({ field, citation_ids: effectiveCitationIds });
        }
        continue;
      }
      if (complete && isControlledCharacterStatePath(field)) {
        // 模型将其它受控字段填入推定，在 complete 模式下安全作为证据记录或忽略（若为初始状态字段则忽略）
        if (!field.startsWith('variable.intimacy.')) {
          raw.field_evidence = Array.isArray(raw.field_evidence) ? raw.field_evidence : [];
          if (!raw.field_evidence.some((e) => e?.field === field)) {
            raw.field_evidence.push({ field, citation_ids: effectiveCitationIds });
          }
        }
        continue;
      }
      if (complete) continue;
      throw new HttpError(422, 'generation_inference_invalid', '推定字段必须位于有限白名单内，并包含理由和本次原文引用。', { field_path: field.slice(0, 160) });
    }
    if (!isControlledCharacterStatePath(field) || field.length > 160) {
      if (complete) continue;
      throw new HttpError(422, 'generation_inference_invalid', '推定字段必须位于有限白名单内，并包含理由和本次原文引用。', { field_path: field.slice(0, 160) });
    }
    if (!hasInformativeCardValue(valueAt(card, field))) continue;
    if (complete) {
      if (supportedPaths.has(field)) continue;
      effectiveCitationIds = effectiveCitationIds.filter((id) => byId.has(id));
      if (field === 'fixed.age' && !/(?:年龄.{0,16}(?:推定|推断|推测)|(?:推定|推断|推测).{0,16}年龄)/u.test(rationale)) {
        throw new HttpError(422, 'generation_age_inference_invalid', '未由原文直接给出年龄时，必须标明年龄推定并说明依据。', { field_path: field });
      }
      if (authorCompletion && (field === 'fixed.age' || citationIds.length)) {
        throw new HttpError(422, 'generation_inference_invalid', '作者创作补全必须与原文事实及其引用分开记录。', { field_path: field });
      }
      if (!authorCompletion && !effectiveCitationIds.length) {
        throw new HttpError(422, 'generation_inference_invalid', '有依据的推定必须绑定本次原文引用。', { field_path: field });
      }
    }
    if (!rationale || rationale.length > 2000 || (!authorCompletion && !effectiveCitationIds.length) || effectiveCitationIds.some((id) => !byId.has(id)) || supportedPaths.has(field)) {
      if (complete) continue;
      throw new HttpError(422, 'generation_inference_invalid', '推定字段必须位于有限白名单内，并包含理由和本次原文引用。', { field_path: field.slice(0, 160) });
    }
    supportedPaths.add(field);
    inferredFields.push({ field, rationale, citation_ids: effectiveCitationIds });
  }
  if (raw.field_evidence !== undefined && !Array.isArray(raw.field_evidence)) throw new HttpError(422, 'generation_field_evidence_invalid', '字段证据必须是数组。');
  const fieldEvidenceRaw = Array.isArray(raw.field_evidence) ? raw.field_evidence : [];
  if (fieldEvidenceRaw.length > 100) throw new HttpError(422, 'generation_field_evidence_invalid', '字段证据数量超出上限。');
  const fieldEvidence = fieldEvidenceRaw.filter((item) => String(item?.field || '').trim() !== 'temporary.present').map((item) => {
    let field = typeof item?.field === 'string' ? item.field.trim() : '';
    if (field === 'fixed.hairStyle') field = 'variable.hairStyle';
    if (field === 'temporary.location.path') field = 'temporary.location';
    if (field === 'variable.residentLocation.path') field = 'variable.residentLocation';
    let citationIds = Array.isArray(item?.citation_ids) ? [...new Set(item.citation_ids.map(String))]
      : Array.isArray(item?.citations) ? [...new Set(item.citations.map((c) => String(c?.id || c?.evidence_id || c)))]
      : [];
    if (!citationIds.length && item && typeof item === 'object') {
      const rawRef = item.citation || item.evidence || item.id;
      if (typeof rawRef === 'string') {
        const matches = rawRef.match(/E\d+/gi);
        if (matches) citationIds = [...new Set(matches.map((m) => m.toUpperCase()))];
      }
    }
    if (supportedPaths.has(field)) {
      const existingInferred = inferredFields.find((item) => item.field === field);
      if (existingInferred) {
        if (complete && existingInferred.rationale.startsWith('作者创作补全（非原作事实）')) {
          throw new HttpError(422, 'generation_field_evidence_invalid', '作者创作补全不能同时声明为原文事实。', { field_path: field.slice(0, 160) });
        }
        existingInferred.citation_ids = [...new Set([...existingInferred.citation_ids, ...citationIds])];
        return { field, citation_ids: citationIds, merged_with_inferred: true };
      }
      if (initialFields.some((item) => item.field === field)) {
        if (complete) return null;
        throw new HttpError(422, 'generation_field_evidence_invalid', '初始值不能同时标记为原文事实。', { field_path: field.slice(0, 160) });
      }
    }
    const invalidReason = !isControlledCharacterStatePath(field)
      ? 'field_not_allowed'
      : !hasInformativeCardValue(valueAt(card, field)) ? 'field_value_empty'
      : !citationIds.length ? 'citations_missing'
      : citationIds.some((id) => !byId.has(id)) ? 'citation_unknown'
      : supportedPaths.has(field) ? 'duplicate_field_support' : '';
    if (invalidReason) {
      if (complete && ['field_not_allowed', 'citations_missing', 'citation_unknown', 'field_value_empty'].includes(invalidReason)) {
        return null;
      }
      throw new HttpError(422, 'generation_field_evidence_invalid', '字段证据必须绑定有效角色字段值和本次原文引用。', { field_path: field.slice(0, 160), reason: invalidReason });
    }
    supportedPaths.add(field);
    return { field, citation_ids: citationIds };
  }).filter(Boolean);
  const finalFieldEvidence = fieldEvidence.filter((item) => !item.merged_with_inferred);
  if (playerNamed) supportedPaths.add('fixed.name');
  const supported = [...supportedPaths];
  const requireBackedValues = (value, path) => {
    if (!hasInformativeCardValue(value)) return;
    if (Array.isArray(value)) {
      if (!isCharacterStateArrayPath(path) && !['temporary.location.path','variable.residentLocation.path'].includes(path)) throw new HttpError(422, 'generation_array_path_invalid', '角色卡包含未受控的数组字段。', { field_path: path.slice(0, 160) });
      const parentPath = path.replace(/\.path$/, '');
      if (!supported.some((field) => path === field || path.startsWith(`${field}.`) || (parentPath && (parentPath === field || field.startsWith(`${parentPath}.`))))) {
        throw new HttpError(422, 'generation_field_evidence_missing', '有内容的数组字段缺少字段引用。', { field_path: path.slice(0, 160) });
      }
      return;
    }
    if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) if (hasInformativeCardValue(item)) requireBackedValues(item, `${path}.${key}`);
      return;
    }
    if (!isControlledCharacterStatePath(path)) throw new HttpError(422, 'generation_field_path_invalid', '角色卡包含未受控的字段路径。', { field_path: path.slice(0, 160) });
    if (!supported.some((field) => path === field || path.startsWith(`${field}.`))
      && !(complete && path === 'fixed.age' && normalizeExactNumericAge(value))) {
      throw new HttpError(422, 'generation_field_evidence_missing', '有内容的角色字段缺少字段引用或合法推定。', { field_path: path.slice(0, 160) });
    }
  };
  for (const group of Object.keys(REQUIRED_CARD_FIELDS)) requireBackedValues(card[group], group);
  const conflicts = Array.isArray(raw.conflicts) ? raw.conflicts.slice(0, 100).map((item) => {
    const citationIds = Array.isArray(item?.citation_ids) ? [...new Set(item.citation_ids.map(String))] : [];
    if ((item?.field !== undefined && typeof item.field !== 'string') || (item?.description !== undefined && typeof item.description !== 'string') || citationIds.some((id) => !byId.has(id))) {
      throw new HttpError(422, 'generation_conflict_reference_invalid', '冲突说明字段或引用无效。');
    }
    return {
      field: String(item?.field || '').slice(0, 160),
      description: String(item?.description || '').slice(0, 2000),
      citation_ids: citationIds
    };
  }) : [];
  if (raw.logical_key !== undefined && typeof raw.logical_key !== 'string') throw new HttpError(422, 'generation_candidate_invalid', '角色候选逻辑键无效。');
  const proposedKey = String(raw.logical_key || '').trim();
  const logicalKey = proposedKey || `character:${String(card.id || randomUUID())}`;
  if (logicalKey.length > 240) throw new HttpError(422, 'generation_candidate_invalid', '角色候选逻辑键无效。');
  return {
    logical_key: logicalKey,
    character: card,
    citations,
    initial_fields: initialFields,
    inferred_fields: inferredFields,
    field_evidence: finalFieldEvidence,
    ...(playerNamed ? { specified_name: name } : {}),
    conflicts,
    batch_index: batchIndex
  };
}

function completeCreativeProvenance(candidate, completenessMode = 'new_complete') {
  const card = candidate.character ?? candidate.card;
  if (!card || !Array.isArray(candidate.citations) || !Array.isArray(candidate.field_evidence) || (candidate.inferred_fields !== undefined && !Array.isArray(candidate.inferred_fields))) return;
  if (!['new_complete','refresh_existing'].includes(completenessMode)) return;

  const initialPaths = new Set((Array.isArray(candidate.initial_fields) ? candidate.initial_fields : [])
    .map((item) => typeof item === 'string' ? item : item?.field).filter(Boolean));
  const claims = [...candidate.field_evidence, ...(candidate.inferred_fields || [])];
  const fields = [...REQUIRED_PROFILE_PATHS.filter((field) => field !== 'location.path'), 'temporary.location.path', 'variable.socialIdentity', 'variable.residentLocation.path', 'variable.residentLocation'];
  for (const field of fields) {
    if (field === 'fixed.age' || (completenessMode==='refresh_existing' && field.startsWith('variable.intimacy.')) || initialPaths.has(field) || !isCreativeInferencePath(field) || !hasInformativeCardValue(valueAt(card, field)) || claims.some((item) => field === item.field || field.startsWith(`${item.field}.`))) continue;
    const claim = { field, rationale: '作者创作补全（非原作事实）；本字段不由原文引用支持。', citation_ids: [] };
    candidate.inferred_fields ||= [];
    candidate.inferred_fields.push(claim);
    claims.push(claim);
  }
}

function normalizeBackedCandidate(raw, ranges, batchIndex, options = {}) {
  const candidate = adaptCandidateToStandardShape(structuredClone(raw));
  const detailInput = structuredClone(candidate.character.variable || {});
  // Never treat model-supplied state IDs, switches or reveal offsets as authoritative.
  if (candidate.character.variable) {
    candidate.character.variable.possibilities = [];
    candidate.character.variable.memories = [];
  }
  if (options.complete) candidate.field_evidence ??= [];
  for (const group of ['field_evidence','inferred_fields']) {
    if (Array.isArray(candidate[group])) candidate[group]=candidate[group].filter(item =>
      !['variable.memories','variable.possibilities'].includes(item?.field ?? item));
  }
  if(options.complete&&candidate.character)candidate.character=normalizeCharacterItemAbsence(candidate.character);
  const completenessMode = options.completeness_mode || (options.complete ? 'new_complete' : 'legacy_read');
  if (completenessMode !== 'refresh_existing') applyNewCharacterInitialState(candidate);
  if (options.complete) completeCreativeProvenance(candidate, completenessMode);
  const omittedFields = Array.isArray(raw.unmatched_details) ? raw.unmatched_details.filter(f=>['variable.memories','variable.possibilities'].includes(f)) : [];
  const root = candidate.character ?? candidate.card;
  if (isRecord(root?.variable?.relationship)) {
    const relationship = root.variable.relationship;
    const unknownKeys = Object.keys(relationship).filter((key) => !['affection', 'trust', 'familiarity','obedience'].includes(key));
    if (unknownKeys.length && options.sparse) {
      for (const key of unknownKeys) delete relationship[key];
      candidate.field_evidence = (candidate.field_evidence || []).filter((item) => item.field !== 'variable.relationship' && !unknownKeys.some((key) => item.field === `variable.relationship.${key}`));
      omittedFields.push('variable.relationship');
    }
    const clampRel = (val, min, max, def = 0) => {
      const num = Number(val);
      return Number.isFinite(num) ? Math.max(min, Math.min(max, Math.round(num))) : def;
    };
    if (relationship.affection !== undefined) relationship.affection = clampRel(relationship.affection, -100, 100, 0);
    else if (completenessMode === 'new_complete') relationship.affection = 0;

    if (relationship.trust !== undefined) relationship.trust = clampRel(relationship.trust, 0, 100, 0);
    else if (completenessMode === 'new_complete') relationship.trust = 0;

    if (relationship.familiarity !== undefined) relationship.familiarity = clampRel(relationship.familiarity, 0, 100, 0);
    else if (completenessMode === 'new_complete') relationship.familiarity = 0;
    if (relationship.obedience !== undefined) relationship.obedience = clampRel(relationship.obedience,-100,100,0);
  } else if (completenessMode === 'new_complete' && isRecord(root?.variable)) {
    root.variable.relationship = { affection: 0, trust: 0, familiarity: 0 };
  }

  if (isRecord(root?.variable?.intimacy)) {
    const intimacy = root.variable.intimacy;
    if (intimacy.totalCount !== undefined) {
      const num = Number(intimacy.totalCount);
      intimacy.totalCount = Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
    } else if (completenessMode === 'new_complete') intimacy.totalCount = 0;

    if (!Array.isArray(intimacy.partnerCounts) && completenessMode === 'new_complete') {
      intimacy.partnerCounts = [];
    }
  }
  if (isRecord(root?.variable?.intimacy) && typeof root.variable.intimacy.sexualStatus === 'string') {
    const hasBacking = (candidate.field_evidence || []).some((item) => item.field === 'variable.intimacy.sexualStatus')
      || (candidate.inferred_fields || []).some((item) => item.field === 'variable.intimacy.sexualStatus');
    const hasInitial = Array.isArray(candidate.initial_fields)
      && candidate.initial_fields.some((item) => item?.field === 'variable.intimacy.sexualStatus');
    if (!hasBacking && !hasInitial && completenessMode !== 'new_complete') root.variable.intimacy.sexualStatus = '';
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const normalized = normalizeCandidate(candidate, ranges, batchIndex, { ...options, completeness_mode: completenessMode, local_prompt: options.local_prompt || '' });
      const {result,claims} = generatedDetails(detailInput, normalized.citations);
      Object.assign(normalized.character.variable,result);
      normalized.character.variable.possibilities ??= [];
      normalized.initial_fields = normalized.initial_fields.filter(item=>!claims.some(c=>c.field===item.field));
      normalized.field_evidence.push(...claims);
      if(completenessMode==='new_complete'){
        delete normalized.character.fixed.firstMessage;
        for(const key of ['initial_fields','inferred_fields','field_evidence'])
          normalized[key]=normalized[key].filter(item=>item.field!=='fixed.firstMessage');
      }
      return { ...normalized, omitted_fields: omittedFields };
    } catch (error) {
      const rawPath = error.details?.field_path;
      const path = (rawPath === 'temporary.location.path' || rawPath === 'variable.residentLocation.path')
        ? rawPath.replace(/\.path$/, '')
        : rawPath;
      if (options.complete && path !== 'variable.intimacy.sexualStatus' && error.code === 'generation_field_evidence_missing' && isControlledCharacterStatePath(path)) {
        if (path !== 'fixed.age' && isCreativeInferencePath(path) && hasInformativeCardValue(fieldValue(candidate.character ?? candidate.card, path))) {
          const claim = {
            field: path,
            rationale: '作者创作补全（非原作事实）；本字段不由原文引用支持。',
            citation_ids: []
          };
          candidate.inferred_fields = Array.isArray(candidate.inferred_fields) ? candidate.inferred_fields : [];
          candidate.inferred_fields.push(claim);
          continue;
        }
      }
      if (options.complete || !options.sparse || error.code !== 'generation_field_evidence_missing' || !isControlledCharacterStatePath(path) || omittedFields.includes(path)) throw error;
      const root = candidate.character ?? candidate.card;
      const parts = path.split('.');
      let parent = root;
      for (const key of parts.slice(0, -1)) parent = parent?.[key];
      if (!parent || !Object.hasOwn(parent, parts.at(-1))) throw error;
      delete parent[parts.at(-1)];
      omittedFields.push(path);
    }
  }
  throw new HttpError(422, 'generation_field_evidence_missing', '角色资料缺少足够的原文依据。');
}

// Upgrade just the built-in protocol phrases in old saved templates when
// composing a request. Do not modify the user's persisted template or draft.
function compactCardTemplate(value) {
  return value.replace(',"citations":["E1"]','').replace('引用原文 E 编号。','')
    .replace('，不伪造姓名引文','')
    .replace(/,citation_ids:\["E[12]"\]/g,'')
    .replace('引用实际证据，','')
    .replace('记忆和可能性均引用本卡 citations 中的有效编号。','记忆和反应尽量沿用原文有辨识度的短语。')
    .replace('新卡无需重复中性默认值、field_evidence、inferred_fields 和 initial_fields。','新卡省略中性默认值。')
    .replace('根据选定原文生成最多{{candidateLimit}}张完整三组角色卡。','一次生成{{candidateLimit}}张不同人物的完整三组角色卡。指定名单须逐人返回，略过 exclude_names 中的人。');
}

// Reconnect compact detail rows to real local text. A character's name
// alone is not sufficient support for a memory or a conditional reaction.
function localDetailId(item,name,catalog) {
  const value=[item?.text,item?.condition,item?.prompt].filter(Boolean).join(' ');
  if(value.length>1200) return null;
  const words=(name?value.replaceAll(name,' '):value).match(/[\p{L}\p{N}]{2,}/gu)||[];
  const keys=new Set();
  for(const word of words) {
    for(let n=Math.min(word.length,6);n>=2;n--) {
      for(let i=0;i<=word.length-n;i++) keys.add(word.slice(i,i+n));
    }
  }
  if(!keys.size) return null;
  const phrases=[...keys].sort((a,b)=>b.length-a.length);
  let best=null,score=0;
  for(const [id,{quote}] of catalog) {
    const named=name && quote.includes(name);
    let strongest='',second='';
    for(const key of phrases) {
      if(!quote.includes(key)) continue;
      if(!strongest) strongest=key;
      else if(!strongest.includes(key)) {second=key;break;}
    }
    if(!strongest || strongest.length<4 && !named || strongest.length<3 && !second) continue;
    const points=strongest.length*2+second.length+(named?5:0);
    if(points>score) {best=id;score=points;}
  }
  return best;
}

// Compact generation deliberately omits the citation envelope. Preserve the
// proposed pre-story record as an editable inference, never as an original
// quote. Explicit evidence and older initial_fields use their normal path.
function compactInitialIntimacy(candidate) {
  const value = candidate.character?.variable?.intimacy;
  if (!isRecord(value)) return;
  const hasClaim = list => Array.isArray(list) && list.some(item =>
    /^variable\.intimacy(?:\.|$)/u.test(String(item?.field ?? item)));
  if (hasClaim(candidate.initial_fields) || hasClaim(candidate.field_evidence) ||
      hasClaim(candidate.inferred_fields)) return;
  const countOf = input => {
    if (typeof input === 'string' && /^\d+$/u.test(input.trim())) input = Number(input);
    return Number.isSafeInteger(input) && input >= 0 ? input : null;
  };
  const total = countOf(value.totalCount);
  const byPartner = new Map();
  const withoutCount = new Set();
  let anonymous = 0;
  for (const row of Array.isArray(value.partnerCounts) ? value.partnerCounts : []) {
    const name = partnerDescription(typeof row === 'string' ? {name:row} : row).normalize('NFC');
    const count = countOf(row?.count);
    if (name === '对象不详') { anonymous = Math.max(anonymous, count || 0); continue; }
    if (count === null) { withoutCount.add(name); continue; }
    if (!count) continue;
    // Repeated rows are cumulative snapshots of the same partner.
    byPartner.set(name, Math.max(count, byPartner.get(name) || 0));
  }
  const partnerCounts = Array.from(byPartner, ([name, count]) => ({ name, count }));
  const sum = partnerCounts.reduce((n, partner) => n + partner.count, 0);
  if ((total === null && !sum && !anonymous) || !Number.isSafeInteger(sum)) return;
  const totalCount = Math.max(total ?? sum + anonymous, sum);
  if (!Number.isSafeInteger(totalCount)) return;
  const missing = [...withoutCount].filter(name => !byPartner.has(name));
  if (totalCount > sum && missing.length === 1 && !anonymous) {
    partnerCounts.push({name:missing[0], count:totalCount - sum});
  }
  const record = describeIntimacyPartners({ totalCount, partnerCounts, sexualStatus:totalCount > 0 ? '有过经历' : '未经历' });
  candidate.character.variable.intimacy = record;
  if (!Array.isArray(candidate.inferred_fields)) candidate.inferred_fields = [];
  for (const key of Object.keys(record)) {
    if (!hasInformativeCardValue(record[key])) continue;
    candidate.inferred_fields.push({field:'variable.intimacy.'+key,
      rationale:'作者创作补全（非原作事实）。按出场前资料设定的初始经历，未核实为原文精确统计。',citation_ids:[]});
  }
}

function resolveCard(raw,evidence,complete) {
  const card=complete?adaptCandidateToStandardShape(raw):raw;
  if(!complete || !evidence.plain) return resolveGenerationEvidence(card,evidence.catalog,{complete});
  const name=rawCandidateName(card);
  const catalog=evidence.originalCatalog||evidence.catalog;
  const variables=card.character?.variable;
  const omitted=[];
  for(const field of ['memories','possibilities']) {
    if(!Array.isArray(variables?.[field])) continue;
    variables[field]=variables[field].flatMap(row=>{
      if(row?.citation_ids || card.citations?.length) return [row];
      // A legacy entry with runtime identity may describe a later interaction.
      // Only infer anchors for the plain initial-detail format.
      if(!isRecord(row) || row.id || row.known_from || row.source) return [];
      const item=row;
      const id=localDetailId(item,name,catalog);
      if(!id) {omitted.push('variable.'+field);return [];}
      return [{...item,citation_ids:[id]}];
    });
  }
  const resolved=resolveGenerationEvidence(card,catalog,{complete});
  if (!card.citations?.length) {
    compactInitialIntimacy(resolved);
    // The compact model may omit the scene when it is not in the source.
    // Use the roster's private fallback, never the player's current scene.
    const role = resolved.character;
    if (name && isRecord(role?.temporary) && !role.location?.path?.length &&
        !role.temporary.location?.path?.length && !role.temporary.location?.locationId &&
        !role.temporary.location?.sceneId) {
      const home = role.variable?.residentLocation?.path;
      role.temporary.location = {path:Array.isArray(home) && home.length ? [...home] : [name.slice(0,80)+'所在处']};
    }
  }
  if(omitted.length) resolved.unmatched_details=[...new Set(omitted)].filter(path=>!valueAt(card.character,path)?.length);
  return resolved;
}

function compactCardMessages(batch,options) {
  const template=options.custom_system_prompt ?? options.frozen_template;
  const fallback=promptMessage('character_generation',{candidateLimit:options.candidate_limit}).content;
  const system=template==null?compactCardTemplate(fallback):renderPrompt(compactCardTemplate(template),{candidateLimit:options.candidate_limit});
  const refresh=options.profile_policy==='refresh_existing';
  const {prompt,initialization_mode,...scene}=options.instance_context||{};
  const payload={
    task:refresh?'refresh_existing_character':'complete_character_instances',
    ...locationFields(options.location_reference,refresh ? scene.location : null),
    ...(refresh?{generation_contract:{id:'existing_character_refresh_v1'},instance_context:scene}:{}),
    target_names:options.target_names||[],candidate_limit:options.candidate_limit,
    ...(options.exclude_names?.length?{exclude_names:options.exclude_names}:{}),
    source_ranges:batch.evidence.promptRanges,
    ...(batch.evidence.notes?{character_notes:batch.evidence.notes}:{})
  };
  return [
    ...(prompt?.trim()?[{role:'system',content:'【当前故事局部提示词】\n'+prompt}]:[]),
    ...(system.trim()?[{role:'system',content:system + (refresh
      ? '\n重生成同名角色的完整候选。补全临时状态 behavior、expression、expressionKey、psychology、pose.upper、pose.lower 和态度 variable.attitude。空手或未穿戴的层填空字符串，不虚构物品或经历。'
      : '')}]:[]),
    ...(options.local_prompt?[{role:'system',content:'用户补充要求：'+options.local_prompt}]:[]),
    {role:'user',content:canonicalJson(payload)}
  ];
}

function promptFor(batch, batchIndex, batchCount, options) {
  if(batch.evidence?.plain && isCompleteProfilePolicy(options.profile_policy)) return compactCardMessages(batch,options);
  const { promptRanges } = batch.evidence || buildGenerationEvidence(batch.ranges);
  const generationContract = generationContractFor(options.profile_policy);
  if(isCompleteProfilePolicy(options.profile_policy)) {
    // Keep search hits, checksums and offsets in the frozen local evidence catalog.
    // The model cites the same E labels in the same order, even across merged hits.
    const sourceRanges = promptRanges.map(({text}) => ({text}));
    const sysMsg = typeof options.custom_system_prompt === 'string'
      ? { role: 'system', content: renderPrompt(options.custom_system_prompt, { candidateLimit: options.candidate_limit }) }
      : { ...promptMessage('character_generation', { candidateLimit: options.candidate_limit }) };
    const messages = [
      sysMsg,
      ...(options.local_prompt ? [{ role: 'system', content: `用户补充要求：${options.local_prompt}` }] : []),
      { role:'user', content:canonicalJson({ task:'complete_character_instances', generation_contract:generationContract, instance_context:options.instance_context||{}, ...locationFields(options.location_reference,options.instance_context?.location), target_names:options.target_names||[], candidate_limit:options.candidate_limit, source_ranges:sourceRanges }) }
    ];
    return messages.filter((m) => Boolean(m.content && m.content.trim()));
  }
  return [
    { ...promptMessage('character_generation_legacy', {promptVersion: options.prompt_version || CHARACTER_GENERATION_PROMPT_VERSION, candidateLimit: options.candidate_limit, cardFields: JSON.stringify(REQUIRED_CARD_FIELDS)}) },
    { role: 'user', content: canonicalJson({ task: 'generate_complete_character_cards', generation_contract:generationContract, batch_index: batchIndex, batch_count: batchCount, candidate_limit: options.candidate_limit, target_names: options.target_names || [], source_ranges: promptRanges.map(({text}) => ({text})) }) }
  ];
}

function repairableProfilePaths(error) {
  if (error?.code !== 'generation_card_incomplete' || error.details?.reason !== 'profile_incomplete' || !Array.isArray(error.details.issues)) return [];
  return [...new Set(error.details.issues
    .filter((issue) => ['missing','placeholder'].includes(issue?.code) && typeof issue.path === 'string'
      && (issue.path === 'fixed.age' || isCreativeInferencePath(issue.path)))
    .map((issue) => issue.path === 'location.path' ? 'temporary.location' : issue.path))];
}

function generationRepairMessages(batch, entries, profilePolicy, localPrompt = '', locations = null) {
  const { catalog } = batch.evidence || buildGenerationEvidence(batch.ranges);
  const candidates = entries.map(({ candidateIndex, raw, paths }) => {
    const root = raw.character ?? raw.card ?? {};
    const fixed = isRecord(root.fixed) ? root.fixed : root;
    return {
      candidate_index: candidateIndex,
      identity: definedObject({
        name: fixed.name ?? root.name,
        gender: fixed.gender ?? root.gender,
        role: fixed.role ?? root.role,
        ...(paths.includes('fixed.background') && fixed.description ? { description:fixed.description } : {}),
        ...(paths.includes('fixed.description') && fixed.background ? { background:fixed.background } : {})
      }),
      missing_fields: paths
    };
  });
  const names = candidates.map(c=>c.identity.name).filter(Boolean);
  const source_ranges = [];
  const counts=new Map();
  for (const [id,entry] of catalog) {
    const name=names.find(n=>entry.quote.includes(n) && (counts.get(n)||0)<3);
    if (!name) continue;
    counts.set(name,(counts.get(name)||0)+1);
    source_ranges.push(batch.evidence?.plain || profilePolicy === 'complete' ? {text:entry.quote} : {source_id:entry.source_id,evidence_id:id,text:entry.quote});
  }
  return [
    { ...promptMessage('generation_repair') },
    ...(localPrompt ? [{ role: 'system', content: `用户本次补充要求：${localPrompt}` }] : []),
    { role: 'user', content: canonicalJson({
      task: 'repair_missing_profile_fields',
      ...(entries.some(e=>e.paths.some(p=>/^(?:temporary\.location|variable\.residentLocation)(?:\.|$)/u.test(p))) ? locationFields(locations) : {}),
      generation_contract: {id:generationContractFor(profilePolicy).id},
      candidates,
      source_ranges
    }) }
  ];
}

function validateGenerationRepair(response, entries, profilePolicy) {
  if (['length', 'max_tokens'].includes(String(response?.finish_reason || '').toLowerCase())) {
    throw new HttpError(422, 'generation_repair_truncated', '角色缺字段修复响应达到输出上限后被截断。');
  }
  const parsed = parseJson(response?.content);
  if (!isRecord(parsed) || !Array.isArray(parsed.repairs)) {
    throw new HttpError(422, 'generation_repair_invalid', '角色缺字段修复响应格式无效。');
  }
  const result = new Map();
  for (let index = 0; index < entries.length; index += 1) {
    const expected = entries[index];
    const matches = parsed.repairs.filter(r=>isRecord(r)&&r.candidate_index===expected.candidateIndex);
    if (matches.length!==1) throw new HttpError(422,'generation_repair_invalid','缺项补全的角色编号缺失或重复。');
    const row = matches[0];
    const fields = new Map();
    if (isRecord(row) && isRecord(row.fields)) {
      // Read from the frozen list, never let extra model keys overwrite good fields.
      for (const path of expected.paths) {
        const supplied = Object.hasOwn(row.fields,path) ? row.fields[path] : valueAt(row.fields,path);
        if (supplied === undefined) continue;
        const simple = !isRecord(supplied) || (!Object.hasOwn(supplied,'value') && Array.isArray(supplied.path));
        const item = simple ? {value:supplied} : supplied;
        if ((!isCreativeInferencePath(path) && path !== 'fixed.age') || !isRecord(item)) continue;
        const value = item.value;
        if (path === 'fixed.age') {
          const exactAge = normalizeExactNumericAge(value);
          if (exactAge) fields.set(path, { value: exactAge, rationale: '', source_id: '', quote: '', author_completion: true });
          continue;
        }
        const creative = isCompleteProfilePolicy(profilePolicy) && !path.startsWith('variable.intimacy.');
        const explicitAbsence = (value === '' && (path === 'temporary.holdingItem' || path.startsWith('variable.clothing.')))
          || (path === 'variable.residentLocation' && Array.isArray(value?.path) && value.path.length === 0);
        if (creative && !item.rationale && !item.reason && !item.source_id && !item.quote &&
            (hasInformativeCardValue(value) || explicitAbsence)) {
          fields.set(path,{value,rationale:'作者创作补全（非原作事实）；仅补全候选缺失项。',author_completion:true});
          continue;
        }
        const rationale = typeof item.rationale === 'string' && item.rationale.trim() ? item.rationale.trim() : typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : '';
        const sourceId = typeof item.source_id === 'string' && item.source_id.trim() ? item.source_id.trim() : '';
        const quote = typeof item.quote === 'string' && item.quote.trim() ? item.quote.trim() : '';
        const authorCompletion = rationale.startsWith('作者创作补全（非原作事实）');
        const noCitationAuthorCompletion = creative && authorCompletion && !sourceId && !quote;
        if (!hasInformativeCardValue(value) || !rationale ||
            (!noCitationAuthorCompletion && (!sourceId || !quote || authorCompletion))) continue;
        fields.set(path, { value, rationale, source_id: sourceId, quote, author_completion: noCitationAuthorCompletion });
      }
    }
    result.set(expected.candidateIndex, fields);
  }
  return result;
}

function applyGenerationRepair(raw, repairs, ranges, candidateIndex) {
  const candidate = adaptCandidateToStandardShape(structuredClone(raw));
  const card = candidate.character ?? candidate.card;
  if (!isRecord(card)) throw new HttpError(422, 'generation_repair_invalid', '角色缺字段修复目标候选无效。');
  candidate.citations = Array.isArray(candidate.citations) ? candidate.citations : [];
  candidate.inferred_fields = Array.isArray(candidate.inferred_fields) ? candidate.inferred_fields : [];
  const usedCitationIds = new Set(candidate.citations.map((citation) => String(citation?.id || '')).filter(Boolean));
  let citationIndex = 0;
  for (const [path, repair] of repairs) {
    for(const group of ['field_evidence','inferred_fields','initial_fields']) {
      if(Array.isArray(candidate[group])) candidate[group]=candidate[group].filter(claim=>(claim?.field??claim)!==path);
    }
    if (repair.author_completion) {
      assignAt(card, path, repair.value);
      if (path !== 'fixed.age' && hasInformativeCardValue(repair.value)) candidate.inferred_fields.push({ field: path, rationale: repair.rationale, citation_ids: [] });
      continue;
    }
    const baseCitationId = `R${candidateIndex + 1}_${citationIndex + 1}`;
    let citationId = baseCitationId;
    let collisionIndex = 2;
    while (usedCitationIds.has(citationId)) citationId = `${baseCitationId}_${collisionIndex++}`;
    usedCitationIds.add(citationId);
    const normalizedCitation = normalizeCitations([{ id: citationId, source_id: repair.source_id, quote: repair.quote }], ranges)[0];
    candidate.citations.push({ id: citationId, source_id: repair.source_id, quote: repair.quote });
    assignAt(card, path, repair.value);
    candidate.inferred_fields.push({ field: path, rationale: repair.rationale, citation_ids: [citationId] });
    citationIndex += 1;
    if (!normalizedCitation?.quote) throw new HttpError(422, 'generation_repair_invalid', '角色缺字段修复引用无效。');
  }
  return candidate;
}

function parseProfileRepairs({response,entries,batch,batchIndex,request,promptVersion,originalResponse}) {
  const repairs=validateGenerationRepair(response,entries,request.parameters.profile_policy);
  const repaired = [];
  const failures = [];
  for (const entry of entries) {
    try {
      const raw = applyGenerationRepair(entry.raw, repairs.get(entry.candidateIndex), batch.ranges, entry.candidateIndex);
      const candidate = normalizeBackedCandidate(raw, batch.ranges, batchIndex, {
        sparse: [CHARACTER_GENERATION_PROMPT_VERSION,'character_generation_v10','character_generation_v9', 'character_generation_v8', 'character_generation_v7', 'character_generation_v6'].includes(promptVersion),
        complete: true,
        completeness_mode: completenessModeForProfilePolicy(request.parameters.profile_policy),
        candidate_names: request.scope.target_names || [],
        specified_names: specifiedNames(request),
        local_prompt: request.parameters.local_prompt || '',
        is_repair: true
      });
      const allowed = request.scope.target_names?.length ? new Set(request.scope.target_names) : null;
      if (allowed && !allowed.has(candidate.character.fixed.name)) throw new HttpError(422, 'generation_target_mismatch', '该人物不是指定生成目标。');
      repaired.push({ candidate, candidateIndex: entry.candidateIndex });
    } catch (error) {
      failures.push({ candidateIndex: entry.candidateIndex, error });
    }
  }
  return {
    repaired: repaired.map(({ candidate, candidateIndex }) => ({
      candidate,
      candidateIndex,
      response: {
        model: originalResponse.model,
        finish_reason: originalResponse.finish_reason,
        usage: originalResponse.usage,
        attempt_id: originalResponse.attempt_id,
        repair_attempt_id: response.attempt_id || null,
        repair_usage: response.usage || null
      }
    })),
    failures
  };
}

// Older refresh jobs rejected direct values even after both calls succeeded.
// Revalidate the stored pair without another provider call, only on an
// explicit retry and only under the identical frozen batch.
function recoverRejectedRepair(prior, batchKey, args) {
  if (!prior?.repair_result_json || prior.repair_status!=='failed' ||
      args.request.parameters.profile_policy!=='refresh_existing') return null;
  try {
    const saved=JSON.parse(prior.repair_request_json);
    if (saved.batch_key!==batchKey) return null;
    const response=JSON.parse(prior.repair_result_json);
    const outcome=parseProfileRepairs({...args,response});
    if (!outcome.failures.length && outcome.repaired.length===args.entries.length) {
      return {outcome,saved,response};
    }
  } catch { /* A malformed prior response cannot satisfy this explicit retry. */ }
  return null;
}

async function saveBatchRequest(db, jobId, batchIndex, batchKey, promptVersion) {
  const stamp = now();
  await db.run(`INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,repair_status,repair_request_json,repair_result_json,repair_error_json,created_at,updated_at)
    VALUES(?,?,?,'requesting',?,NULL,NULL,NULL,NULL,NULL,?,?)
    ON CONFLICT(job_id,batch_index) DO UPDATE SET status='requesting',request_json=excluded.request_json,result_json=NULL,
      repair_status=NULL,repair_request_json=NULL,repair_result_json=NULL,repair_error_json=NULL,updated_at=excluded.updated_at`,
  [randomUUID(), jobId, batchIndex, canonicalJson({ batch_key: batchKey, prompt_version: promptVersion }), stamp, stamp]);
}

async function saveBatchResponse(db, jobId, batchIndex, batchKey, promptVersion, response, prior = null) {
  const stamp = now();
  await db.run(`INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,repair_status,repair_request_json,repair_result_json,repair_error_json,created_at,updated_at)
    VALUES(?,?,?,'result_saved',?,?,?,?,?,?,?,?)
    ON CONFLICT(job_id,batch_index) DO UPDATE SET status='result_saved',request_json=excluded.request_json,result_json=excluded.result_json,
      repair_status=excluded.repair_status,repair_request_json=excluded.repair_request_json,repair_result_json=excluded.repair_result_json,repair_error_json=excluded.repair_error_json,updated_at=excluded.updated_at`,
  [randomUUID(), jobId, batchIndex, canonicalJson({ batch_key: batchKey, prompt_version: promptVersion }), JSON.stringify(response),
    prior?.repair_status ?? null, prior?.repair_request_json ?? null, prior?.repair_result_json ?? null, prior?.repair_error_json ?? null, stamp, stamp]);
}

async function saveBatchRepair(db, jobId, batchIndex, { status, request, response, error }) {
  await db.run('UPDATE job_batches SET repair_status=?,repair_request_json=COALESCE(?,repair_request_json),repair_result_json=COALESCE(?,repair_result_json),repair_error_json=?,updated_at=? WHERE job_id=? AND batch_index=?', [
    status,
    request === undefined ? null : canonicalJson(request),
    response === undefined ? null : JSON.stringify(response),
    error == null ? null : canonicalJson(error),
    now(), jobId, batchIndex
  ]);
}

function safeRepairError(error) {
  return {
    code: typeof error?.code === 'string' ? error.code : 'generation_repair_failed',
    ...(Number.isInteger(error?.details?.upstream_http_status) ? { upstream_http_status: error.details.upstream_http_status } : {})
  };
}

function completeGeneratedCard(input) {
  const defaults = {
    cardVersion: 2, schemaVersion: 'rumu-parity-v1',
    fixed: { name: '', gender: '', role: '', description: '', background: '', firstMessage: '', age: '', mbti: '', personalityKeywords: [], identityKeywords: [], hairColor: '', appearance: '', body: '' },
    temporary: { location: null, present: true, behavior: '', expression: '', expressionKey: '', psychology: '', pose: { upper: '', lower: '' }, holdingItem: '', effects: [], scheduleExceptions: [] },
    variable: { hairStyle: '', clothing: { underwear: '', underpants: '', top: '', bottom: '', outerwear: '', socks: '', shoes: '', other: '' }, attitude: '', relationship: { affection: 0, trust: 0, familiarity: 0 }, intimacy: { sexualStatus: '', totalCount: 0, partnerCounts: [] }, memories: [], possibilities: [], socialIdentity: '', residentLocation: null, effects: [], sceneActivity: '', development: [] },
    extra: {}
  };
  const fill = (empty, supplied) => {
    if (supplied === undefined) return structuredClone(empty);
    if (!isRecord(empty) || !isRecord(supplied)) return supplied;
    const result = { ...supplied };
    for (const [key, value] of Object.entries(empty)) result[key] = fill(value, supplied[key]);
    return result;
  };
  return fill(defaults, input);
}

export class GenerationService {
  constructor({ db, library, documents, cards, connections, provider, jobs, stories = null }) {
    Object.assign(this, { db, library, documents, cards, connections, provider, jobs, stories });
  }

  async #assistantCharacterRequest(ownerId, storyId, action, storySnapshot = null) {
    if (!this.stories) throw new HttpError(503, 'story_store_unavailable', '故事服务不可用。');
    const story = storySnapshot || await this.stories.get(ownerId, storyId);
    if (story.id !== storyId) throw new HttpError(403, 'story_assistant_scope_mismatch', '角色生成建议不属于当前故事。');
    const sourceRevision = String(story.state.source_binding?.document_revision || '');
    const sourceDocumentId = String(story.state.source_binding?.document_id || story.document_id || '');
    if (!sourceRevision || sourceDocumentId !== story.document_id) throw new HttpError(409, 'story_source_binding_missing', '故事没有固定的原文版本；无法预览或生成角色卡。');
    const document = await this.library.getDocument(ownerId, story.document_id);
    if (document.source_revision !== sourceRevision) throw new HttpError(409, 'source_revision_changed', '故事绑定的原文版本已变化；请先刷新来源后再生成角色卡。');
    const normalizeName = (value) => String(value || '').trim().normalize('NFC').toLocaleLowerCase();
    const characters = story.state.world?.characters || [];
    if (action.intent === 'add') {
      const duplicate = characters.find((character) => action.target_names.some((name) => normalizeName(character.fixed?.name || character.name) === normalizeName(name)));
      if (duplicate) throw new HttpError(409, 'character_add_target_exists', `名册中已经有“${duplicate.fixed?.name || duplicate.name}”；请明确选择刷新该稳定角色，或改为其他姓名。`, { character_id: String(duplicate.id) });
    } else {
      const target = characters.find((character) => String(character.id) === String(action.target_character_id));
      if (!target) throw new HttpError(409, 'character_refresh_target_missing', '要刷新的稳定角色 ID 已不在当前名册中。');
      const targetName = String(target.fixed?.name || target.name || '').trim();
      if (normalizeName(targetName) !== normalizeName(action.target_names[0])) throw new HttpError(409, 'character_refresh_identity_mismatch', '刷新目标姓名与稳定角色 ID 不匹配。');
    }
    const scope = {
      document_id: story.document_id,
      document_revision: sourceRevision,
      mode: action.selected_chapter_indices?.length ? 'combined' : 'keyword',
      selected_chapter_indices: action.selected_chapter_indices || [],
      target_names: action.target_names,
      keyword_spec: { terms: action.target_names, left_chars: 500, right_chars: 500, align_mode: 'exact' },
      input_budget: action.input_budget
    };
    const preview = await this.library.previewSourceScope(ownerId, scope);
    return { story, document, scope, preview };
  }

  async previewAssistantCharacterGeneration(ownerId, storyId, action, storySnapshot = null, { includeSourceText = false } = {}) {
    const { story, document, preview } = await this.#assistantCharacterRequest(ownerId, storyId, action, storySnapshot);
    return {
      story_id: story.id,
      story_revision: story.revision,
      document_id: document.id,
      document_revision: document.source_revision,
      intent: action.intent,
      target_names: action.target_names,
      target_character_id: action.target_character_id || null,
      selected_chapter_indices: preview.selected_chapter_indices,
      chapters: [...new Map(preview.ranges.map((range) => [range.chapter_index, { chapter_index: range.chapter_index, chapter_title: range.chapter_title }])).values()],
      raw_hit_count: preview.raw_hit_count,
      unique_hit_count: preview.unique_hit_count,
      merged_range_count: preview.merged_range_count,
      total_chars: preview.total_chars,
      budget: preview.budget,
      within_budget: preview.within_budget,
      range_count: preview.ranges.length,
      batch_count: preview.batches.length,
      ...(includeSourceText ? {
        offset_basis: 'unicode_codepoint',
        ranges: preview.ranges.map(({ chapter_index, chapter_title, start, end, char_count, text }) => ({ chapter_index, chapter_title, start, end, char_count, text }))
      } : {})
    };
  }

  async previewAssistantCharacterCandidate(ownerId, storyId, action, candidateId) {
    const { story } = await this.#assistantCharacterRequest(ownerId, storyId, action);
    if (action.intent !== 'refresh') throw new HttpError(422, 'character_candidate_preview_invalid', '只有刷新现有角色卡需要候选差异预览。');
    const candidate = await this.getCandidate(ownerId, candidateId);
    const intent = candidate.data.assistant_application_intent;
    if (candidate.status !== 'ready' || candidate.data.story_application_context?.story_id !== storyId
      || intent?.intent !== 'refresh' || String(intent.target_character_id) !== String(action.target_character_id)) {
      throw new HttpError(409, 'character_refresh_candidate_invalid', '角色刷新候选与当前助手操作不匹配，不能预览或应用。');
    }
    const target = story.state.world?.characters?.find((item) => String(item.id) === String(action.target_character_id));
    if (!target) throw new HttpError(409, 'character_refresh_target_missing', '刷新目标已不在当前故事名册中。');
    const frozen = candidate.data.story_application_context;
    const frozenTarget = frozen.characters?.find((item) => String(item.id) === String(target.id));
    const fieldLocks = effectiveCharacterFieldLocks(target, story.current_branch_id);
    if (!frozenTarget || digest(canonicalJson(fieldLocks)) !== frozenTarget.field_locks_hash) {
      throw new HttpError(409, 'character_field_locks_changed', '目标角色的手动字段锁已变化；请重新生成刷新建议。');
    }
    const refreshed = refreshStoryCharacter(target, candidate.data.character, { branchId: story.current_branch_id });
    const fields = ['name','gender','role','description','background','age','mbti','personalityKeywords','identityKeywords','hairColor','appearance','body'];
    const changes = [];
    const preserved = [];
    for (const field of fields) {
      const before = target.fixed?.[field] ?? (['personalityKeywords','identityKeywords'].includes(field) ? [] : '');
      const after = refreshed.fixed?.[field] ?? (['personalityKeywords','identityKeywords'].includes(field) ? [] : '');
      const generated = candidate.data.character.fixed?.[field] ?? (['personalityKeywords','identityKeywords'].includes(field) ? [] : '');
      if (fieldLocks[`fixed.${field}`] && canonicalJson(before) !== canonicalJson(generated)) {
        preserved.push({ path: `fixed.${field}`, value: before, reason: '手动锁定' });
        continue;
      }
      if (canonicalJson(before) === canonicalJson(after)) continue;
      changes.push({ path: `fixed.${field}`, before, after });
    }
    return {
      story_id: storyId,
      candidate_id: candidate.id,
      target_character_id: String(target.id),
      target_name: String(target.fixed?.name || target.name || ''),
      source_revision: candidate.source_revision,
      generated_from_revision: Number(frozen.revision),
      base_revision: story.revision,
      changes,
      preserved,
      preview_hash: digest(canonicalJson({ candidate_id: candidate.id, story_id: storyId, base_revision: story.revision, target_character_id: String(target.id), changes, preserved }))
    };
  }

  async enqueueAssistantCharacterGeneration(ownerId, storyId, action, requestId, relatedStatements, options = {}) {
    const { story, scope, preview } = await this.#assistantCharacterRequest(ownerId, storyId, action);
    const intent = {
      intent: action.intent,
      ...(action.intent === 'refresh' ? { target_character_id: action.target_character_id } : {})
    };
    const result = await this.enqueue(ownerId, {
      document_id: story.document_id,
      document_revision: story.state.source_binding.document_revision,
      story_id: storyId,
      mode: scope.mode,
      selected_chapter_indices: scope.selected_chapter_indices,
      target_names: scope.target_names,
      keyword_spec: scope.keyword_spec,
      input_budget: scope.input_budget,
      candidate_limit: action.candidate_limit,
      profile_policy: action.intent === 'refresh' ? 'refresh_existing' : 'complete',
      request_id: requestId,
      prompt_snapshot: options?.prompt_snapshot || null
    }, { assistantIntent: intent, relatedStatements });
    return { ...result, preview: { document_revision: preview.document_revision, range_count: preview.ranges.length, total_chars: preview.total_chars } };
  }

  async #repairBatchCandidates({ job, request, ownerId, connection, batch, batchIndex, batchKey, promptVersion, entries, savedBatch, priorRejectedRepair, originalResponse }) {
    let response = savedBatch?.repair_result_json ? JSON.parse(savedBatch.repair_result_json) : null;
    let savedRequest = savedBatch?.repair_request_json ? JSON.parse(savedBatch.repair_request_json) : null;
    if (!response) {
      if (!savedBatch?.repair_status && !savedRequest && priorRejectedRepair) {
        const recovered=recoverRejectedRepair(priorRejectedRepair,batchKey,{entries,batch,batchIndex,request,promptVersion,originalResponse});
        if (recovered) {
          await saveBatchRepair(this.db,job.id,batchIndex,{status:'result_saved',request:recovered.saved,response:recovered.response,error:null});
          return recovered.outcome;
        }
      }
      if (savedBatch?.repair_status === 'requesting' || savedBatch?.repair_status === 'unknown'
        || savedBatch?.repair_request_json || savedBatch?.repair_status === 'failed') {
        if (savedBatch?.repair_status === 'requesting' || savedBatch?.repair_status === 'unknown' || savedBatch?.repair_request_json && !savedBatch?.repair_error_json) {
          throw new HttpError(502, 'provider_result_unknown', '角色缺字段修复请求结果未知；不会自动重发。');
        }
        const priorError = savedBatch?.repair_error_json ? JSON.parse(savedBatch.repair_error_json) : {};
        const error = new HttpError(422, priorError.code || 'generation_repair_failed', '角色缺字段修复未能完成；不会再次请求。', priorError);
        return { failures: entries.map((entry) => ({ candidateIndex: entry.candidateIndex, error })) };
      }

      const messages = generationRepairMessages(batch, entries, request.parameters.profile_policy, request.parameters.local_prompt || '', request.parameters.location_reference);
      if (batch.evidence?.plain && isCompleteProfilePolicy(request.parameters.profile_policy)) {
        // Store and fingerprint the exact compact instruction sent to the provider.
        // A plain excerpt has no model-facing source identifiers on either path.
        const first=messages[0];
        messages[0]={...first,content:(request.prompt_snapshot?.templates?.generation_repair?.value ?? first.content)
          .replace('刷新已有卡若需来源则使用 {value,rationale,source_id,quote}。','')};
      }
      const configuredRepairTokens = request.parameters?.max_tokens !== undefined ? Number(request.parameters.max_tokens) : 0;
      const maxTokens = configuredRepairTokens > 0 ? configuredRepairTokens : 0;
      savedRequest = {
        version: 1,
        batch_key: batchKey,
        prompt_version: promptVersion,
        request_fingerprint: digest(canonicalJson({ messages, max_tokens: maxTokens, temperature: request.parameters.temperature })),
        messages,
        max_tokens: maxTokens,
        temperature: request.parameters.temperature
      };
      const persisted = await this.db.run(`UPDATE job_batches SET repair_status='requesting',repair_request_json=?,repair_result_json=NULL,repair_error_json=NULL,updated_at=?
        WHERE job_id=? AND batch_index=? AND repair_status IS NULL AND repair_request_json IS NULL AND repair_result_json IS NULL`, [canonicalJson(savedRequest), now(), job.id, batchIndex]);
      if (!persisted.changes) {
        const current = await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?', [job.id, batchIndex]);
        if (current?.repair_result_json) return this.#repairBatchCandidates({ job, request, ownerId, connection, batch, batchIndex, batchKey, promptVersion, entries, savedBatch: current, originalResponse });
        throw new HttpError(502, 'provider_result_unknown', '角色缺字段修复请求已开始；不会自动重发。');
      }
      try {
        response = await this.provider.request({
          ownerId, connection, purpose: 'character_generation', jobId: job.id, promptSnapshot: request.prompt_snapshot,
          messages:batch.evidence?.plain ? messages.map(({role,content})=>({role,content})) : messages,
          maxTokens, temperature: request.parameters.temperature,
          topP: request.parameters.top_p,
          enableThinking: request.parameters.enable_thinking,
          reasoningEffort: request.parameters.thinking_effort,
          thinkingBudget: request.parameters.thinking_budget,
          jsonOutput: true, timeoutMs: 120000
        });
      } catch (error) {
        const unknown = error?.code === 'provider_result_unknown';
        await saveBatchRepair(this.db, job.id, batchIndex, {
          status: unknown ? 'requesting' : 'failed',
          error: safeRepairError(error)
        });
        if (unknown) throw error;
        return { failures: entries.map((entry) => ({ candidateIndex: entry.candidateIndex, error })) };
      }
      await saveBatchRepair(this.db, job.id, batchIndex, { status: 'response_saved', response, error: null });
    }

    let outcome;
    try { outcome = parseProfileRepairs({response,entries,batch,batchIndex,request,promptVersion,originalResponse}); }
    catch (error) { outcome = {failures:entries.map(entry=>({candidateIndex:entry.candidateIndex,error}))}; }
    const {failures}=outcome;
    await saveBatchRepair(this.db, job.id, batchIndex, { status: failures.length ? 'failed' : 'result_saved', error: failures.length ? safeRepairError(failures[0].error) : null });
    return outcome;
  }

  async enqueueInference(ownerId, { story_id, character_id, field, base_revision, connection_id = '', request_id = '' } = {}) {
    const storyId = String(story_id || '').trim();
    const characterId = String(character_id || '').trim();
    const path = String(field || '').trim();
    if (!storyId || !characterId) throw new HttpError(400, 'inference_target_required', '请选择当前故事中的角色。');
    if (!isCharacterInferenceAllowedPath(path) || !isControlledCharacterStatePath(path)) throw new HttpError(400, 'inference_field_invalid', '该字段不支持推定补全。');
    const session = await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL', [storyId, ownerId]);
    if (!session) throw new HttpError(404, 'story_not_found', '故事不存在。');
    const revision = await this.db.get('SELECT * FROM session_revisions WHERE id=? AND session_id=?', [session.current_revision_id, storyId]);
    if (!revision) throw new HttpError(404, 'story_revision_not_found', '故事当前修订不存在。');
    if (Number(base_revision) !== Number(revision.revision)) throw new HttpError(409, 'story_revision_conflict', '故事已更新，请刷新后再补全。');
    const state = JSON.parse(revision.state_json);
    const character = state.world?.characters?.find((item) => String(item.id) === characterId);
    if (!character) throw new HttpError(404, 'character_not_found', '角色不在当前故事名册中。');
    assertInferenceFieldAvailable(character, state, path);
    const document = await this.library.getDocument(ownerId, session.document_id);
    if (document.source_revision !== state.source_binding?.document_revision) throw new HttpError(409, 'source_revision_changed', '故事绑定的原文版本已变化，不能从旧窗口推定。');
    const sourceRange = sourceRangeFromWindow(state.cursor?.active_window, document.id, document.source_revision);
    const requestId = String(request_id || randomUUID()).trim();
    if (!requestId || requestId.length > 200) throw new HttpError(400, 'request_id_invalid', '请求标识无效。');
    const snapshot = safeConnection(await this.connections.snapshot(ownerId, connection_id, 'chat', {workspaceId:session.workspace_id}));
    const name = String(character.fixed?.name || character.name || '').trim();
    const request = {
      prompt_snapshot:await this.provider.snapshotPrompts?.(ownerId)||null,local_prompt:state.world.prompt||'',
      request_id: requestId, session_id: storyId, story_id: storyId, story_revision: Number(revision.revision),
      story_revision_id: revision.id, branch_id: session.current_branch_id, character_id: characterId,
      character_name: name, field: path, document_id: document.id, source_revision: document.source_revision,
      source_range: sourceRange, prompt_version: CHARACTER_INFERENCE_PROMPT_VERSION,
      text_state_version: CHARACTER_TEXT_STATE_VERSION, connection_snapshot: snapshot,
      parameters: { max_tokens: 0, temperature: 0.2 }
    };
    const job = await this.jobs.enqueue(ownerId, 'character_inference', `story:${storyId}`, requestId, request);
    return { job_id: job.id, status: job.status, request_id: requestId };
  }

  async latestInferenceCandidate(ownerId, storyId, characterId) {
    const session = await this.db.get('SELECT current_revision_id,current_branch_id FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL', [storyId, ownerId]);
    if (!session) throw new HttpError(404, 'story_not_found', '故事不存在。');
    const revision = await this.db.get('SELECT revision FROM session_revisions WHERE id=? AND session_id=?', [session.current_revision_id, storyId]);
    const rows = await this.db.all("SELECT id,request_json,result_json,updated_at FROM jobs WHERE owner_id=? AND kind='character_inference' AND status='ready' ORDER BY updated_at DESC LIMIT 200", [ownerId]);
    for (const row of rows) {
      let request, result;
      try { request = JSON.parse(row.request_json); result = JSON.parse(row.result_json || 'null'); } catch { continue; }
      if (request.story_id !== storyId || String(request.character_id) !== String(characterId)
        || request.story_revision_id !== session.current_revision_id || request.branch_id !== session.current_branch_id
        || Number(request.story_revision) !== Number(revision?.revision) || result?.application) continue;
      return {
        id: row.id, status: 'ready', updated_at: row.updated_at,
        request: { story_id: request.story_id, character_id: request.character_id, field: request.field, story_revision: request.story_revision },
        result: { field: result.field, value: result.value, rationale: result.rationale, citations: result.citations, model: result.model, finish_reason: result.finish_reason, usage: result.usage }
      };
    }
    return null;
  }

  async executeInference(job) {
    const request = job.request || JSON.parse(job.request_json || '{}');
    if (request.prompt_version !== CHARACTER_INFERENCE_PROMPT_VERSION || !isCharacterInferenceAllowedPath(request.field)) throw new HttpError(409, 'inference_contract_stale', '字段推定任务契约已变化；没有发起模型调用。');
    const session = await this.db.get('SELECT * FROM sessions WHERE id=? AND owner_id=? AND deleted_at IS NULL', [request.story_id, job.owner_id]);
    if (!session || session.current_revision_id !== request.story_revision_id) throw new HttpError(409, 'story_revision_conflict', '生成前故事已发生变化；没有发起模型调用。');
    const revision = await this.db.get('SELECT * FROM session_revisions WHERE id=? AND session_id=?', [session.current_revision_id, request.story_id]);
    const state = revision ? JSON.parse(revision.state_json) : null;
    const character = state?.world?.characters?.find((item) => String(item.id) === String(request.character_id));
    if (!character || !sourceWindowMatches(state, request.source_range)) throw new HttpError(409, 'inference_source_changed', '任务来源不再是故事当前已解锁窗口；没有发起模型调用。');
    assertInferenceFieldAvailable(character, state, request.field);
    const document = await this.library.getDocument(job.owner_id, request.document_id);
    if (document.source_revision !== request.source_revision) throw new HttpError(409, 'source_revision_changed', '原文版本已变化；没有发起模型调用。');
    const chapter = await this.db.get('SELECT text_hash,source_revision FROM chapters WHERE id=? AND document_id=?', [request.source_range.chapter_id, request.document_id]);
    if (!chapter || chapter.source_revision !== request.source_revision || chapter.text_hash !== request.source_range.chapter_sha256) throw new HttpError(409, 'inference_source_changed', '章节原文版本与任务来源不符；没有发起模型调用。');
    const source = await this.documents.getChapterText(job.owner_id, request.source_range.chapter_id, request.source_range.start, request.source_range.end);
    if (source.source_revision !== request.source_revision || source.start !== request.source_range.start || source.end !== request.source_range.end) throw new HttpError(409, 'inference_source_changed', '章节来源范围已变化；没有发起模型调用。');
    const range = { ...request.source_range, chapter_title: String(state.cursor.chapter_title || ''), text: source.text };
    const connection = await this.connections.fromSnapshot(job.owner_id, request.connection_snapshot);
    const response = await this.provider.request({
      ownerId: job.owner_id, connection, purpose: 'character_inference', jobId: job.id, promptSnapshot:request.prompt_snapshot,localPrompt:request.local_prompt||'',
      messages: inferencePrompt({ ...request, source_range: request.source_range }, source.text),
      maxTokens: request.parameters.max_tokens, temperature: request.parameters.temperature, jsonOutput: true, enableThinking: false
    });
    if (['length', 'max_tokens'].includes(String(response.finish_reason || '').toLowerCase())) throw new HttpError(422, 'inference_response_truncated', '字段推定响应达到输出上限后被截断。');
    const parsed = parseJson(response.content);
    if (String(parsed?.field || '') !== request.field || typeof parsed?.value !== 'string' || !parsed.value.trim()) throw new HttpError(422, 'inference_insufficient_evidence', '当前已解锁原文不足以支持该字段推定；没有生成候选。');
    const value = parsed.value.trim();
    const maxLength = inferenceFieldLimit(request.field);
    if (maxLength == null || (Number.isFinite(maxLength) && Array.from(value).length > maxLength)) throw new HttpError(422, 'inference_value_invalid', '推定字段路径无效或内容超出该动态字段的安全限制。');
    const rationale = typeof parsed.rationale === 'string' ? parsed.rationale.trim() : '';
    if (!rationale || Array.from(rationale).length > 2000) throw new HttpError(422, 'inference_rationale_required', '字段推定必须附带可审核的理由。');
    const citations = normalizeCitations(parsed.citations, [range]);
    return {
      field: request.field, value, rationale, citations,
      source: { document_id: request.document_id, document_revision: request.source_revision, chapter_id: request.source_range.chapter_id, chapter_index: request.source_range.chapter_index, start: request.source_range.start, end: request.source_range.end },
      model: response.model || request.connection_snapshot.model || 'unknown', finish_reason: response.finish_reason || 'unknown',
      attempt_id: response.attempt_id || null, usage: response.usage || null
    };
  }

  async applyInference(ownerId, storyId, jobId, { base_revision } = {}, stories) {
    const job = await this.jobs.get(ownerId, jobId);
    if (job.kind !== 'character_inference' || job.request?.story_id !== storyId) throw new HttpError(404, 'inference_candidate_not_found', '字段推定候选不属于当前故事。');
    if (job.status !== 'ready' || !job.result?.field || !Array.isArray(job.result.citations)) throw new HttpError(409, 'inference_candidate_not_ready', '只有已完成且带有原文依据的字段候选可以应用。');
    const request = job.request, result = job.result;
    if (result.application) return { job_id: job.id, story: await stories.get(ownerId, storyId), application: result.application };
    if (Number(base_revision) !== request.story_revision) throw new HttpError(409, 'story_revision_conflict', '故事已更新；候选没有应用。');
    const story = await stories.get(ownerId, storyId);
    if (story.revision !== request.story_revision || story.revision_id !== request.story_revision_id || story.current_branch_id !== request.branch_id) throw new HttpError(409, 'story_revision_conflict', '故事修订或分支已变化；候选没有应用。');
    if (story.document_id !== request.document_id || story.state.source_binding?.document_revision !== request.source_revision || !sourceWindowMatches(story.state, request.source_range)) throw new HttpError(409, 'inference_source_changed', '候选来源不再是当前已解锁原文窗口；没有应用。');
    const character = story.state.world?.characters?.find((item) => String(item.id) === String(request.character_id));
    if (!character) throw new HttpError(404, 'character_not_found', '角色不在当前故事名册中。');
    assertInferenceFieldAvailable(character, story.state, request.field);
    if (result.field !== request.field || !isCharacterInferenceAllowedPath(result.field) || typeof result.value !== 'string' || !result.value.trim() || !Array.isArray(result.citations) || !result.citations.length) throw new HttpError(409, 'inference_candidate_invalid', '字段推定候选与任务来源不一致。');
    const sourceEvidence = {};
    const evidenceRefs = [];
    for (const citation of result.citations) {
      const coordinate = definedObject({ document_id: citation.document_id, document_revision: citation.document_revision, chapter_id: citation.chapter_id, chapter_index: citation.chapter_index, start: citation.start, end: citation.end });
      const id = `src_${digest(canonicalJson(coordinate)).slice(0, 24)}`;
      evidenceRefs.push(id);
      sourceEvidence[id] = { id, coordinate, quote: citation.quote };
    }
    evidenceRefs.push(`inference_job:${job.id}`);
    const patch = fieldPatch(request.field, result.value.trim());
    const updated = await stories.edit(ownerId, storyId, { base_revision: request.story_revision, target: 'character', character_id: request.character_id, patch }, {
      inference: {
        job_id: job.id, character_id: request.character_id, field: request.field, source_range: request.source_range,
        provenance: { certainty: 'inferred', origin: 'generation', rationale: result.rationale, evidence_refs: evidenceRefs },
        source_evidence: sourceEvidence
      }
    });
    const application = { revision: updated.revision, revision_id: updated.revision_id, field: request.field, applied_at: now() };
    await this.db.run('UPDATE jobs SET result_json=?,updated_at=? WHERE id=? AND owner_id=? AND status=\'ready\'', [canonicalJson({ ...result, application }), now(), job.id, ownerId]);
    return { job_id: job.id, story: updated, application };
  }

  async enqueue(ownerId, payload, { assistantIntent = null, relatedStatements = null } = {}) {
    const documentId = String(payload.document_id || '').trim();
    if (!documentId) throw new HttpError(400, 'document_required', '请选择要提取角色资料的原文。');
    const document = await this.library.getDocument(ownerId, documentId);
    if (payload.document_revision && payload.document_revision !== document.source_revision) throw new HttpError(409, 'source_revision_changed', '原文版本已经变化，请刷新作品后重新选择生成范围。');
    let sourceScope = cleanScope(payload, document);
    let regeneration = null;
    if (payload.regenerate_candidate_id !== undefined) {
      const prior = await this.getCandidate(ownerId, String(payload.regenerate_candidate_id));
      const name = prior.data.character?.fixed?.name;
      if (assistantIntent || payload.profile_policy !== 'refresh_existing' || !['ready','partial','applied'].includes(prior.status)
          || prior.data_hash !== payload.base_data_hash || prior.document_id !== document.id || prior.source_revision !== document.source_revision
          || !name || sourceScope.target_names.length !== 1 || sourceScope.target_names[0] !== name || Number(payload.candidate_limit) !== 1) {
        throw new HttpError(409,'candidate_version_conflict','候选资料或原文已变化，请重新打开这张卡。');
      }
      const origin = prior.data.job_id && await this.db.get(
        "SELECT json_extract(request_json,'$.scope') AS scope FROM jobs WHERE owner_id=? AND kind='generation' AND id=?",
        [ownerId,prior.data.job_id]);
      if (origin?.scope) {
        const scope = JSON.parse(origin.scope);
        if (scope.document_id !== document.id || scope.document_revision !== document.source_revision)
          throw new HttpError(409,'source_revision_changed','原文版本已变化，请重新选择生成范围。');
        sourceScope = cleanScope({...scope,target_names:[name]},document);
      }
      regeneration = {id:prior.id,data_hash:prior.data_hash,
        ...(prior.data.specified_name===name?{specified_name:name}:{})};
      if (!payload.workspace_id && prior.data.workspace_id) payload={...payload,workspace_id:prior.data.workspace_id};
    }
    const requestId = String(payload.request_id || '').trim() || randomUUID();
    if (requestId.length > 200) throw new HttpError(400, 'request_id_invalid', '请求标识过长。');
    if (payload.local_prompt !== undefined && payload.local_prompt !== null && typeof payload.local_prompt !== 'string') {
      throw new HttpError(400, 'generation_local_prompt_invalid', '本次补充要求必须是文本。');
    }
    const localPrompt = typeof payload.local_prompt === 'string' ? payload.local_prompt.trim() : '';
    if (Array.from(localPrompt).length > 4000) {
      throw new HttpError(400, 'generation_local_prompt_too_long', '本次补充要求不能超过 4000 个字符。');
    }
    const candidateLimit = Math.max(1, Math.min(20, Math.trunc(Number(payload.candidate_limit) || sourceScope.target_names.length || 3)));
    const customSystem = !assistantIntent && typeof payload.custom_system_prompt === 'string' ? payload.custom_system_prompt : null;
    if (customSystem?.length > 32000) throw new HttpError(400,'prompt_text_invalid','角色生成提示词最多 32000 字符。');
    const configureRounds = !assistantIntent && (payload.retry_count !== undefined || payload.multi_pick === true ||
      ((payload.profile_policy??'complete')==='complete' && (sourceScope.target_names.length>1 || Number(payload.candidate_limit)>1)));
    const retries = payload.retry_count ?? 0;
    if (configureRounds && (!Number.isSafeInteger(retries) || retries < 0 || retries >= Number.MAX_SAFE_INTEGER)) {
      throw new HttpError(400, 'generation_retry_invalid', '重试次数应为非负整数。');
    }
    const profilePolicy = normalizeEnqueuedProfilePolicy(payload.profile_policy);
    const complete = isCompleteProfilePolicy(profilePolicy);
    let workspaceId=payload.workspace_id || null;
    let instanceContext=null,storyApplicationContext=null,locationReference=null;
    if(payload.story_id){
      if(!this.stories)throw new HttpError(503,'story_store_unavailable','故事服务不可用。');
      const story=await this.stories.get(ownerId,String(payload.story_id));
      if(story.document_id!==document.id)throw new HttpError(422,'artifact_document_mismatch','角色和故事不属于同一作品。');
      workspaceId=story.workspace_id;
      const world = story.state.world || {};
      if (complete) locationReference = generationLocations(world, requestId);
      instanceContext = profilePolicy === 'refresh_existing'
        ? { prompt: world.prompt || '', location: world.location, scene: world.scene, time: world.time, memories: world.memories || [], player: world.player }
        : { prompt: world.prompt || '', initialization_mode: 'new_character_initial_state_v1' };
      const aliases=await this.cards.listArtifacts(ownerId,document.id);
      storyApplicationContext={
        story_id:story.id,revision:Number(story.revision),revision_id:story.current_revision_id,
        branch_id:story.current_branch_id,generation_epoch:Number(story.state.generation_epoch||0),
        characters:(story.state.world?.characters||[]).map((character)=>{
          const fieldLocks=effectiveCharacterFieldLocks(character,story.current_branch_id);
          return {id:String(character.id),name:String(character.fixed?.name||character.name||''),field_locks:fieldLocks,field_locks_hash:digest(canonicalJson(fieldLocks))};
        }),
        artifact_aliases:aliases.map((artifact)=>({id:String(artifact.id),logical_key:String(artifact.logical_key||''),revision:Number(artifact.revision||0),metadata_revision:Number(artifact.metadata_revision||0),status:String(artifact.status||'ready'),name:String(artifact.data?.fixed?.name||artifact.data?.name||''),character_id:String(artifact.data?.id||artifact.data?.character?.id||'')}))
      };
    }
    if(workspaceId){
      await this.library.getWorkspace(ownerId,workspaceId);
      if(!await this.db.get('SELECT 1 AS ok FROM workspace_documents WHERE workspace_id=? AND document_id=?',[workspaceId,document.id]))throw new HttpError(409,'document_not_attached','作品不在当前工作区。');
    }
    if (sourceScope.source_books!==undefined) {
      if (sourceScope.workspace_id && sourceScope.workspace_id!==workspaceId)
        throw new HttpError(409,'generation_workspace_changed','工作区已变化，请重新选择原文范围。');
      sourceScope.workspace_id=workspaceId;
    }
    const preview = await this.library.previewSourceScope(ownerId, {...sourceScope,compact_preview:true});
    if (!preview.ranges?.length) throw new HttpError(422, 'source_scope_empty', '所选原文范围为空；没有调用模型。');
    if(preview.source_books) {
      sourceScope.source_books=preview.source_books.map(({document_id,document_revision,selected_chapter_indices})=>
        ({document_id,document_revision,selected_chapter_indices}));
      sourceScope.selected_chapter_indices=preview.selected_chapter_indices;
    }
    const snapshot = safeConnection(await this.connections.snapshot(ownerId, payload.connection_id || '', 'chat', {workspaceId}));
    const enableThinking = payload.enable_thinking === true;
    const thinkingEffort = !enableThinking ? 'none'
      : typeof payload.thinking_effort === 'string' && payload.thinking_effort ? payload.thinking_effort : 'auto';
    const thinkingBudget = enableThinking
      ? (Number.isInteger(Number(payload.thinking_budget)) && Number(payload.thinking_budget) >= 1024
          ? Math.min(8192, Number(payload.thinking_budget))
          : (thinkingEffort === 'high' ? 4096 : thinkingEffort === 'low' ? 1024 : 1536))
      : null;
    const hasMaxTokens = payload.max_tokens !== undefined && payload.max_tokens !== null && payload.max_tokens !== '';
    const explicitMaxTokens = hasMaxTokens ? Number(payload.max_tokens) : 0;
    if (hasMaxTokens && (!Number.isSafeInteger(explicitMaxTokens) || explicitMaxTokens < 0
      || !['number', 'string'].includes(typeof payload.max_tokens))) {
      throw new HttpError(400, 'generation_max_tokens_invalid', 'max_tokens 必须是非负安全整数。');
    }
    // Keep the user's explicit output cap exact; thinking budget is independent.
    const maxTokens = explicitMaxTokens;
    const temperature = Math.max(0, Math.min(2, Number.isFinite(Number(payload.temperature)) ? Number(payload.temperature) : 0.2));
    const topP = Number.isFinite(Number(payload.top_p)) ? Number(payload.top_p) : null;
    const promptSnapshot = payload.prompt_snapshot || await this.provider.snapshotPrompts?.(ownerId) || null;
    const request = {
      prompt_snapshot: promptSnapshot,
      request_id: requestId,
      ...(workspaceId?{workspace_id:workspaceId}:{}),
      document_id: document.id,
      source_revision: document.source_revision,
      ...(payload.story_id?{session_id:String(payload.story_id)}:{}),
      scope: sourceScope,
      ...(complete ? {source_context:sourceContext(snapshot,payload.context_window)} : {}),
      prompt_version: CHARACTER_GENERATION_PROMPT_VERSION,
      text_state_version: CHARACTER_TEXT_STATE_VERSION,
      connection_snapshot: snapshot,
      parameters: {
        candidate_limit: candidateLimit,
        ...(regeneration ? {regeneration} : {}),
        ...(customSystem !== null ? { custom_system_prompt: customSystem } : {}),
        ...(configureRounds ? { retry_count: retries, multi_pick: payload.multi_pick === true } : {}),
        ...(localPrompt ? { local_prompt: localPrompt } : {}),
        max_tokens: maxTokens,
        temperature,
        top_p: topP,
        enable_thinking: enableThinking,
        thinking_effort: thinkingEffort,
        thinking_budget: thinkingBudget,
        profile_policy: profilePolicy,
        ...(complete?{instance_context:instanceContext}:{}),
        ...(locationReference ? {location_reference:locationReference} : {}),
        ...(payload.story_id?{story_application_context:storyApplicationContext,replace_existing:payload.replace_existing===true}:{}),
        ...(assistantIntent ? { assistant_application_intent: structuredClone(assistantIntent) } : {})
      }
    };
    const job = await this.jobs.enqueue(ownerId, 'generation', assistantIntent ? `assistant:${payload.story_id}` : `document:${document.id}`, requestId, request, relatedStatements);
    return { job_id: job.id, status: job.status, request_id: requestId };
  }

  async #readSource({job,request,connection,promptVersion,ordinal,merge,messages,validate}) {
    // -1 is the frozen name discovery, -2 records a confirmed context
    // rejection. Neither overlaps normal candidate/repair slots (>= 0).
    const index=-3-ordinal;
    const key=digest(canonicalJson({source_revision:request.source_revision,request_id:request.request_id,
      source_context:request.source_context,ordinal,merge,messages,promptVersion}));
    const saved=await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?',[job.id,index]);
    if (saved && ['requesting','unknown'].includes(saved.status)) {
      throw new HttpError(502,'provider_result_unknown','上次提取的请求结果未知，未自动重发。');
    }
    const previous=saved || (request.retry_of && await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?',[request.retry_of,index]));
    if(previous?.result_json && JSON.parse(previous.request_json).batch_key===key) {
      const cached=JSON.parse(previous.result_json);
      validate(cached);
      if(!saved) await saveBatchResponse(this.db,job.id,index,key,promptVersion,cached);
      return cached;
    }
    if(saved) throw new HttpError(409,'generation_source_plan_changed','上次的原文提取计划已发生变化，未重复提交。');
    await saveBatchRequest(this.db,job.id,index,key,promptVersion);
    try {
      const result=await this.provider.request({
        ownerId:job.owner_id,connection,purpose:'character_generation',jobId:job.id,
        promptSnapshot:request.prompt_snapshot,messages,temperature:0.1,
        maxTokens:request.parameters.max_tokens,enableThinking:false,jsonOutput:true,timeoutMs:120000
      });
      validate(result);
      await saveBatchResponse(this.db,job.id,index,key,promptVersion,result);
      return result;
    } catch(error) {
      if(error.code!=='provider_result_unknown') {
        await this.db.run("UPDATE job_batches SET status='failed',error_json=?,updated_at=? WHERE job_id=? AND batch_index=?",
          [JSON.stringify({code:error.code || 'generation_source_error'}),now(),job.id,index]);
      }
      throw error;
    }
  }

  async execute(job) {
    let request = job.request || JSON.parse(job.request_json || '{}');
    if(!request.source_context || !isCompleteProfilePolicy(request.parameters.profile_policy)) return this.#generateCards(job,request,{});
    // Existing jobs can be explicitly retried from an older client. The
    // original failure occurred before any provider call or accepted batch.
    const plan=request.source_context;
    if (plan.origin==='manual' && plan.context_window<1024) {
      request={...request,source_context:sourceContext(request.connection_snapshot || {})};
    }
    const state={};
    const fallbackKey=digest(canonicalJson([request.request_id,request.source_revision,request.source_context]));
    const marker=await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?',[job.id,-2])
      || (request.retry_of && await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?',[request.retry_of,-2]));
    if(marker?.result_json && JSON.parse(marker.request_json).batch_key===fallbackKey) {
      const saved=JSON.parse(marker.result_json);
      state.smallerWindow=saved.window;
      if(marker.job_id!==job.id) await saveBatchResponse(this.db,job.id,-2,fallbackKey,request.prompt_version,saved);
    }
    try {
      try { return await this.#generateCards(job,request,state); }
      catch(error) {
        // Retry only a definitive input rejection before any accepted group.
        // A timeout, an unknown result or a truncated reply never enters here.
        if(error.code!=='provider_context_length_exceeded' || state.smallerWindow ||
          state.coverage?.mode!=='direct' || state.coverage.covered_chars || ![-1,0].includes(state.pendingIndex)) throw error;
        const reported=error.details?.context_window;
        const window=Math.min(request.source_context.context_window,reported || Math.floor(state.estimatedTokens/2));
        if(window<2048) throw error;
        await saveBatchResponse(this.db,job.id,state.pendingIndex,'input_rejected',request.prompt_version,{input_rejected:true});
        await saveBatchResponse(this.db,job.id,-2,fallbackKey,request.prompt_version,{window});
        state.smallerWindow=window;
        state.pendingIndex=null;
        return await this.#generateCards(job,request,state);
      }
    } catch(error) {
      if(state.coverage) error.details={...error.details,source_coverage:state.coverage};
      throw error;
    }
  }

  async #generateCards(job,request,sourceState) {
    const ownerId = job.owner_id;
    const assistantIntent = request.parameters?.assistant_application_intent || null;
    const completenessMode = completenessModeForProfilePolicy(request.parameters?.profile_policy);
    const complete = isCompleteProfilePolicy(request.parameters?.profile_policy);
    const document = await this.library.getDocument(ownerId, request.document_id);
    if (document.source_revision !== request.source_revision) throw new HttpError(409, 'source_revision_changed', '原文版本已变化；没有调用模型。');
    const promptVersion = request.explicit_retry ? CHARACTER_GENERATION_PROMPT_VERSION : request.prompt_version || CHARACTER_GENERATION_PROMPT_VERSION;
    const textStateVersion = request.text_state_version || CHARACTER_TEXT_STATE_VERSION;
    const requestHash = digest(canonicalJson({ job_id: job.id, request_id: request.request_id, document_id: request.document_id, source_revision: request.source_revision, scope: request.scope, parameters: request.parameters, connection: request.connection_snapshot, prompt_version: promptVersion, text_state_version: textStateVersion }));
    const applyCandidates = async (candidateIds) => {
      if (!request.parameters.auto_apply_story_id || !this.stories) return [];
      if (assistantIntent?.intent === 'refresh') return candidateIds.map((candidateId) => ({
        candidate_id: candidateId,
        status: 'pending',
        error: { code: 'refresh_review_required', message: '刷新候选已生成；等待你预览新旧字段差异并确认写入。' }
      }));
      const applications = [];
      for (const id of candidateIds) {
        try {
          applications.push(await this.autoApplyCandidate(ownerId,id,request.parameters.auto_apply_story_id,{replace_existing:request.parameters.replace_existing}));
        } catch (error) {
          applications.push({candidate_id:id,status:'pending',error:{code:error.code||'application_failed',message:error.message,...(error.details?.field_path?{field_path:String(error.details.field_path)}:{}),...(Array.isArray(error.details?.missing)?{missing:error.details.missing.map(String).slice(0,64)}:{}),...(Array.isArray(error.details?.issues)?{issues:error.details.issues.slice(0,64).map(({path,code})=>({path:String(path),code:String(code)}))}:{})}});
        }
      }
      return applications;
    };
    const existing = await this.db.all('SELECT * FROM generation_candidates WHERE owner_id=? AND document_id=? AND request_hash=? ORDER BY created_at,id', [ownerId,request.document_id,requestHash]);
    const smallGroups=(request.scope.target_names?.length||0)>3||Number(request.parameters.candidate_limit)>3;
    const multiPick = request.parameters.multi_pick === true;
    const rounds = 1 + (request.parameters.retry_count ?? 0);
    const usePlan = request.parameters.retry_count !== undefined;
    if (existing.length && !smallGroups && !usePlan) {
      const candidateIds=existing.map((item)=>item.id);
      const applications=await applyCandidates(candidateIds);
      const status=applications.some((item)=>item.status==='pending')?'partial':existing.some((item)=>item.status==='partial'||JSON.parse(item.data_json).source?.failed_batches?.length)?'partial':'ready';
      const existingUsages = existing.map((item) => {
        try { return JSON.parse(item.data_json).usage; } catch { return null; }
      }).filter(Boolean);
      const usage = existingUsages.length ? mergeProviderUsage(existingUsages) : null;
      const coverage=JSON.parse(existing[0].data_json).source?.source_coverage;
      return {status,candidate_ids:candidateIds,request_id:request.request_id,applications,...(coverage?{source_coverage:coverage}:{}),...(usage ? { usage } : {})};
    }

    const preview = await this.library.previewSourceScope(ownerId, { ...request.scope, document_revision: request.source_revision });
    if (preview.document_revision !== request.source_revision) throw new HttpError(409, 'source_revision_changed', '原文版本已变化；没有调用模型。');
    if (!preview.batches?.length) throw new HttpError(422, 'source_scope_empty', '所选原文范围为空；没有调用模型。');
    const connection = await this.connections.fromSnapshot(ownerId, request.connection_snapshot);
    let material=null;
    const joint=complete && request.source_context?.version>=2 && !assistantIntent;
    const frozen_template=request.prompt_snapshot?.templates?.character_generation?.value;
    if(request.source_context && complete) {
      const names=request.scope.target_names || [];
      const renderFinal=async evidence=>{
        const params={...request.parameters,frozen_template,target_names:names,prompt_version:promptVersion,text_state_version:textStateVersion};
        const messages=promptFor({ranges:[],evidence},0,1,params);
        const localPrompt=evidence.plain?'':request.parameters.instance_context?.prompt||'';
        const rendered=this.provider.prompts && request.prompt_snapshot
          ? this.provider.prompts.apply(messages,{snapshot:request.prompt_snapshot,purpose:'character_generation',localPrompt})
          : [...(localPrompt?[{role:'system',content:localPrompt}]:[]),...messages];
        return rendered;
      };
      const progress=async (coverage,message)=>{
        sourceState.coverage=coverage;
        if(typeof this.jobs.get==='function' && (await this.jobs.get(ownerId,job.id)).cancel_requested) {
          throw new HttpError(409,'cancelled','任务已取消。');
        }
        await this.jobs.event?.(ownerId,job.id,'progress',{stage:'character_source',source_coverage:coverage,
          message:message+' · 原文覆盖率 '+Math.floor(coverage.coverage_ratio*100)+'% · '+coverage.covered_chars.toLocaleString('en-US')+' / '+coverage.total_chars.toLocaleString('en-US')+' 字'});
      };
      material=await prepareCharacterSource({preview,request,renderFinal,progress,smallerWindow:sourceState.smallerWindow,
        read:args=>this.#readSource({job,request,connection,promptVersion,...args})});
      sourceState.estimatedTokens=material.estimatedTokens;
      // Only a single logical source goes through discovery and character
      // generation. No candidate quota can stop extraction partway through.
      preview.batches=[material];
    }
    const normalized = [];
    const failedBatches = [];
    const completedBatches = new Set();
    const seenCandidateNames = new Set();
    let frozenTargets=request.scope.target_names||[];
    if(!joint&&!frozenTargets.length&&Number(request.parameters.candidate_limit)>3){
      const planKey=digest(canonicalJson({source_revision:request.source_revision,ranges:preview.ranges,limit:request.parameters.candidate_limit,task:'discover_character_names'}));
      let plan=await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?',[job.id,-1]);
      if(!plan&&request.retry_of)plan=await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?',[request.retry_of,-1]);
      let discovered=plan?.result_json&&JSON.parse(plan.request_json).batch_key===planKey?JSON.parse(plan.result_json):null;
      if(!discovered){
        if(plan&&['requesting','unknown'].includes(plan.status)&&!request.explicit_retry)throw new HttpError(502,'provider_result_unknown','名单发现结果未知，不会自动重发。');
        await saveBatchRequest(this.db,job.id,-1,planKey,promptVersion);
        sourceState.pendingIndex=-1;
        const result=await this.provider.request({ownerId,connection,purpose:'character_generation',jobId:job.id,promptSnapshot:request.prompt_snapshot,maxTokens:request.parameters.max_tokens,temperature:0,jsonOutput:true,enableThinking:false,timeoutMs:120000,messages:[{role:'system',content:'只从原文发现明确出现的人物姓名，返回 JSON {"names":["姓名"]}。不得生成角色卡，不得凑数，不得发明姓名。按原文首次出现排序，数量不超过 candidate_limit。'},{role:'user',content:canonicalJson({task:'discover_character_names',candidate_limit:request.parameters.candidate_limit,source_ranges:material?.evidence.notes?material.evidence.promptRanges:preview.ranges.map(({text})=>({text})),...(material?.evidence.notes?{source_notes:material.evidence.notes}:{})})}]});
        sourceState.pendingIndex=null;
        if(['length','max_tokens'].includes(result.finish_reason))throw new HttpError(422,'generation_discovery_truncated','发现名单输出被截断，未冻结名单。');
        let names;
        try{names=JSON.parse(result.content).names;}catch{throw new HttpError(422,'generation_discovery_invalid','发现名单返回格式无效。');}
        if(!Array.isArray(names)||names.some((name)=>typeof name!=='string'||!name.trim()||!preview.ranges.some((range)=>range.text.includes(name.trim()))))throw new HttpError(422,'generation_discovery_invalid','发现名单包含原文未出现的姓名。');
        discovered={names:[...new Set(names.map((name)=>name.trim()))].slice(0,request.parameters.candidate_limit),usage:result.usage||null};
        await saveBatchResponse(this.db,job.id,-1,planKey,promptVersion,discovered);
      }
      frozenTargets=discovered.names;
      if(!frozenTargets.length)throw new HttpError(422,'generation_no_named_characters','原文范围内没有找到明确姓名，不会编造角色。');
      if(plan?.job_id!==job.id)await saveBatchResponse(this.db,job.id,-1,planKey,promptVersion,discovered);
    }
    const executionBatches = [];
    for (let bIndex = 0; bIndex < preview.batches.length; bIndex += 1) {
      const textBatch = preview.batches[bIndex];
      const targetNames = frozenTargets;
      if (!joint && Array.isArray(targetNames) && targetNames.length > 3) {
        const targetChunks = chunkTargetNames(targetNames);
        for (const chunk of targetChunks) {
          executionBatches.push({
            batch: textBatch,
            batchIndex: bIndex,
            targetNames: chunk
          });
        }
      } else {
        executionBatches.push({
          batch: textBatch,
          batchIndex: bIndex,
          targetNames: targetNames || null
        });
      }
    }
    const perRound = Math.min(request.parameters.candidate_limit, frozenTargets.length || MAX_CANDIDATES);
    // One initial call for all names. Each successful but incomplete reply
    // can require one more slot, bounded by the number still missing.
    if(joint && usePlan) while(executionBatches.length<perRound) executionBatches.push(executionBatches[0]);
    const batchesPerRound = executionBatches.length;
    const batchCount = batchesPerRound * rounds;
    const nameKey = name => String(name).trim().normalize('NFC').toLocaleLowerCase();
    const roundOf = index => Math.floor(index / batchesPerRound) + 1;
    const roundStats = [];
    // Model cards without ids get a fresh internal id when parsed. Match a replay by batch and name.
    const persistedKey = (card, index) => JSON.stringify([index, nameKey(card.fixed.name)]);
    const persistedCandidates = new Map(existing.map(row => {
      const data = JSON.parse(row.data_json);
      return [persistedKey(data.character,data.source?.batch_index),row.id];
    }));
    const persistNormalized=async()=>{
      const candidateIds = [];
    const candidateWrites = [];
    for (const { candidate, response } of normalized) {
      const key=persistedKey(candidate.character,candidate.batch_index);
      if(persistedCandidates.has(key)){candidateIds.push(persistedCandidates.get(key));continue;}
      if (request.retry_of && response.attempt_id) {
        const prior = await this.db.all("SELECT * FROM generation_candidates WHERE owner_id=? AND document_id=? AND json_extract(data_json,'$.attempt_id')=?", [ownerId, request.document_id, response.attempt_id]);
        const reusable = prior.find((row) => { const data = JSON.parse(row.data_json); return persistedKey(data.character,data.source?.batch_index) === key; });
        if (reusable) { persistedCandidates.set(key,reusable.id); candidateIds.push(reusable.id); continue; }
      }
      const id = randomUUID();
      const createdAt = now();
      const data = {
        version: 1,
        prompt_version: promptVersion,
        text_state_version: textStateVersion,
        request_id: request.request_id,
        job_id: job.id,
        status: 'ready',
        profile_policy: request.parameters.profile_policy || 'legacy_read',
        ...(request.parameters?.story_application_context ? { story_application_context: request.parameters.story_application_context } : {}),
        ...(request.parameters?.assistant_application_intent ? { assistant_application_intent: request.parameters.assistant_application_intent } : {}),
        logical_key: candidate.logical_key,
        character: candidate.character,
        citations: candidate.citations,
        initial_fields: candidate.initial_fields,
        inferred_fields: candidate.inferred_fields,
        field_evidence: candidate.field_evidence,
        ...(candidate.specified_name ? { specified_name: candidate.specified_name } : {}),
        omitted_fields: candidate.omitted_fields || [],
        conflicts: candidate.conflicts,
        source: {
          document_id: request.document_id,
          document_revision: request.source_revision,
          scope_mode: preview.mode || request.scope.mode,
          ...(preview.source_books?{source_books:preview.source_books}:{}),
          selected_chapter_indices: preview.selected_chapter_indices || [],
          batch_index: candidate.batch_index,
          ...(usePlan ? { round: roundOf(candidate.batch_index), max_rounds: rounds, multi_pick: multiPick } : {}),
          batch_count: batchCount,
          ...(material?{source_coverage:material.coverage}:{}),
          total_range_count: preview.ranges.length,
          successful_batch_count: completedBatches.size,
          completed_range_count: preview.batches.reduce((count, batch, index) => count + ([...completedBatches].some((group)=>executionBatches[group % batchesPerRound].batchIndex===index) ? batch.ranges.length : 0), 0),
          coverage_ratio: material ? material.coverage.coverage_ratio : Number((preview.batches.reduce((count, batch, index) => count + ([...completedBatches].some((group)=>executionBatches[group % batchesPerRound].batchIndex===index) ? batch.ranges.length : 0), 0) / Math.max(1, preview.ranges.length)).toFixed(6)),
          raw_hit_count: preview.raw_hit_count ?? 0,
          unique_hit_count: preview.unique_hit_count ?? 0,
          merged_range_count: preview.merged_range_count ?? preview.ranges.length,
          total_chars: preview.total_chars ?? 0,
          ranges: preview.ranges.map(({ document_id,document_revision,chapter_id,chapter_index,chapter_title,chapter_sha256,normalizer_version,start,end,char_count }) => definedObject({ document_id,document_revision,chapter_id,chapter_index,chapter_title,chapter_sha256,normalizer_version,start,end,char_count })),
          failed_batches: failedBatches
        },
        model: response.model || request.connection_snapshot.model,
        finish_reason: response.finish_reason || 'unknown',
        attempt_id: response.attempt_id || null,
        usage: response.usage || null,
        duration_ms: response.duration_ms ?? null,
        repair_attempt_id: response.repair_attempt_id || null,
        repair_usage: response.repair_usage || null
      };
      if(complete)data.character.extra={...data.character.extra,chuanshu:{...data.character.extra?.chuanshu,instance_active:true,profile_prepared:true,context_patterns:[String(data.character.fixed.name).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')]}};
      if(request.workspace_id)data.workspace_id=request.workspace_id;
      candidateWrites.push({sql:'INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',params:[id,ownerId,request.document_id,request.source_revision,requestHash,'ready',canonicalJson(data),createdAt]});
      candidateIds.push(id);
      persistedCandidates.set(key,id);
    }
    if (candidateWrites.length) await this.db.batch(candidateWrites);
      return candidateIds;
    };
    const diagnostic = (error, batchIndex, candidateIndex) => ({
      batch_index: batchIndex,
      ...(candidateIndex === undefined ? {} : { candidate_index: candidateIndex }),
      code: typeof error.code === 'string' ? error.code : 'generation_batch_failed',
      ...(error.details?.field_path || error.details?.path ? { field_path: String(error.details.field_path || error.details.path).slice(0, 160) } : {}),
      ...(error.details?.reason ? { reason: String(error.details.reason).slice(0, 100) } : {}),
      ...(Array.isArray(error.details?.issues) ? { issues: safeGenerationIssues(error.details.issues) } : {}),
      ...(Number.isInteger(error.details?.upstream_http_status) ? { upstream_http_status: error.details.upstream_http_status } : {})
    });
    let stopped = false;
    for (let round = 0; round < rounds && !stopped; round++) {
      if (multiPick) seenCandidateNames.clear();
      const beforeRound = normalized.length;
      const firstFailure = failedBatches.length;
      const pending = () => Math.max(0, perRound - seenCandidateNames.size);
      let priorCount=-1;
      for (let slot = 0; slot < batchesPerRound; slot++) {
        if(joint && slot && priorCount===seenCandidateNames.size) break;
        priorCount=seenCandidateNames.size;
        const index = round * batchesPerRound + slot;
        if(joint && typeof this.jobs.get==='function' && (await this.jobs.get(ownerId,job.id)).cancel_requested) throw new HttpError(409,'cancelled','任务已取消。');
        const { batch, targetNames: plannedNames } = executionBatches[slot];
        if (usePlan && !pending()) break;
        const targetNames = usePlan ? plannedNames.filter(name => !seenCandidateNames.has(nameKey(name))).slice(0,pending()) : plannedNames;
        if (usePlan && plannedNames.length && !targetNames.length) continue;
        const groupLimit = targetNames.length ? Math.min(targetNames.length,request.parameters.candidate_limit) : (usePlan ? pending() : request.parameters.candidate_limit);
        const evidence = batch.evidence || buildGenerationEvidence(batch.ranges);
        const exclude_names=joint && !frozenTargets.length ? normalized.slice(multiPick?beforeRound:0).map(({candidate})=>candidate.character.fixed.name) : [];
        try {
          const batchKey = digest(canonicalJson({ request_id: request.request_id, source_revision: request.source_revision,
            ...(material?{source_context:request.source_context,notes:evidence.notes||null,exclude_names}:{}),ranges: batch.ranges, parameters: {...request.parameters,candidate_limit:groupLimit}, target_names: targetNames, prompt_version: promptVersion }));
          let saved = await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?', [job.id, index]);
          if (!saved && request.retry_of) saved = await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?', [request.retry_of, index]);
          let response = saved?.result_json && JSON.parse(saved.request_json).batch_key === batchKey ? JSON.parse(saved.result_json) : null;
          const savedFromParent = Boolean(saved?.job_id && saved.job_id !== job.id);
          const inheritedRepairNeedsNewAttempt = Boolean(request.explicit_retry && savedFromParent && response && (
            (saved.repair_status === 'failed' && saved.repair_result_json)
            || (!saved.repair_result_json && (['requesting', 'unknown', 'failed'].includes(saved.repair_status) || saved.repair_request_json))
          ));
          const priorRejectedRepair = inheritedRepairNeedsNewAttempt && saved?.repair_status==='failed' ? saved : null;
          const hasSavedRepairAttempt = Boolean(saved?.repair_request_json || saved?.repair_result_json || saved?.repair_status) && !inheritedRepairNeedsNewAttempt;
          if (response && request.explicit_retry && !hasSavedRepairAttempt && !inheritedRepairNeedsNewAttempt) {
            try {
              const previous = parseGenerationOutput(response.content);
              const previousNames = (previous.candidates || []).map(rawCandidateName).filter(Boolean);
              const reusable=previous.candidates?.length && !previous.partial_output
                && previous.candidates.length<=request.parameters.candidate_limit
                && previous.candidates.every(raw=>{
                  try {
                    const resolved=resolveCard(raw,evidence,complete);
                    normalizeBackedCandidate(resolved,batch.ranges,index,{sparse:true,complete,completeness_mode:completenessMode,
                      candidate_names:previousNames,specified_names:specifiedNames(request),local_prompt:request.parameters.local_prompt || ''});
                    return true;
                  } catch (error) {
                    // Preserve good fields and let the normal missing-field pass handle this row.
                    return complete && repairableProfilePaths(error).length>0;
                  }
                });
              if (!reusable) response=null;
            } catch { response = null; }
          }
          if (!response) {
            if (saved?.job_id === job.id && ['requesting', 'unknown'].includes(saved.status)) throw new HttpError(502, 'provider_result_unknown', '原始角色生成请求结果未知；不会自动重发。');
            await saveBatchRequest(this.db, job.id, index, batchKey, promptVersion);
            sourceState.pendingIndex=index;
            response = await this.provider.request({
              ownerId, connection, purpose: 'character_generation', jobId: job.id, promptSnapshot: request.prompt_snapshot, localPrompt: evidence.plain?'':request.parameters.instance_context?.prompt||'',
              messages: promptFor(batch, index, batchCount, { ...request.parameters, frozen_template, exclude_names, candidate_limit:groupLimit, target_names: targetNames, prompt_version: promptVersion, text_state_version: textStateVersion }),
              maxTokens: request.parameters.max_tokens, temperature: request.parameters.temperature,
              topP: request.parameters.top_p,
              enableThinking: request.parameters.enable_thinking,
              reasoningEffort: request.parameters.thinking_effort,
              thinkingBudget: request.parameters.thinking_budget,
              jsonOutput: true, timeoutMs: 120000
            });
            await saveBatchResponse(this.db, job.id, index, batchKey, promptVersion, response);
            saved = await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?', [job.id, index]);
          } else if (savedFromParent) {
            const inheritedRepairState = inheritedRepairNeedsNewAttempt
              ? { repair_status: null, repair_request_json: null, repair_result_json: null, repair_error_json: null }
              : saved;
            await saveBatchResponse(this.db, job.id, index, batchKey, promptVersion, response, inheritedRepairState);
            saved = await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?', [job.id, index]);
          }
          sourceState.pendingIndex=null;
          if(material) sourceState.coverage=material.coverage;
          let parsed;
          try { parsed = parseGenerationOutput(response.content); }
          catch (error) {
            if (['length','max_tokens'].includes(response.finish_reason)) throw new HttpError(422, 'generation_response_truncated', '模型输出被截断，未完成的角色未保存。', { reason: 'output_token_limit' });
            throw error;
          }
          if (!Array.isArray(parsed?.candidates) || !parsed.candidates.length) throw new HttpError(422, 'generation_candidates_invalid', '模型没有返回人物候选。');
          if (parsed.partial_output || ['length','max_tokens'].includes(response.finish_reason)) failedBatches.push({ batch_index: index, code: 'generation_response_truncated', reason: 'complete_candidates_recovered' });
          const limit = usePlan ? Math.min(groupLimit, pending()) : Math.min(groupLimit, request.parameters.candidate_limit-normalized.length, MAX_CANDIDATES-normalized.length);
          if (parsed.candidates.length > limit) failedBatches.push({ batch_index: index, code: 'generation_candidate_limit' });
          const needsRepair = [];
          const candidateNames = [...new Set([...(targetNames || []), ...parsed.candidates.map(rawCandidateName).filter(Boolean)])];
          // A model can repeat an already completed name before the missing
          // one. Consume quota only for relevant unique names and keep the
          // original index for any subsequent field-only repair.
          const submittedNames=new Set();
          for (const [candidateIndex, raw] of parsed.candidates.entries()) {
            if(joint) {
              if (submittedNames.size>=limit) break;
              const name=rawCandidateName(raw) || String(raw?.fixed?.name ?? raw?.name ?? '').trim();
              const key=nameKey(name);
              if (name && (seenCandidateNames.has(key) || submittedNames.has(key) || (targetNames.length && !targetNames.includes(name)))) continue;
            } else if(candidateIndex>=limit) break;
            let resolved;
            try {
              resolved = resolveCard(raw,evidence,complete);
              const rawCard = resolved.character ?? resolved.card ?? {};
              const rawFixed = isRecord(rawCard.fixed) ? rawCard.fixed : rawCard;
              const rawName = rawFixed.name ?? rawCard.name;
              const allowedNames = targetNames?.length ? new Set(targetNames) : (request.scope.target_names?.length ? new Set(request.scope.target_names) : null);
              if (allowedNames && typeof rawName === 'string' && !allowedNames.has(rawName)) throw new HttpError(422, 'generation_target_mismatch', '该人物不是指定生成目标。');
              const candidate = normalizeBackedCandidate(resolved, batch.ranges, index, {
            sparse: [CHARACTER_GENERATION_PROMPT_VERSION,'character_generation_v10','character_generation_v9','character_generation_v8','character_generation_v7','character_generation_v6'].includes(promptVersion),
            complete,
            completeness_mode: completenessMode,
            candidate_names: candidateNames,
            specified_names: specifiedNames(request),
            local_prompt: request.parameters.local_prompt || ''
          });
              if (allowedNames && !allowedNames.has(candidate.character.fixed.name)) throw new HttpError(422, 'generation_target_mismatch', '该人物不是指定生成目标。');
              const candidateNormName = String(candidate.character.fixed.name).trim().normalize('NFC').toLocaleLowerCase();
              if (seenCandidateNames.has(candidateNormName)){failedBatches.push({batch_index:index,code:'generation_duplicate_character',name:candidate.character.fixed.name});continue;}
              seenCandidateNames.add(candidateNormName);
              submittedNames.add(candidateNormName);
              if (assistantIntent?.intent === 'add') candidate.logical_key = `assistant:${request.session_id}:${digest(request.request_id).slice(0, 24)}:${digest(candidate.character.fixed.name).slice(0, 12)}`;
              if (assistantIntent?.intent === 'refresh') {
                const aliases = request.parameters?.story_application_context?.artifact_aliases || [];
                const targetAlias = aliases.find((item) => String(item.character_id || '') === String(assistantIntent.target_character_id));
                candidate.logical_key = targetAlias?.logical_key || `character:${String(assistantIntent.target_character_id)}`;
              }
              normalized.push({ candidate, response: { model: response.model, finish_reason: response.finish_reason, usage: response.usage, attempt_id: response.attempt_id, duration_ms: response.duration_ms } });
              completedBatches.add(index);
            } catch (error) {
              const paths = complete ? repairableProfilePaths(error) : [];
              if (paths.length && resolved) {
                needsRepair.push({ candidateIndex, raw: resolved, paths });
                submittedNames.add(nameKey(rawCandidateName(resolved)));
              }
              else failedBatches.push(diagnostic(error, index, candidateIndex));
            }
          }
          if (needsRepair.length) {
            const repair = await this.#repairBatchCandidates({
              job, request, ownerId, connection, batch, batchIndex: index, batchKey, promptVersion,
              entries: needsRepair, savedBatch: saved, priorRejectedRepair, originalResponse: response
            });
            for (const item of repair.repaired || []) {
              const name=String(item.candidate.character.fixed.name).trim().normalize('NFC').toLocaleLowerCase();
              if(targetNames?.length&&!targetNames.includes(item.candidate.character.fixed.name)){failedBatches.push({batch_index:index,code:'generation_target_mismatch'});continue;}
              if(seenCandidateNames.has(name)){failedBatches.push({batch_index:index,code:'generation_duplicate_character'});continue;}
              seenCandidateNames.add(name);
              normalized.push(item);
              completedBatches.add(index);
            }
            for (const item of repair.failures || []) failedBatches.push(diagnostic(item.error, index, item.candidateIndex));
          }
        } catch (error) {
          if(error?.code==='provider_context_length_exceeded') throw error;
          failedBatches.push(diagnostic(error, index));
          if (error?.code === 'provider_result_unknown') {
            stopped = true;
            await persistNormalized();
            if(!normalized.length)throw error;
            break;
          }
        }
        await persistNormalized();
        if (typeof this.jobs.event === 'function') await this.jobs.event(ownerId,job.id,'progress',{
          stage:'characters', ...(material?{source_coverage:sourceState.coverage,
            message:'原文覆盖率 '+Math.floor(sourceState.coverage.coverage_ratio*100)+'% · 已生成 '+normalized.length+' 人'+(pending()?'，尚缺 '+pending()+' 人':'')}:{}), completed_batches:index+1, total_batches:batchCount,
          round:round+1, max_rounds:rounds, completed_candidates:normalized.length,
          completed_names:[...seenCandidateNames], target_names:frozenTargets
        });
        const lastFailure = failedBatches.at(-1);
        if (lastFailure?.batch_index === index && ['provider_result_unknown','provider_account_rejected','provider_auth_failed','provider_request_rejected','provider_timeout','job_cancelled'].includes(lastFailure.code)) {
          stopped = true;
          break;
        }
      }
      if(joint && !pending() && !stopped) {
        // A recovered short answer has no outstanding name quota.
        const remaining=failedBatches.slice(firstFailure).filter(item=>!['generation_target_mismatch','generation_duplicate_character','generation_candidate_limit'].includes(item.code));
        failedBatches.splice(firstFailure,failedBatches.length-firstFailure,...remaining);
      }
      roundStats.push({ round:round+1, generated:normalized.length-beforeRound, missing:pending() });
      if (multiPick && pending() && failedBatches.length === firstFailure) {
        failedBatches.push({batch_index:round*batchesPerRound, code:'generation_count_shortfall', expected_count:perRound, actual_count:seenCandidateNames.size, reason:'第 '+(round+1)+' 轮未生成足够候选'});
      }
      if (!multiPick && !pending()) {
        if (round > 0 && !stopped) failedBatches.splice(0, firstFailure);
        break;
      }
    }
    if (frozenTargets.length && !multiPick) {
      const missingTargets = frozenTargets.filter((name) => !seenCandidateNames.has(String(name).trim().normalize('NFC').toLocaleLowerCase()));
      if (missingTargets.length > 0) {
        failedBatches.push({
          batch_index: -1,
          code: 'generation_count_shortfall',
          reason: `缺少部分指定目标角色: ${missingTargets.join('、')}`,
          missing_targets: missingTargets,
          expected_count: frozenTargets.length,
          actual_count: normalized.length
        });
      }
    }
    if(!joint&&!request.scope.target_names?.length&&smallGroups&&frozenTargets.length<request.parameters.candidate_limit)failedBatches.push({batch_index:-1,code:'generation_source_names_insufficient',expected_limit:request.parameters.candidate_limit,available_names:frozenTargets});
    if (!normalized.length) {
      const unknown = failedBatches.some((batch) => batch.code === 'provider_result_unknown');
      const providerFailure = failedBatches.find((batch) => batch.code.startsWith('provider_'));
      const failureCode = unknown ? 'provider_result_unknown' : providerFailure?.code || 'generation_failed';
      const failureMessage = unknown ? 'AI 请求超时，上游结果未知；请先查询任务，重新生成可能再次计费。'
        : providerFailure?.code === 'provider_account_rejected' ? '当前 AI 网关的上游账号请求被拒绝（HTTP 403），没有返回角色资料。请检查当前连接的账户状态或权限。'
        : providerFailure ? `AI 服务请求未成功${providerFailure.upstream_http_status ? `（HTTP ${providerFailure.upstream_http_status}）` : ''}，没有返回角色资料。`
        : '角色资料暂未通过校验，模型结果已保存，可查看具体原因后重试。';
      throw new HttpError(unknown || providerFailure ? 502 : 422, failureCode, failureMessage, {
        retryable: failedBatches.some((batch) => batch.code === 'provider_retryable_error'), diagnostics: failedBatches
      });
    }
    if (usePlan && !multiPick && !frozenTargets.length && normalized.length < perRound && !failedBatches.length) {
      failedBatches.push({batch_index:-1,code:'generation_count_shortfall',expected_count:perRound,actual_count:normalized.length});
    }
    const status = failedBatches.length ? 'partial' : 'ready';
    if (assistantIntent) {
      const wanted = new Set((request.scope.target_names || []).map((name) => String(name).trim().normalize('NFC').toLocaleLowerCase()));
      const seen = new Set();
      for (const { candidate } of normalized) {
        const name = String(candidate.character?.fixed?.name || candidate.character?.name || '').trim().normalize('NFC').toLocaleLowerCase();
        if (!wanted.has(name) || seen.has(name)) throw new HttpError(422, 'generation_target_mismatch', '模型返回的人物名称与助手确认的生成目标不一致；候选未自动应用。', { target_names: request.scope.target_names });
        seen.add(name);
      }
      if (assistantIntent.intent === 'refresh' && (normalized.length !== 1 || !seen.has(String(request.scope.target_names[0]).trim().normalize('NFC').toLocaleLowerCase()))) {
        throw new HttpError(422, 'generation_refresh_candidate_missing', '刷新任务没有返回指定目标的完整候选；没有修改当前故事。');
      }
    }
    const candidateIds=await persistNormalized();
    const applications=await applyCandidates(candidateIds);
    let usage = null;
    try {
      const usageRows = await this.db.all('SELECT usage_json FROM usage_records WHERE job_id=? ORDER BY created_at', [job.id]);
      if (usageRows.length) usage = mergeProviderUsage(usageRows.map((row) => JSON.parse(row.usage_json)));
    } catch {}
    if (!usage) {
      const batchUsages = normalized.flatMap(({ response }) => [response?.usage, response?.repair_usage]).filter(Boolean);
      if (batchUsages.length) usage = mergeProviderUsage(batchUsages);
    }
    return { status:applications.some((item)=>item.status==='pending')?'partial':status, candidate_ids: candidateIds, request_id: request.request_id, failed_batches: failedBatches, applications,
      ...(material?{source_coverage:sourceState.coverage}:{}),
      ...(usePlan ? { rounds: roundStats, multi_pick: multiPick } : {}), ...(usage ? { usage } : {}) };
  }

  async autoApplyCandidate(ownerId,candidateId,storyId,{replace_existing=false}={}){
    const candidate=await this.getCandidate(ownerId,candidateId);
    const application=candidate.data.application||{};
    if(application.story_id===storyId&&application.story_revision_id)return {candidate_id:candidateId,artifact_id:application.artifact_id,status:'applied',story_revision:application.story_revision,story_revision_id:application.story_revision_id};
    if(candidate.status!=='ready')throw new HttpError(409,'candidate_not_applicable','作品角色卡已单独应用；请通过故事编辑器同步该修订。');
    if(!isCompleteProfilePolicy(candidate.data.profile_policy))throw new HttpError(409,'candidate_profile_incomplete','非完整资料策略生成的候选不会自动加入当前故事。');
    const frozen=candidate.data.story_application_context;
    if(!frozen||frozen.story_id!==storyId)throw new HttpError(409,'story_application_snapshot_missing','候选没有生成时的故事快照；请刷新故事后手动应用。');
    const assistantIntent = candidate.data.assistant_application_intent;
    const result=await this.applyCandidateToStory(ownerId,candidateId,{
      story_id:storyId,story_base_revision:frozen.revision,
      replace_existing:assistantIntent?.intent === 'refresh' ? true : replace_existing,
      ...(assistantIntent?.intent === 'refresh' ? { target_character_id: assistantIntent.target_character_id } : {}),
      present: true
    });
    return {candidate_id:candidateId,artifact_id:result.artifact.id,status:'applied',story_revision:result.story.revision,story_revision_id:result.story.revision_id};
  }

  async listCandidates(ownerId, documentId, limit = 40, workspaceId = '') {
    await this.library.getDocument(ownerId, documentId);
    const count = Math.max(1, Math.min(100, Number(limit) || 40));
    const rows = await this.db.all("SELECT * FROM generation_candidates WHERE owner_id=? AND document_id=? AND status IN ('ready','partial','applied') AND (?='' OR COALESCE(json_extract(data_json,'$.workspace_id'),?)=?) ORDER BY created_at DESC,id LIMIT ?", [ownerId,documentId,workspaceId,workspaceId,workspaceId,count]);
    const jobs = await this.db.all("SELECT id,status,error_json,result_json,created_at,updated_at FROM jobs WHERE owner_id=? AND kind='generation' AND json_extract(request_json,'$.document_id')=? AND (?='' OR COALESCE(json_extract(request_json,'$.workspace_id'),?)=?) ORDER BY created_at DESC LIMIT 8", [ownerId, documentId,workspaceId,workspaceId,workspaceId]);
    return {
      candidates: rows.map(({data_json,...row}) => ({...row,data:JSON.parse(data_json),data_hash:digest(data_json)})),
      jobs: jobs.map(({error_json,result_json,...row}) => ({...row,error:error_json ? JSON.parse(error_json) : null,result:result_json ? JSON.parse(result_json) : null}))
    };
  }

  async getAssistantDraftCandidate(ownerId,actionId,actionHash) {
    const id=`adc_${digest(`${ownerId}:${actionId}`).slice(0,40)}`;
    const row=await this.db.get('SELECT * FROM generation_candidates WHERE id=? AND owner_id=?',[id,ownerId]);
    if(!row)return null;
    if(row.request_hash!==actionHash)throw new HttpError(409,'assistant_action_request_conflict','该角色候选已关联不同的助手内容。');
    return {...row,data:JSON.parse(row.data_json)};
  }

  async saveAssistantDraftCandidate(ownerId,{story,actionId,actionHash,prepared}) {
    const prior=await this.getAssistantDraftCandidate(ownerId,actionId,actionHash);
    if(prior)return prior;
    if(!validateCard(prepared.card).valid||!inspectProfileCompleteness(prepared.card,{mode:'new_complete'}).valid)throw new HttpError(422,'generation_card_incomplete','角色候选资料不完整。');
    const id=`adc_${digest(`${ownerId}:${actionId}`).slice(0,40)}`;
    const data={workspace_id:story.workspace_id,status:'ready',profile_policy:'complete',logical_key:`assistant-draft:${id}`,character:prepared.card,citations:prepared.citations,field_evidence:prepared.field_evidence,inferred_fields:prepared.inferred_fields,initial_fields:prepared.initialFields,omitted_fields:[],conflicts:[],origin:{type:'assistant_draft',action_id:actionId,action_hash:actionHash},assistant_application_intent:{intent:'add',story_id:story.id},source:{document_id:story.document_id,document_revision:story.state.source_binding.document_revision},story_application_context:{story_id:story.id,revision:story.revision,revision_id:story.current_revision_id,branch_id:story.current_branch_id,generation_epoch:story.state.generation_epoch}};
    await this.db.run(`INSERT OR IGNORE INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at)
      SELECT ?,?,?,?,?,'ready',?,? WHERE EXISTS(SELECT 1 FROM sessions WHERE id=? AND owner_id=? AND current_revision_id=? AND current_branch_id=? AND generation_epoch=? AND deleted_at IS NULL)
      AND EXISTS(SELECT 1 FROM documents WHERE id=? AND owner_id=? AND source_revision=? AND status='ready')`,[id,ownerId,story.document_id,story.state.source_binding.document_revision,actionHash,canonicalJson(data),now(),story.id,ownerId,story.current_revision_id,story.current_branch_id,story.state.generation_epoch,story.document_id,ownerId,story.state.source_binding.document_revision]);
    const saved=await this.getAssistantDraftCandidate(ownerId,actionId,actionHash);
    if(!saved)throw new HttpError(409,'archive_action_stale','故事或原文已变化，未加入候选。');
    return saved;
  }

  async getCandidate(ownerId, id) {
    const row = await this.db.get('SELECT * FROM generation_candidates WHERE id=? AND owner_id=?', [id,ownerId]);
    if (!row) throw new HttpError(404, 'candidate_not_found', '角色候选不存在。');
    return { ...row, data: JSON.parse(row.data_json), data_hash: digest(row.data_json) };
  }

  async editCandidate(ownerId, id, payload = {}, revisionGuard = null) {
    const candidate = await this.getCandidate(ownerId, id);
    if (candidate.status === 'applied') {
      throw new HttpError(409, 'candidate_already_applied', '候选已应用到名册，不可编辑。');
    }
    if (!['ready', 'partial'].includes(candidate.status)) {
      throw new HttpError(409, 'candidate_not_editable', '只有待审核的完整或部分候选可以编辑。');
    }
    const currentDataHash = candidate.data_hash;
    if (typeof payload.base_data_hash !== 'string' || !payload.base_data_hash) {
      throw new HttpError(409, 'candidate_version_required', '保存候选前必须携带打开编辑器时读取的版本；请刷新后重试。');
    }
    if (payload.base_data_hash !== currentDataHash) {
      throw new HttpError(409, 'candidate_version_conflict', '候选资料已被其他操作修改，请刷新后重试。');
    }
    if (Object.hasOwn(payload, 'data') || Object.hasOwn(payload, 'candidate')) {
      throw new HttpError(400, 'candidate_edit_shape_invalid', '编辑请求只能包含角色卡字段，不能提交候选存储对象。');
    }
    const data = candidate.data;
    if (payload.story_id) {
      const candidateStoryId = data.story_application_context?.story_id || data.assistant_application_intent?.story_id;
      if (candidateStoryId && String(candidateStoryId) !== String(payload.story_id)) {
        throw new HttpError(403, 'candidate_story_mismatch', '候选与指定故事不匹配，禁止跨故事修改。');
      }
    }
    if (payload.source_revision && candidate.source_revision !== payload.source_revision) {
      throw new HttpError(409, 'source_revision_changed', '原文版本已变化，未保存候选修改。');
    }

    let updatedCharacter = structuredClone(data.character || {});
    if (payload.character && typeof payload.character === 'object') {
      const conversion = toGroupedCard(payload.character);
      if (!conversion.success) throw new HttpError(422, 'candidate_card_invalid', '高级 JSON 不符合角色卡格式。', { diagnostics: conversion.diagnostics });
      updatedCharacter = conversion.payload;
    }
    assertCandidateIdentityUnchanged(candidate, payload, updatedCharacter);
    if (payload.fixed && typeof payload.fixed === 'object') {
      updatedCharacter.fixed = { ...updatedCharacter.fixed, ...payload.fixed };
    }
    if (payload.name !== undefined) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.name = String(payload.name).trim();
    }
    if (payload.age !== undefined) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.age = payload.age;
    }
    if (payload.mbti !== undefined) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.mbti = payload.mbti;
    }
    if (payload.role !== undefined) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.role = payload.role;
    }
    if (payload.background !== undefined) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.background = payload.background;
    }
    if (payload.description !== undefined) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.description = payload.description;
    }
    if (Array.isArray(payload.personalityKeywords)) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.personalityKeywords = payload.personalityKeywords;
    }
    if (Array.isArray(payload.identityKeywords)) {
      updatedCharacter.fixed = updatedCharacter.fixed || {};
      updatedCharacter.fixed.identityKeywords = payload.identityKeywords;
    }
    if (payload.variable && typeof payload.variable === 'object') {
      updatedCharacter.variable = { ...updatedCharacter.variable, ...payload.variable };
    }
    if (payload.temporary && typeof payload.temporary === 'object') {
      updatedCharacter.temporary = { ...updatedCharacter.temporary, ...payload.temporary };
    }

    if (updatedCharacter.variable?.possibilities !== undefined)
      updatedCharacter.variable.possibilities = normalizePossibilities(updatedCharacter.variable.possibilities);
    if (updatedCharacter.variable?.memories !== undefined) {
      const old = candidate.data.character.variable?.memories || [];
      const entries = updatedCharacter.variable.memories;
      if (!Array.isArray(entries)) throw new HttpError(422,'memory_invalid','记忆必须为列表。');
      updatedCharacter.variable.memories = entries.map((entry,index)=>{
        const text = typeof entry==='string' ? entry.trim() : String(entry?.text||'').trim();
        if (!text || Array.from(text).length>240) throw new HttpError(422,'memory_invalid','每条记忆限 1 至 240 字。');
        const prior=old.find(item=>item?.id && item.id===entry?.id || (item?.text??item)===text);
        if (prior && (prior.text??prior)===text) return structuredClone(prior);
        // Only the internal confirmation guard can allocate an ID in advance.
        // Never trust an ID supplied by an ordinary edit request or a model.
        const added=index>=old.length && revisionGuard?.expectedCharacter?.variable?.memories?.[index];
        const assigned=added?.source==='manual' && added.text===text && added.id===entry?.id ? added.id : null;
        return {id:prior?.id || assigned || randomUUID(),source:'manual',text};
      });
    }
    const conversion = toGroupedCard(updatedCharacter);
    if (!conversion.success) throw new HttpError(422, 'candidate_card_invalid', '编辑后的角色卡格式无效。', { diagnostics: conversion.diagnostics });
    const grouped = conversion.payload;
    const cardValidation = validateCard(grouped);
    if (!cardValidation.valid) {
      throw new HttpError(422, 'candidate_card_invalid', '编辑后的角色卡格式无效。', { diagnostics: cardValidation.diagnostics });
    }

    if (revisionGuard && !sameCanonicalValue(grouped, revisionGuard.expectedCharacter)) {
      throw new HttpError(409, 'candidate_preview_conflict', '角色卡规范化后与确认的预览不一致，未保存修改。');
    }
    const changedPaths = changedCardPaths(candidate.data.character || {}, grouped);
    const editableRoots = ['fixed', 'temporary', 'variable', 'media'];
    const unsupportedChanges = changedPaths.filter((path) => !editableRoots.some((root) => path === root || path.startsWith(`${root}.`)));
    if (unsupportedChanges.length) {
      throw new HttpError(422, 'candidate_identity_locked', '候选的身份和服务端扩展字段由系统绑定，不能通过高级 JSON 修改。', { field_paths: unsupportedChanges.slice(0, 32) });
    }
    const removedFields = changedPaths.filter((path) => valueAt(grouped, path) === undefined);
    if (removedFields.length) {
      throw new HttpError(422, 'candidate_card_invalid', '请用对应类型的空值清除字段，不能从高级 JSON 中删除角色卡字段。', { field_paths: removedFields.slice(0, 32) });
    }
    const editedAt = now();
    const manualAnchor = manualCandidateAnchor(data);
    if (changedPaths.length) {
      data.field_evidence = (data.field_evidence || []).filter((claim) => !changedPaths.some((path) => pathsOverlap(String(claim?.field || ''), path)));
      data.initial_fields = (data.initial_fields || []).filter((claim) => !changedPaths.some((path) => pathsOverlap(String(typeof claim === 'string' ? claim : claim?.field || ''), path)));
      data.inferred_fields = (data.inferred_fields || []).filter((claim) => !changedPaths.some((path) => pathsOverlap(String(claim?.field || ''), path)));
      const manualEdits = (data.manual_edits || []).filter((claim) => !changedPaths.some((path) => pathsOverlap(String(claim?.field || ''), path)));
      for (const field of changedPaths) manualEdits.push({ field, source: 'manual', edited_at: editedAt, ...(manualAnchor ? { known_from: manualAnchor } : {}) });
      data.manual_edits = manualEdits;
    }
    data.character = grouped;
    data.edited_at = editedAt;
    data.base_data_hash = currentDataHash;
    data.edit_provenance = { source: 'manual', changed_paths: changedPaths, edited_at: editedAt, previous_data_hash: currentDataHash };
    const newDataJson = canonicalJson(data);
    const receipt = {
      candidate_id: id,
      action: 'edit_candidate',
      previous_hash: currentDataHash,
      new_hash: digest(newDataJson),
      edited_at: data.edited_at,
      source: 'manual',
      changed_paths: changedPaths
    };
    // A generated edit may have waited for confirmation while the candidate,
    // its source or its bound story changed. Check those pins in the same CAS.
    const guards = ['status=?'];
    const pins = [revisionGuard?.status ?? candidate.status];
    if (revisionGuard) {
      guards.push('document_id=? AND source_revision=? AND EXISTS (SELECT 1 FROM documents d WHERE d.id=generation_candidates.document_id AND d.owner_id=generation_candidates.owner_id AND d.source_revision=generation_candidates.source_revision)');
      pins.push(revisionGuard.document_id, revisionGuard.source_revision);
      if (revisionGuard.story_id) {
        guards.push('EXISTS (SELECT 1 FROM sessions s WHERE s.owner_id=generation_candidates.owner_id AND s.id=? AND s.current_revision_id=? AND s.current_branch_id=? AND s.deleted_at IS NULL)');
        pins.push(revisionGuard.story_id, revisionGuard.revision_id, revisionGuard.branch_id);
      }
    }
    const update = await this.db.run(
      "UPDATE generation_candidates SET data_json=? WHERE id=? AND owner_id=? AND status IN ('ready','partial') AND data_json=? AND " + guards.join(' AND '),
      [newDataJson, id, ownerId, candidate.data_json, ...pins]
    );
    if (update?.changes !== 1) {
      throw new HttpError(409, 'candidate_version_conflict', '候选资料已被其他操作修改，请刷新后重试。');
    }
    return { ...candidate, data_json: newDataJson, data, data_hash: digest(newDataJson), receipt };
  }

  async #prepareCandidateArtifact(ownerId, id, { base_revision, replace_existing = false, expected_alias = undefined, skip_name_matching = false } = {}) {
    if (typeof replace_existing !== 'boolean') throw new HttpError(400, 'replacement_mode_invalid', '替换角色卡选项必须是布尔值。');
    const candidate = await this.getCandidate(ownerId, id);
    if (candidate.status !== 'ready') throw new HttpError(409, 'candidate_not_applicable', '只有完整候选可以应用。');
    if (base_revision == null || !Number.isSafeInteger(Number(base_revision)) || Number(base_revision) < 0) throw new HttpError(400, 'base_revision_required', '应用候选时必须提供当前角色版本。');
    const document = await this.library.getDocument(ownerId, candidate.document_id);
    if (document.source_revision !== candidate.source_revision) throw new HttpError(409, 'source_revision_changed', '候选引用的原文版本已变化，不能应用。');
    if (candidate.data.source?.source_books?.length) {
      await this.library.generationBooks(ownerId,candidate.data.workspace_id,document,candidate.data.source.source_books);
    }
    let logicalKey = String(candidate.data.logical_key || '').trim();
    if (!logicalKey || logicalKey.length > 240) throw new HttpError(409, 'candidate_key_invalid', '角色候选逻辑键无效。');
    let current = await this.db.get(`SELECT a.*,x.deleted_at AS alias_deleted_at,x.metadata_revision AS alias_metadata_revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id
      WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?`, [ownerId,candidate.document_id,logicalKey]);
    if(current?.alias_deleted_at)throw new HttpError(409,'artifact_deleted','该作品卡 alias 已移入回收站；请显式恢复后再应用候选。');
    if(current?.status==='draft')throw new HttpError(409,'artifact_profile_draft','该作品角色卡仍是资料草稿；请先补全或显式选择其他角色卡。');
    if (!current && !skip_name_matching) {
      const rows = await this.db.all(`SELECT a.*,x.deleted_at AS alias_deleted_at,x.metadata_revision AS alias_metadata_revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id
        WHERE x.owner_id=? AND x.document_id=? AND x.deleted_at IS NULL AND a.status='ready'`, [ownerId,candidate.document_id]);
      const targetName = String(candidate.data.character?.fixed?.name || '').trim().toLocaleLowerCase();
      const matching = rows.filter((row) => {
        try { return String(JSON.parse(row.data_json)?.fixed?.name || '').trim().toLocaleLowerCase() === targetName; }
        catch { return false; }
      });
      if (matching.length === 1) { current = matching[0]; logicalKey = current.logical_key; }
    }
    if (current) {
      const currentName = String(JSON.parse(current.data_json)?.fixed?.name || '').trim().toLocaleLowerCase();
      const candidateName = String(candidate.data.character?.fixed?.name || '').trim().toLocaleLowerCase();
      if (currentName && candidateName && currentName !== candidateName) throw new HttpError(409, 'candidate_key_conflict', '角色逻辑键已对应另一姓名，候选没有应用。');
    }
    const actualRevision = current ? Number(current.revision) : 0;
    if (expected_alias !== undefined && ((current?.id || null) !== (expected_alias?.id || null) || actualRevision !== Number(expected_alias?.revision || 0)
      || (expected_alias?.metadata_revision != null && Number(current?.alias_metadata_revision || 0) !== Number(expected_alias.metadata_revision)))) {
      throw new HttpError(409, 'artifact_revision_conflict', '生成期间作品角色卡已变化；候选没有写入。');
    }
    if (actualRevision !== Number(base_revision)) throw new HttpError(409, 'artifact_revision_conflict', '角色资料已更新，请先刷新再应用候选。');

    const artifactId = randomUUID();
    const revision = actualRevision + 1;
    const currentCharacter = current ? JSON.parse(current.data_json) : null;
    const character = mergeCharacterRevision(replace_existing ? null : currentCharacter, candidate.data, { artifactId, revision });
    if (replace_existing && currentCharacter) {
      character.id = currentCharacter.id;
      character.extra = { ...preservedRecord(currentCharacter.extra), ...preservedRecord(character.extra) };
      delete character.character_state;
    }
    if (!validateCard(character).valid) throw new HttpError(409, 'candidate_card_invalid', '候选角色卡无法安全应用。');
    const encoded = canonicalJson(character);
    if (Buffer.byteLength(encoded) > 2 * 1024 * 1024) throw new HttpError(413, 'card_too_large', '角色资料不能超过 2 MiB。');
    const stamp = now();
    const fingerprint = digest(encoded);
    const candidateData = { ...candidate.data, logical_key: logicalKey, status: 'applied', application: { artifact_id: artifactId, revision, applied_at: stamp } };
    const statements = [
      { sql: 'INSERT INTO artifacts(id,owner_id,document_id,logical_key,fingerprint,revision,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)', params: [artifactId,ownerId,candidate.document_id,logicalKey,fingerprint,revision,'ready',encoded,stamp] },
      current
        ? { sql: 'UPDATE artifact_aliases SET artifact_id=?,updated_at=?,metadata_revision=metadata_revision+1 WHERE owner_id=? AND document_id=? AND logical_key=? AND artifact_id=? AND metadata_revision=? AND deleted_at IS NULL', params: [artifactId,stamp,ownerId,candidate.document_id,logicalKey,current.id,Number(current.alias_metadata_revision)], expectChanges: 1 }
        : {
          sql: `INSERT INTO artifact_aliases(owner_id,document_id,logical_key,artifact_id,updated_at)
            SELECT ?,?,?,?,?
            WHERE NOT EXISTS (SELECT 1 FROM artifact_aliases WHERE owner_id=? AND document_id=? AND logical_key=?)`,
          params: [ownerId,candidate.document_id,logicalKey,artifactId,stamp,ownerId,candidate.document_id,logicalKey],
          expectChanges: 1
        },
    ];
    return { candidate, artifact: { id: artifactId, owner_id: ownerId, document_id: candidate.document_id, logical_key: logicalKey, fingerprint, revision, status: 'ready', data: character }, candidateData, statements };
  }

  #candidateAppliedStatement(ownerId, candidate, candidateData) {
    return { sql: "UPDATE generation_candidates SET status='applied',data_json=? WHERE id=? AND owner_id=? AND status='ready' AND data_json=?", params: [canonicalJson(candidateData),candidate.id,ownerId,candidate.data_json], expectChanges: 1 };
  }

  async applyCandidate(ownerId, id, { base_revision, replace_existing = false } = {}) {
    const prepared = await this.#prepareCandidateArtifact(ownerId, id, { base_revision, replace_existing });
    const statements = [...prepared.statements, this.#candidateAppliedStatement(ownerId, prepared.candidate, prepared.candidateData)];
    try { await this.db.batch(statements); }
    catch (error) {
      if (error.code === 'EXPECT_CHANGES' || String(error.code || '').startsWith('SQLITE_CONSTRAINT') || (error.code === 'ERR_SQLITE_ERROR' && /constraint/i.test(error.message))) {
        throw new HttpError(409, 'artifact_revision_conflict', '角色资料或候选已被其他操作更新。');
      }
      throw error;
    }
    return { candidate_id: id, artifact: await this.cards.getArtifact(ownerId, prepared.artifact.id) };
  }

  async applyCandidateToStory(ownerId, id, payload = {}, { additionalStatements = [] } = {}) {
    if (!this.stories) throw new HttpError(503, 'story_store_unavailable', '故事服务不可用。');
    if (!Array.isArray(additionalStatements)) throw new TypeError('additionalStatements must be an array.');
    const storyId = String(payload.story_id || '').trim();
    if (!storyId) throw new HttpError(400, 'story_id_required', '请指定要同步角色的故事。');
    if (!Number.isSafeInteger(Number(payload.story_base_revision)) || Number(payload.story_base_revision) < 0) throw new HttpError(400, 'story_base_revision_required', '应用候选时必须提供当前故事修订。');
    if (payload.allow_story_rebase != null && typeof payload.allow_story_rebase !== 'boolean') throw new HttpError(400, 'story_rebase_invalid', '故事候选重基准选项必须是布尔值。');
    const candidate = await this.getCandidate(ownerId, id);
    if (candidate.status !== 'ready') throw new HttpError(409, 'candidate_not_applicable', '只有尚未应用的完整候选可以原子同步到故事。');
    const story = await this.stories.get(ownerId, storyId);
    if (story.document_id !== candidate.document_id) throw new HttpError(422, 'artifact_document_mismatch', '候选角色和故事不属于同一作品。');
    const frozen = candidate.data.story_application_context;
    if (frozen) {
      const frozenHeadChanged = frozen.story_id !== story.id || Number(frozen.revision) !== story.revision || frozen.revision_id !== story.current_revision_id
        || frozen.branch_id !== story.current_branch_id || Number(frozen.generation_epoch) !== Number(story.state.generation_epoch || 0)
        || Number(payload.story_base_revision) !== Number(frozen.revision);
      if (frozenHeadChanged && payload.allow_story_rebase !== true) {
        throw new HttpError(409, 'story_revision_conflict', '生成候选后故事修订、分支或运行代次已变化；没有应用候选。');
      }
    }
    if (Number(payload.story_base_revision) !== story.revision) throw new HttpError(409, 'story_revision_conflict', '故事已更新，请刷新后再应用候选。');

    const assistantIntent = candidate.data.assistant_application_intent || null;
    let targetCharacterId = String(payload.target_character_id || '').trim();
    const candidateName = String(candidate.data.character?.fixed?.name || candidate.data.character?.name || '').trim();
    const normalizeName = (value) => String(value || '').trim().normalize('NFC').toLocaleLowerCase();
    if (assistantIntent?.intent === 'refresh') {
      if (targetCharacterId !== String(assistantIntent.target_character_id || '')) throw new HttpError(409, 'character_refresh_target_changed', '刷新任务的稳定角色 ID 与候选冻结目标不一致。');
    } else if (assistantIntent?.intent === 'add') {
      if (targetCharacterId) throw new HttpError(409, 'character_add_target_invalid', '新增角色卡不能指定刷新目标。');
      if (story.state.world.characters.some((item) => normalizeName(item.fixed?.name || item.name) === normalizeName(candidateName))) throw new HttpError(409, 'character_add_target_exists', '名册中已经有同名角色；新增候选未应用。');
      if (story.state.world.characters.some((item) => String(item.id) === String(candidate.data.character?.id || ''))) throw new HttpError(409, 'character_id_conflict', '候选角色 ID 已在名册中；没有应用。');
      targetCharacterId = '';
    } else if (!targetCharacterId && frozen) {
      const stableId = String(candidate.data.character?.id || '');
      const byId = frozen.characters.find((item) => String(item.id) === stableId);
      const byName = frozen.characters.filter((item) => normalizeName(item.name) === normalizeName(candidateName));
      const selected = byId || (byName.length === 1 ? byName[0] : null);
      if (!byId && byName.length > 1) throw new HttpError(409, 'character_name_ambiguous', '冻结的故事名册中存在同名角色，请重新生成并在名册中指定稳定角色 ID。');
      targetCharacterId = String(selected?.id || '');
    }
    let targetIndex = -1;
    if (targetCharacterId) {
      targetIndex = story.state.world.characters.findIndex((item) => String(item.id) === targetCharacterId);
      if (targetIndex < 0) throw new HttpError(409, 'character_target_changed', '候选的目标角色已不在当前名册中；没有应用。');
      const target = story.state.world.characters[targetIndex];
      if (normalizeName(target.fixed?.name || target.name) !== normalizeName(candidateName)) throw new HttpError(422, 'character_refresh_identity_mismatch', '候选姓名与指定的名册角色不匹配。');
      if (frozen) {
        const frozenCharacter = frozen.characters.find((item) => String(item.id) === targetCharacterId);
        if (!frozenCharacter) throw new HttpError(409, 'character_target_changed', '候选的目标角色不在冻结的名册中；没有应用。');
        const currentLocks = effectiveCharacterFieldLocks(target, story.current_branch_id);
        if (digest(canonicalJson(currentLocks)) !== frozenCharacter.field_locks_hash) throw new HttpError(409, 'character_field_locks_changed', '目标角色字段锁已变化；没有应用候选。');
      }
    } else {
      const sameId = story.state.world.characters.find((item) => String(item.id) === String(candidate.data.character?.id || ''));
      if (sameId) {
        targetIndex = story.state.world.characters.indexOf(sameId);
        targetCharacterId = String(sameId.id);
      } else {
        const sameName = story.state.world.characters.filter((item) => normalizeName(item.fixed?.name || item.name) === normalizeName(candidateName));
        if (sameName.length > 1) throw new HttpError(409, 'character_name_ambiguous', '故事名册存在多个同名角色，请指定要更新的角色。');
        if (sameName.length === 1) {
          targetIndex = story.state.world.characters.indexOf(sameName[0]);
          targetCharacterId = String(sameName[0].id);
        }
      }
    }

    const expectedAlias = frozen ? (() => {
      const aliases = Array.isArray(frozen.artifact_aliases) ? frozen.artifact_aliases : [];
      if (assistantIntent?.intent === 'add') return { id: null, revision: 0, metadata_revision: 0 };
      if (assistantIntent?.intent === 'refresh') {
        const byCharacter = aliases.filter((item) => item.status === 'ready' && String(item.character_id || '') === String(assistantIntent.target_character_id));
        if (byCharacter.length > 1) throw new HttpError(409, 'character_refresh_alias_ambiguous', '刷新目标关联了多个作品角色卡 alias。');
        if (byCharacter.length === 1) return { id: byCharacter[0].id, revision: Number(byCharacter[0].revision || 0), metadata_revision: byCharacter[0].metadata_revision };
      }
      const readyAliases=aliases.filter((item)=>item.status==='ready');
      const direct = readyAliases.find((item) => item.logical_key === candidate.data.logical_key);
      const named = direct ? [direct] : readyAliases.filter((item) => normalizeName(item.name) === normalizeName(candidateName));
      if (named.length > 1) throw new HttpError(409, 'character_name_ambiguous', '冻结的作品角色卡中存在同名角色，无法自动选择更新目标。');
      return named.length ? { id: named[0].id, revision: Number(named[0].revision || 0), metadata_revision: named[0].metadata_revision } : { id: null, revision: 0, metadata_revision: 0 };
    })() : undefined;
    const artifactBaseRevision = payload.artifact_base_revision ?? payload.base_revision ?? expectedAlias?.revision;
    const prepared = await this.#prepareCandidateArtifact(ownerId, id, {
      base_revision: artifactBaseRevision,
      replace_existing: payload.replace_existing === true,
      expected_alias: expectedAlias,
      skip_name_matching: assistantIntent?.intent === 'add'
    });
    if (isCompleteProfilePolicy(candidate.data.profile_policy)) assertProfileComplete(prepared.artifact.data, completenessModeForProfilePolicy(candidate.data.profile_policy));
    if (targetIndex < 0 && story.state.world.characters.length >= 100) throw new HttpError(409, 'character_limit', '单个故事最多加入 100 名角色。');

    const nextState = structuredClone(story.state);
    const world = nextState.world;
    const characterData = structuredClone(prepared.artifact.data);
    if (targetIndex >= 0) {
      world.characters[targetIndex] = refreshStoryCharacter(world.characters[targetIndex], characterData, { branchId: story.current_branch_id });
    } else {
      if (world.characters.some((item) => String(item.id) === String(characterData.id))) throw new HttpError(409, 'character_id_conflict', '候选角色 ID 已在名册中；没有应用。');
      characterData.present = payload.present !== false;
      placeNewRosterCharacter(world, characterData);
      if (characterData.temporary) characterData.temporary.present = characterData.present;
      if (payload.scene_participation_mode === 'remote') characterData.sceneParticipation = { mode: 'remote' };
      world.characters.push(characterData);
    }
    world.known_character_ids = world.characters.map((item) => String(item.id));
    if (prepared.artifact.data.extra?.chuanshu?.instance_active) {
      world.character_policy = 'rumu-runtime-v2';
      world.character_refresh_interval = world.character_refresh_interval || 12;
    }
    nextState.artifact_pins = nextState.artifact_pins || {};
    nextState.artifact_pins[prepared.artifact.logical_key] = { artifact_id: prepared.artifact.id, revision: prepared.artifact.revision, fingerprint: prepared.artifact.fingerprint };
    nextState.generation_epoch = Number(story.state.generation_epoch || 0) + 1;
    nextState.world.messages = Array.isArray(nextState.world.messages) ? nextState.world.messages : [];
    nextState.world.messages.push({ id: randomUUID(), role: 'assistant', type: 'edit', content: targetIndex >= 0 ? '已应用完整角色资料并同步当前故事。' : '已应用完整角色资料并加入当前故事名册。', timestamp: now(), character_id: String(targetCharacterId || characterData.id), artifact_id: prepared.artifact.id });

    const nextRevision = story.revision + 1;
    const revisionId = randomUUID();
    const candidateData = {
      ...prepared.candidateData,
      application: {
        ...prepared.candidateData.application,
        story_id: story.id,
        story_revision: nextRevision,
        story_revision_id: revisionId,
        branch_id: story.current_branch_id
      }
    };
    const statements = [...prepared.statements, this.#candidateAppliedStatement(ownerId, prepared.candidate, candidateData), ...additionalStatements];
    const updatedStory = await this.stories.commitPreparedRevision(ownerId, story, nextState, { kind: 'character_candidate_apply', statements, revisionId });
    const artifact = await this.cards.getArtifact(ownerId, prepared.artifact.id);
    return { candidate_id: id, artifact, story: updatedStory, application: candidateData.application };
  }

  async deleteCandidate(ownerId, id) {
    const result = await this.db.run('DELETE FROM generation_candidates WHERE id=? AND owner_id=?', [id, ownerId]);
    if (!result || result.changes === 0) throw new HttpError(404, 'candidate_not_found', '角色候选不存在。');
    return { success: true, id };
  }

  async clearCandidates(ownerId, documentId, workspaceId='') {
    if(workspaceId){
      await this.library.getWorkspace(ownerId,workspaceId);
      if(!documentId)throw new HttpError(400,'document_required','请选择需要清空的作品。');
      await this.db.run("DELETE FROM generation_candidates WHERE owner_id=? AND document_id=? AND COALESCE(json_extract(data_json,'$.workspace_id'),?)=? AND EXISTS (SELECT 1 FROM workspace_documents WHERE workspace_id=? AND document_id=?)",[ownerId,documentId,workspaceId,workspaceId,workspaceId,documentId]);
    }else if (documentId) {
      await this.db.run('DELETE FROM generation_candidates WHERE owner_id=? AND document_id=?', [ownerId, documentId]);
    } else {
      await this.db.run('DELETE FROM generation_candidates WHERE owner_id=?', [ownerId]);
    }
    return { success: true };
  }
}
