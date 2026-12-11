import { normalizeChapterSegments } from '../../shared/domain/chapter-segment-navigation.mjs';
import { promptMessage, PromptService } from './retired-prompts.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { codepointLength, sliceCodepoints } from '../../shared/domain/source-text.mjs';
import { CHAPTER_PREPARATION_SCHEMA_VERSION } from '../fixtures/retired-preparation-schema.mjs';
import { HttpError } from '../../server/http/errors.mjs';
import { mergeProviderUsage } from '../../server/services/token-usage.mjs';
import { sanitizeAndParseJson } from '../../server/http/json-repair.mjs';

const now = () => new Date().toISOString();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const SCHEMA_VERSION = CHAPTER_PREPARATION_SCHEMA_VERSION;
const PROMPT_REVISION = 'chapter-preparation-prompt-v9';
const MAX_SELECTED_CHAPTERS = 24;
const MAX_TOTAL_CHARS = 500_000;
const MAX_BATCH_CHARS = 24_000;
const MAX_BATCHES = 64;
const MAX_BATCH_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;

function fail(status, code, message, details) {
  throw new HttpError(status, code, message, details);
}

function requiredString(value, field, max = 4000) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) fail(422, 'chapter_preparation_output_invalid', `章节资料缺少有效的 ${field}。`);
  return text;
}

function boundedStrings(value, field, maxItems = 40, maxChars = 500) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > maxItems) fail(422, 'chapter_preparation_output_invalid', `章节资料中的 ${field} 格式无效。`);
  return [...new Set(value.map((item) => requiredString(item, field, maxChars)))];
}

function parseMarkdownPreparationFallback(rawText, batch) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const firstRange = batch?.ranges?.[0];
  if (!firstRange || !firstRange.text) return null;

  const rangeText = firstRange.text.trim();
  const sentences = rangeText.split(/[。！？\n]/).map((s) => s.trim()).filter((s) => s.length >= 8 && s.length <= 80);
  const validQuote = sentences[0] || rangeText.slice(0, 30);
  const defaultCitation = { source_id: 'S1', quote: validQuote };

  const lines = text.split('\n');
  const synopsisParagraphs = [];
  const beatSummaries = [];
  const peopleNames = [];
  let currentSection = 'synopsis';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:#+\s*|【\s*)(?:全章|章节)?(?:完整)?梗概/iu.test(trimmed)) {
      currentSection = 'synopsis';
      continue;
    }
    if (/^(?:#+\s*|【\s*)(?:关键走向|走向节点|走向|路线)/iu.test(trimmed)) {
      currentSection = 'beats';
      continue;
    }
    if (/^(?:#+\s*|【\s*)(?:出场人物|人物|主要角色)/iu.test(trimmed)) {
      currentSection = 'people';
      continue;
    }
    if (/^(?:#+\s*|【\s*)(?:可选路线|选择|分支)/iu.test(trimmed)) {
      currentSection = 'choices';
      continue;
    }
    if (/^#+\s*(?:一|二|三|四|1|2|3|4)[、. ]*(?:全章|章节)?梗概/iu.test(trimmed)) {
      currentSection = 'synopsis';
      continue;
    }
    if (/^#+\s*(?:一|二|三|四|1|2|3|4)[、. ]*(?:关键走向|走向节点)/iu.test(trimmed)) {
      currentSection = 'beats';
      continue;
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('【')) continue;

    if (currentSection === 'synopsis') {
      const cleanLine = trimmed.replace(/^\*\*.*?\*\*\s*/, '');
      if (cleanLine) synopsisParagraphs.push(cleanLine);
    } else if (currentSection === 'beats' || currentSection === 'choices') {
      const beat = trimmed.replace(/^[-*•\d\.\s]+(?:\*\*[A-Z0-9\.\s]*\*\*[：:])?/, '').trim();
      if (beat && beatSummaries.length < 5) beatSummaries.push(beat.slice(0, 40));
    } else if (currentSection === 'people') {
      const names = trimmed.replace(/^[-*•\d\.\s]+/, '').split(/[、，,\s]/).map((n) => n.trim().replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')).filter((n) => n.length >= 2 && n.length <= 8);
      for (const n of names) {
        if (!peopleNames.includes(n) && peopleNames.length < 8) peopleNames.push(n);
      }
    }
  }

  const synopsisText = synopsisParagraphs.join('\n\n').trim() || text.slice(0, 1000);
  const routeBeats = beatSummaries.map((summary, idx) => ({
    phase: idx === 0 ? '开端' : idx === beatSummaries.length - 1 ? '章末' : '推进',
    summary,
    citations: [defaultCitation]
  }));
  const people = peopleNames.map((name) => ({
    name,
    aliases: [],
    presence: 'present',
    citations: [defaultCitation]
  }));

  return {
    synopsis: {
      text: synopsisText,
      citations: [defaultCitation]
    },
    route_beats: routeBeats,
    people,
    sentence_cards: [],
    choice_points: [],
    rule_card_candidates: [],
    scenes: [],
    events: [],
    facts: []
  };
}

function parseJson(text, batch = null) {
  const value = String(text || '').trim();
  if (Buffer.byteLength(value) > MAX_BATCH_RESPONSE_BYTES) fail(422, 'chapter_preparation_response_too_large', '章节准备批次返回内容超出上限。');
  const parsed = sanitizeAndParseJson(value);
  if (parsed !== null && typeof parsed === 'object') return parsed;
  if (batch) {
    const fallback = parseMarkdownPreparationFallback(value, batch);
    if (fallback !== null) return fallback;
  }
  fail(422, 'chapter_preparation_json_invalid', '章节准备批次没有返回有效 JSON。');
}

function findExactQuote(sourceText, quote) {
  const source = Array.from(sourceText);
  const sought = Array.from(quote);
  if (!sought.length || sought.length > source.length) return -1;
  outer: for (let start = 0; start <= source.length - sought.length; start += 1) {
    for (let index = 0; index < sought.length; index += 1) {
      if (source[start + index] !== sought[index]) continue outer;
    }
    return start;
  }
  return -1;
}

function hasExplicitChoiceEvidence(quote) {
  return /还是|或者|或是|要么|二选一|两难|犹豫|踌躇|迟疑|抉择|要不要|是否|难以决定|拿不定主意|进退两难|选择|决定|选出|挑选|投票|选|去留|取舍|怎么选|权衡|愿不愿意|敢不敢|试不试|试一试|谁愿意|哪位愿意|谁敢|能不能|可不可以|可否|行不行|好不好|同不同意|答应不答应|允许不允许|去不去|要谁|选何|\b(?:either|whether|or|choice|choose|decide)\b/iu.test(quote);
}

function stableId(kind, chapterId, identity) {
  return `${kind}_${digest(`${chapterId}\0${identity}`).slice(0, 20)}`;
}

function safeConnection(snapshot) {
  return Object.fromEntries(Object.entries({
    id: snapshot.id,
    name: snapshot.name,
    provider: snapshot.provider,
    base_url: snapshot.base_url,
    chat_model: snapshot.chat_model,
    revision: snapshot.revision,
    purpose: snapshot.purpose || 'chat',
    model: snapshot.model || snapshot.chat_model,
    options: snapshot.options || {}
  }).filter(([, value]) => value !== undefined));
}

function connectionRequestSnapshot(snapshot) {
  return Object.fromEntries(Object.entries({
    ...safeConnection(snapshot),
    rewrite_model: snapshot.rewrite_model,
    embedding_model: snapshot.embedding_model,
    secret_ref: snapshot.secret_ref
  }).filter(([, value]) => value !== undefined));
}

function validateSelection(payload) {
  if (!Array.isArray(payload.selected_chapter_indices) || !payload.selected_chapter_indices.length) {
    fail(400, 'chapter_selection_required', '请选择要准备的章节。');
  }
  const indices = [...new Set(payload.selected_chapter_indices.map(Number))];
  if (indices.length > MAX_SELECTED_CHAPTERS || indices.some((index) => !Number.isSafeInteger(index) || index < 0)) {
    fail(400, 'chapter_selection_invalid', `一次最多准备 ${MAX_SELECTED_CHAPTERS} 个有效章节。`);
  }
  return indices.sort((a, b) => a - b);
}

function buildBatches(preview, parameters) {
  const ranges = preview.ranges || [];
  const totalChars = ranges.reduce((sum, range) => sum + codepointLength(String(range.text || '')), 0);
  if (totalChars > MAX_TOTAL_CHARS) fail(413, 'chapter_preparation_scope_too_large', '所选章节合计超过本次准备上限。');
  const batches = [];
  for (const range of ranges) {
    const text = String(range.text || '');
    const length = codepointLength(text);
    if (length !== Number(range.end) - Number(range.start) || Number(range.start) !== 0 || Number(range.end) !== length) {
      fail(409, 'chapter_source_range_invalid', '章节原文范围与固定的正文长度不一致。');
    }
    if (!length) fail(422, 'chapter_empty', '空章节不能生成章节资料包。');
    const chapter = { ...range, text };
    const chapterBatchCount = Math.ceil(length / parameters.batch_char_limit);
    for (let start = 0, chapterBatchIndex = 0; start < length; start += parameters.batch_char_limit, chapterBatchIndex += 1) {
      const end = Math.min(length, start + parameters.batch_char_limit);
      batches.push({
        batch_index: batches.length,
        chapter_batch_index: chapterBatchIndex,
        chapter_batch_count: chapterBatchCount,
        is_chapter_start: start === 0,
        is_chapter_end: end === length,
        chapter_id: range.chapter_id,
        chapter_index: Number(range.chapter_index),
        start,
        end,
        char_count: end - start,
        ranges: [{ ...range, start, end, text: sliceCodepoints(text, start, end), char_count: end - start }],
        chapter
      });
      if (batches.length > MAX_BATCHES) fail(413, 'chapter_preparation_batch_limit', `所选章节拆分后超过 ${MAX_BATCHES} 个批次。`);
    }
  }
  return { batches, totalChars };
}

function promptFor(batch, parameters, { compactOutput = false, revisionInstruction = '' } = {}) {
  const customSystemPrompt = parameters?.custom_system_prompt;
  const ranges = batch.ranges.map((range, index) => ({
    source_id: `S${index + 1}`,
    chapter_id: range.chapter_id,
    chapter_index: range.chapter_index,
    chapter_title: range.chapter_title,
    start: range.start,
    end: range.end,
    text: range.text
  }));
  const systemMessages = [];
  if (customSystemPrompt !== undefined && customSystemPrompt !== null) {
    if (typeof customSystemPrompt === 'string' && customSystemPrompt.trim().length > 0) {
      systemMessages.push({ role: 'system', content: customSystemPrompt.trim() });
    }
  } else {
    if (compactOutput) {
      systemMessages.push({ ...promptMessage('preparation_retry', {}) });
    }
    systemMessages.push({ ...promptMessage('preparation', {}) });
    systemMessages.push({ ...promptMessage('preparation_selection', {}) });
  }
  return [
    ...systemMessages,
    {role:'system',content:'同时返回 chapter_segments 数组：按场景/事件变化覆盖本批全部原文，每段 {title,location,summary,start,end}。summary 为一两句简单流水账；start/end 是章内 Unicode 码点半开区间（不是UTF-16索引），必须从本批start起至end止，顺序无重叠无遗漏；地点未明则空字符串。不要编造原文没有的事件。无需返回自由文本跳转脚本。'},
    { role: 'user', content: canonicalJson({ task: 'prepare_full_chapter_synopsis_and_route_choice_material', output_format_requirement: 'CRITICAL: Must return ONLY a valid raw JSON object matching the schema, starting with { and ending with }. Absolutely no markdown headers (##), explanations or conversation.', batch_index: batch.batch_index, chapter_batch: { index: batch.chapter_batch_index, count: batch.chapter_batch_count, is_chapter_start: batch.is_chapter_start, is_chapter_end: batch.is_chapter_end }, candidate_limit: compactOutput ? 4 : 8, ...(revisionInstruction ? { revision_instruction: revisionInstruction } : {}), source_ranges: ranges, output_budget: parameters.max_tokens }) }
  ];
}

function providerFingerprint(connection, messages, parameters, snapshot = null) {
  messages = snapshot ? new PromptService(null).apply(messages, {snapshot,purpose:'chapter_preparation'}) : messages.map(({prompt_key,prompt_variables,...message})=>message);
  const url = new URL(`${connection.base_url.replace(/\/$/, '')}/chat/completions`);
  const model = connection.model || connection.chat_model;
  const rawMaxTokens = Number(parameters.max_tokens);
  const requestPayload = {
    model,
    messages,
    max_tokens: rawMaxTokens === 0 ? 0 : Math.max(1, Math.min(16384, rawMaxTokens || 0)),
    temperature: Math.max(0, Math.min(2, Number.isFinite(Number(parameters.temperature)) ? Number(parameters.temperature) : 0.2)),
    stream: false,
    response_format: { type: 'json_object' }
  };
  return digest(JSON.stringify({ url: url.href, model, messages, requestPayload }));
}

function resolveCitations(raw, batch, frozenTexts) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 40) fail(422, 'chapter_preparation_citations_invalid', '每项章节资料必须包含有效的原文引用。');
  const citations = [];
  for (const item of raw) {
    const sourceIndex = Number(String(item?.source_id || '').replace(/^S/, '')) - 1;
    const range = batch.ranges[sourceIndex];
    let quote = String(item?.quote || '');
    let quoteLength = codepointLength(quote);
    if (!range || !quote.trim() || quoteLength > 2000) fail(422, 'chapter_preparation_citation_out_of_scope', '章节资料的引用超出本批原文范围。');
    let localOffset = findExactQuote(range.text, quote);
    if (localOffset < 0) {
      const stripped = quote.trim().replace(/^([“"‘'「『\s…\.]{1,3})/, '').replace(/([”"’'」』\s…\.]{1,3})$/, '').trim();
      if (stripped && stripped !== quote.trim()) {
        const strippedOffset = findExactQuote(range.text, stripped);
        if (strippedOffset >= 0) {
          quote = stripped;
          quoteLength = codepointLength(quote);
          localOffset = strippedOffset;
        }
      }
    }
    if (localOffset < 0) {
      // Try finding substring of quote >= 8 chars
      const trimmedQuote = quote.trim();
      for (let len = Math.min(trimmedQuote.length, 30); len >= 8; len -= 4) {
        const sub = trimmedQuote.slice(0, len);
        const subOffset = findExactQuote(range.text, sub);
        if (subOffset >= 0) {
          quote = sub;
          quoteLength = codepointLength(quote);
          localOffset = subOffset;
          break;
        }
      }
    }
    if (localOffset < 0) {
      fail(422, 'chapter_preparation_citation_out_of_scope', '章节资料的引用超出本批原文范围。');
    }
    const chapterText = frozenTexts.get(range.chapter_id);
    const start = range.start + localOffset;
    citations.push({
      document_id: range.document_id,
      document_revision: range.document_revision,
      chapter_id: range.chapter_id,
      chapter_index: Number(range.chapter_index),
      chapter_title: range.chapter_title,
      chapter_sha256: range.chapter_sha256,
      start,
      end: start + quoteLength,
      quote
    });
  }
  const seen = new Set();
  return citations.filter((citation) => {
    const key = `${citation.chapter_id}:${citation.start}:${citation.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeBatch(response, batch, frozenTexts, { requireSynopsis = false } = {}) {
  if (response.finish_reason === 'length') fail(422, 'chapter_preparation_output_truncated', '模型输出达到 token 上限并被截断；本批结果不能保存。');
  const value = parseJson(response.content, batch);
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(422, 'chapter_preparation_output_invalid', '章节准备批次返回结构无效。');
  const chapterId = batch.chapter_id;
  let chapterSegments=[];
  try{chapterSegments=normalizeChapterSegments(value.chapter_segments,{text:frozenTexts.get(chapterId),document_id:batch.ranges[0].document_id,source_revision:batch.ranges[0].document_revision,chapter_id:chapterId,chapter_index:batch.chapter_index,start:batch.start,end:batch.end});}
  catch(error){fail(422,'chapter_segments_invalid',error.message);}
  let synopsis = null;
  if (value.synopsis != null) {
    if (!value.synopsis || typeof value.synopsis !== 'object' || Array.isArray(value.synopsis)) fail(422, 'chapter_preparation_output_invalid', '章节梗概结构无效。');
    const summary = requiredString(value.synopsis.text, 'synopsis.text', 2400);
    const citations = resolveCitations(value.synopsis.citations, batch, frozenTexts);
    synopsis = { text: summary, citations, source_range: { start: batch.start, end: batch.end, offset_basis: 'source_normalized_v1' } };
  } else if (requireSynopsis) {
    fail(422, 'chapter_preparation_synopsis_missing', '模型没有返回本批可读梗概；旧梗概保持不变。', { field_path: 'synopsis.text' });
  }
  const normalizeList = (items, field, limit, callback) => {
    if (items == null) return [];
    if (!Array.isArray(items) || items.length > limit) fail(422, 'chapter_preparation_output_invalid', `章节资料中的 ${field} 数量无效。`);
    return items.map(callback);
  };
  const location = typeof value.location === 'string' && value.location.trim()
    ? value.location.trim().slice(0, 100)
    : (typeof value.synopsis?.location === 'string' && value.synopsis.location.trim() ? value.synopsis.location.trim().slice(0, 100) : '');

  const events = normalizeList(value.events, 'events', 60, (raw, idx) => {
    const eventText = requiredString(raw?.event || raw?.summary || raw?.text, 'event.event', 300);
    const condition = typeof raw?.condition === 'string' ? raw.condition.trim().slice(0, 200) : '';
    const eventLocation = typeof raw?.location === 'string' ? raw.location.trim().slice(0, 100) : (location || '');
    const order = Number.isSafeInteger(Number(raw?.order)) ? Number(raw.order) : idx + 1;
    return {
      order,
      condition,
      event: eventText,
      location: eventLocation,
      ...(raw?.citations?.length ? (() => { const citations = resolveCitations(raw.citations, batch, frozenTexts); return { citations, source_order: Math.min(...citations.map((c) => c.start)), source_end: Math.max(...citations.map((c) => c.end)) }; })() : {})
    };
  });

  // Additive v5 fields: old artifacts stay usable; absent facts are never inferred.
  const citedOverviewField = (raw, field, key) => {
    if (raw == null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) fail(422, 'chapter_overview_invalid', `${field} 结构无效。`);
    return { [key]: requiredString(raw[key], `${field}.${key}`, 400), citations: resolveCitations(raw.citations, batch, frozenTexts) };
  };
  const opening = batch.is_chapter_start ? citedOverviewField(value.opening, 'opening', 'location') : null;
  const ending = batch.is_chapter_end ? citedOverviewField(value.ending, 'ending', 'state') : null;
  const unresolvedClues = normalizeList(value.unresolved_clues, 'unresolved_clues', 8, (raw) => citedOverviewField(raw, 'unresolved_clues', 'text'));

  let rawRouteBeats = value.route_beats;
  if ((!Array.isArray(rawRouteBeats) || !rawRouteBeats.length) && events.length) {
    const defaultCit = synopsis?.citations?.length ? synopsis.citations : [{
      document_id: batch.ranges[0].document_id,
      document_revision: batch.ranges[0].document_revision,
      chapter_id: batch.ranges[0].chapter_id,
      chapter_index: Number(batch.ranges[0].chapter_index),
      chapter_title: batch.ranges[0].chapter_title,
      chapter_sha256: batch.ranges[0].chapter_sha256,
      start: batch.ranges[0].start,
      end: Math.min(batch.ranges[0].end, batch.ranges[0].start + 30),
      quote: batch.ranges[0].text.slice(0, 30)
    }];
    rawRouteBeats = events.slice(0, 3).map((ev, idx) => ({
      summary: ev.event.slice(0, 40),
      phase: idx === 0 ? '开端' : idx === Math.min(events.length, 3) - 1 ? '章末' : '推进',
      citations: ev.citations?.length ? ev.citations : defaultCit
    }));
  }

  const routeBeats = normalizeList(rawRouteBeats, 'route_beats', 5, (raw) => {
    const summary = requiredString(raw?.summary, 'route_beat.summary', 40);
    const phase = ['开端', '推进', '转折', '章末'].includes(raw?.phase) ? raw.phase : '推进';
    const isAlreadyResolved = Array.isArray(raw?.citations) && raw.citations.length > 0 && typeof raw.citations[0].start === 'number' && typeof raw.citations[0].document_id === 'string';
    const citations = isAlreadyResolved ? raw.citations : resolveCitations(raw?.citations, batch, frozenTexts);
    return {
      id: stableId('route', chapterId, `${citations[0].start}:${summary.toLocaleLowerCase()}`),
      chapter_id: chapterId,
      phase,
      summary,
      source_order: citations[0].start,
      source_end: Math.max(...citations.map((item) => item.end)),
      citations
    };
  });
  const people = normalizeList(value.people, 'people', 8, (raw) => {
    const name = requiredString(raw?.name, 'person.name', 160);
    const citations = resolveCitations(raw?.citations, batch, frozenTexts);
    const presence = ['present', 'mentioned', 'unclear'].includes(raw?.presence) ? raw.presence : 'unclear';
    return {
      id: stableId('person', chapterId, name.toLocaleLowerCase()),
      chapter_id: chapterId,
      name,
      aliases: boundedStrings(raw.aliases, 'person.aliases', 20, 160),
      presence,
      relation_facts: [],
      incremental_profile: [],
      profile_suggestions: [],
      source_order: citations[0].start,
      citations
    };
  });
  const sentenceCards = normalizeList(value.sentence_cards, 'sentence_cards', 2, (raw) => {
    const summary = requiredString(raw?.summary, 'sentence_card.summary', 120);
    const citations = resolveCitations(raw?.citations, batch, frozenTexts);
    return {
      id: stableId('sentence_card', chapterId, `${citations[0]?.start ?? 0}:${citations[0]?.end ?? 0}:${summary.toLocaleLowerCase()}`),
      chapter_id: chapterId,
      summary,
      quote: citations[0]?.quote || '',
      source_range: { start: citations[0]?.start ?? 0, end: citations[0]?.end ?? 0, offset_basis: 'source_normalized_v1' },
      source_order: citations[0]?.start ?? 0,
      citations: citations.slice(0, 1)
    };
  });
  const choicePoints = normalizeList(value.choice_points, 'choice_points', 2, (raw) => {
    const titleCandidate = raw?.title || raw?.summary || raw?.name || '';
    const title = requiredString(titleCandidate, 'decision_card.title', 80);
    const descriptionCandidate = raw?.description || raw?.summary || title;
    const description = requiredString(descriptionCandidate, 'decision_card.description', 600);
    const contentCandidate = raw?.content
      || (Array.isArray(raw?.options) ? raw.options.map((o) => (typeof o === 'string' ? o : o?.label || o?.text || '')).filter(Boolean).join(' / ') : '')
      || description;
    const content = requiredString(contentCandidate, 'decision_card.content', 1000);
    const rawCitations = (Array.isArray(raw?.citations) && raw.citations.length)
      ? raw.citations
      : (Array.isArray(raw?.options) ? raw.options.flatMap((o) => (Array.isArray(o?.citations) ? o.citations : [])) : []);
    const citations = resolveCitations(rawCitations, batch, frozenTexts);
    if (!citations.some(({ quote }) => hasExplicitChoiceEvidence(quote))) {
      fail(422, 'chapter_preparation_output_invalid', '原文引用没有明确呈现选择分歧或犹豫依据。');
    }
    const citation = citations[0];
    return {
      id: stableId('choice', chapterId, `${citation.start}:${title.toLocaleLowerCase()}`),
      chapter_id: chapterId,
      chapter_index: Number(batch.chapter_index),
      title,
      description,
      content,
      triggers: boundedStrings(raw.triggers, 'decision_card.triggers', 12, 80),
      keywords: boundedStrings(raw.keywords, 'decision_card.keywords', 16, 80),
      source_range: { start: citation.start, end: citation.end, offset_basis: 'source_normalized_v1' },
      citations
    };
  });
  if (value.rule_card_candidates != null
    && (!Array.isArray(value.rule_card_candidates) || value.rule_card_candidates.length > 0)) {
    fail(422, 'chapter_preparation_rule_cards_unsupported', '章节选择点不能充当存档规则卡；规则卡需通过独立作者流程创建。');
  }
  return {
    chapter_id: chapterId,
    chapter_segments: chapterSegments,
    batch_index: batch.batch_index,
    range: { start: batch.start, end: batch.end },
    location,
    overview: { opening, ending, unresolved_clues: unresolvedClues },
    route_beats: routeBeats,
    synopsis,
    scenes: [],
    events,
    facts: [],
    people,
    sentence_cards: sentenceCards,
    choice_points: choicePoints,
    rule_card_candidates: [],
    provider: {
      attempt_id: response.attempt_id || null,
      provider: response.usage?.provider || null,
      model: response.model || response.usage?.model || null,
      finish_reason: response.finish_reason || 'unknown',
      usage: response.usage || null
    }
  };
}

function summarizeUsage(batchResults, failedBatches = []) {
  const completedRows = batchResults.filter((batch) => batch.provider).map((batch) => ({ ...batch.provider, batch_index: batch.batch_index }));
  const failedRows = failedBatches.filter((batch) => batch.provider).map((batch) => ({ ...batch.provider, batch_index: batch.batch_index }));
  const rows = [...completedRows, ...failedRows];
  const attemptedCount = batchResults.length + failedBatches.length;
  const merged = mergeProviderUsage(rows.map((row) => row.usage).filter(Boolean));
  const missingAttempts = Math.max(0, attemptedCount - rows.length);
  const cacheUnknown = merged.cache_unknown_records + missingAttempts;
  return {
    ...merged,
    input_tokens: missingAttempts ? null : merged.input_tokens,
    output_tokens: missingAttempts ? null : merged.output_tokens,
    total_tokens: missingAttempts ? null : merged.total_tokens,
    cache_unknown_records: cacheUnknown,
    cache_hit_available: merged.cache_known_records > 0 && cacheUnknown === 0,
    cache_rate_available: merged.cache_rate_available && missingAttempts === 0,
    cache_hit_rate: missingAttempts ? null : merged.cache_hit_rate,
    attempt_count: attemptedCount,
    completed_attempt_count: completedRows.length,
    response_received_attempt_count: rows.length,
    estimated: rows.some((row) => row.usage?.estimated === true) || rows.length < attemptedCount,
    batches: rows.map((row) => ({ batch_index: row.batch_index, attempt_id: row.attempt_id, provider: row.provider, model: row.model, finish_reason: row.finish_reason, usage: row.usage }))
  };
}

function providerDetails(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const usage = snapshot.usage || snapshot.provider?.usage || null;
  if (!usage) return null;
  return {
    attempt_id: snapshot.attempt_id || snapshot.provider?.attempt_id || null,
    provider: usage.provider || snapshot.provider?.provider || null,
    model: snapshot.model || usage.model || snapshot.provider?.model || null,
    finish_reason: snapshot.finish_reason || snapshot.provider?.finish_reason || 'unknown',
    usage
  };
}

function intervalsFor(chapter, results) {
  const intervals = results.filter((row) => row.chapter_id === chapter.chapter_id)
    .map((row) => row.range).sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = 0;
  const gaps = [];
  for (const interval of intervals) {
    if (interval.start > cursor) gaps.push({ start: cursor, end: interval.start });
    if (interval.start < cursor) fail(500, 'chapter_preparation_overlap', '章节准备批次覆盖范围发生重叠。');
    cursor = interval.end;
  }
  if (cursor < chapter.codepoint_length) gaps.push({ start: cursor, end: chapter.codepoint_length });
  const covered = intervals.reduce((sum, item) => sum + item.end - item.start, 0);
  return {
    chapter_id: chapter.chapter_id,
    chapter_index: chapter.chapter_index,
    chapter_title: chapter.title || chapter.chapter_title || '',
    expected_chars: chapter.codepoint_length,
    covered_chars: covered,
    coverage_ratio: chapter.codepoint_length ? Number((covered / chapter.codepoint_length).toFixed(6)) : 1,
    intervals,
    gaps,
    complete: !gaps.length && covered === chapter.codepoint_length
  };
}

function mergePeople(rows) {
  const merged = new Map();
  for (const person of rows) {
    const current = merged.get(person.id);
    if (!current) {
      merged.set(person.id, structuredClone(person));
      continue;
    }
    current.aliases = [...new Set([...current.aliases, ...person.aliases])];
    current.relation_facts = [...new Set([...current.relation_facts, ...person.relation_facts])];
    current.incremental_profile = [...new Set([...current.incremental_profile, ...person.incremental_profile])];
    const suggestions = new Map([...current.profile_suggestions, ...person.profile_suggestions].map((item) => [`${item.field}:${item.value}`, item]));
    current.profile_suggestions = [...suggestions.values()];
    current.citations = [...current.citations, ...person.citations];
    if (current.presence !== 'present' && person.presence === 'present') current.presence = 'present';
    else if (current.presence === 'unclear' && person.presence === 'mentioned') current.presence = 'mentioned';
    current.source_order = Math.min(current.source_order, person.source_order);
  }
  return [...merged.values()].sort((a, b) => a.source_order - b.source_order || a.name.localeCompare(b.name));
}

function compactRouteBeats(rows, limit = 5) {
  const seen = new Set();
  const ordered = rows.slice().sort((a, b) => a.source_order - b.source_order).filter((beat) => {
    const key = String(beat.summary || '').replace(/[\s，。；：、！？]/gu, '').toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (ordered.length <= limit) return ordered;
  const indices = Array.from({ length: limit }, (_, index) => Math.round(index * (ordered.length - 1) / (limit - 1)));
  return [...new Set(indices)].map((index) => ordered[index]);
}

function packageFor(request, chapters, results, failedBatches, frozenTexts, batches) {
  const coverage = chapters.map((chapter) => intervalsFor(chapter, results));
  const complete = coverage.every((item) => item.complete) && failedBatches.length === 0;
  const resultsByBatch = new Map(results.map((result) => [result.batch_index, result]));
  const failuresByBatch = new Map(failedBatches.map((failure) => [failure.batch_index, failure]));
  const batchCoverage = batches.map((batch) => {
    const result = resultsByBatch.get(batch.batch_index);
    const failure = failuresByBatch.get(batch.batch_index);
    const segmentValidation = result ? 'valid' : failure?.code === 'chapter_segments_invalid' ? 'invalid' : 'not_checked';
    return {
      batch_index: batch.batch_index,
      chapter_id: batch.chapter_id,
      chapter_index: batch.chapter_index,
      chapter_title: batch.chapter?.title || batch.ranges?.[0]?.chapter_title || '',
      range: { start: batch.start, end: batch.end },
      status: result ? 'complete' : failure?.status || 'not_attempted',
      input_covered: Boolean(result),
      segment_validation: segmentValidation,
      ...(failure?.code ? { failure_code: failure.code } : {}),
      ...(Number.isInteger(failure?.upstream_http_status) ? { upstream_http_status: failure.upstream_http_status } : {}),
      ...(Number.isInteger(failure?.http_status) ? { http_status: failure.http_status } : {})
    };
  });
  const segmentCounts = {
    valid: batchCoverage.filter((batch) => batch.segment_validation === 'valid').length,
    invalid: batchCoverage.filter((batch) => batch.segment_validation === 'invalid').length,
    not_checked: batchCoverage.filter((batch) => batch.segment_validation === 'not_checked').length
  };
  const coverageSummary = {
    complete,
    chapters: coverage,
    batch_input: {
      completed_batches: batchCoverage.filter((batch) => batch.input_covered).length,
      total_batches: batchCoverage.length,
      complete: batchCoverage.every((batch) => batch.input_covered)
    },
    segment_validation: { ...segmentCounts, complete: segmentCounts.valid === batchCoverage.length },
    batches: batchCoverage,
    failed_batches: failedBatches
  };
  const synopsisComplete = request.schema_version !== SCHEMA_VERSION || chapters.every((chapter) => {
    const rows = results.filter((row) => row.chapter_id === chapter.chapter_id);
    return rows.length > 0 && rows.every((row) => typeof row.synopsis?.text === 'string' && row.synopsis.text.trim());
  });
  if (!complete || !synopsisComplete) return {
    status: 'partial',
    output_available: false,
    source_revision: request.source_revision,
    selected_chapter_indices: chapters.map((chapter) => chapter.chapter_index),
    coverage: coverageSummary,
    quality: { complete: false, missing_synopsis_chapters: synopsisComplete ? [] : chapters.filter((chapter) => !results.some((row) => row.chapter_id === chapter.chapter_id && row.synopsis?.text?.trim())).map((chapter) => chapter.chapter_index) },
    usage: summarizeUsage(results, failedBatches)
  };
  const preparedChapters = chapters.map((chapter) => {
    const chapterResults = results.filter((row) => row.chapter_id === chapter.chapter_id)
      .sort((a, b) => a.range.start - b.range.start);
    const routeBeats = compactRouteBeats(chapterResults.flatMap((row) => row.route_beats));
    const hasFullSynopsis = request.schema_version === SCHEMA_VERSION;
    const synopsisSegments = chapterResults.map((row) => ({
      batch_index: row.batch_index,
      range: row.range,
      text: row.synopsis?.text || row.route_beats.map((beat) => beat.summary).join('；'),
      route_beats: row.route_beats,
      citations: row.synopsis?.citations || row.route_beats.flatMap((beat) => beat.citations)
    }));
    const personCandidates = mergePeople(chapterResults.flatMap((row) => row.people));
    const sentenceCards = chapterResults.flatMap((row) => row.sentence_cards).sort((a, b) => a.source_order - b.source_order || a.id.localeCompare(b.id));
    const choicePoints = [...new Map(chapterResults.flatMap((row) => row.choice_points || []).sort((a, b) => a.source_range.start - b.source_range.start).map((card) => [card.id, card])).values()];
    const chapterEvents = chapterResults.flatMap((row) => row.events || []).slice(0, 60);
    const chapterLocation = chapterResults.find((row) => row.location)?.location || '';
    const chapterSegments = chapterResults.every((row)=>row.chapter_segments?.length)
      ? normalizeChapterSegments(chapterResults.flatMap((row)=>row.chapter_segments),{
        text:frozenTexts.get(chapter.chapter_id),
        document_id:request.document_id,
        source_revision:request.source_revision,
        chapter_id:chapter.chapter_id,
        chapter_index:chapter.chapter_index,
        start:0,
        end:chapter.codepoint_length
      })
      : [];
    return {
      chapter: {
        chapter_id: chapter.chapter_id,
        chapter_index: chapter.chapter_index,
        title: chapter.title,
        text_sha256: chapter.text_sha256,
        codepoint_length: chapter.codepoint_length,
        location: chapterLocation
      },
      overview: {
        opening: chapterResults[0]?.overview?.opening || null,
        ending: chapterResults.at(-1)?.overview?.ending || null,
        unresolved_clues: chapterResults.flatMap((row) => row.overview?.unresolved_clues || []).slice(0, 8),
      },
      synopsis: {
        text: hasFullSynopsis
          ? synopsisSegments.map((segment) => segment.text).join('\n\n')
          : routeBeats.map((beat) => `${beat.phase}：${beat.summary}`).join('；'),
        summary_kind: hasFullSynopsis ? 'full_synopsis' : 'route_composite',
        location: chapterLocation,
        events: chapterEvents,
        segments: synopsisSegments,
        citations: synopsisSegments.flatMap((item) => item.citations),
        route_beats: routeBeats
      },
      chapter_segments: chapterSegments,
      location: chapterLocation,
      route_beats: routeBeats,
      scenes: [],
      events: [],
      facts: [],
      person_candidates: personCandidates,
      sentence_cards: sentenceCards,
      choice_points: choicePoints,
      rule_card_candidates: [],
      coverage: coverage.find((item) => item.chapter_id === chapter.chapter_id),
      usage: summarizeUsage(chapterResults)
    };
  });
  const packageData = {
    schema_version: SCHEMA_VERSION,
    status: 'ready',
    source: {
      document_id: request.document_id,
      document_revision: request.source_revision,
      selected_chapter_indices: chapters.map((chapter) => chapter.chapter_index),
      chapters: chapters.map(({ chapter_id, chapter_index, title, text_sha256, codepoint_length }) => ({ chapter_id, chapter_index, title, text_sha256, codepoint_length }))
    },
    chapters: preparedChapters,
    coverage: coverageSummary,
    quality: { complete: true, synopsis_kind: request.schema_version === SCHEMA_VERSION ? 'full_synopsis' : 'route_composite' },
    usage: summarizeUsage(results),
    generation: {
      schema_version: SCHEMA_VERSION,
      prompt_revision: PROMPT_REVISION,
      generation_keys: Object.fromEntries(chapters.map((chapter) => [chapter.chapter_id, chapter.generation_key])),
      connection_snapshot: request.connection_metadata,
      parameters: request.parameters,
      models: [...new Set(results.map((row) => row.provider?.model).filter(Boolean))],
      completed_at: now()
    }
  };
  if (Buffer.byteLength(canonicalJson(packageData)) > MAX_PACKAGE_BYTES) fail(413, 'chapter_preparation_package_too_large', '章节资料包超过保存上限。');
  return packageData;
}

function normalizeParameters(payload) {
  const batchChars = Number(payload.batch_char_limit ?? payload.input_budget ?? 3500);
  const rawMaxTokens = payload.max_tokens !== undefined ? Number(payload.max_tokens) : 0;
  const maxTokens = rawMaxTokens === 0 ? 0 : rawMaxTokens;
  const temperature = Number(payload.temperature ?? 0.2);
  const topP = payload.top_p !== undefined ? Number(payload.top_p) : 0.95;
  const enableThinking = payload.enable_thinking !== undefined ? Boolean(payload.enable_thinking) : false;
  const thinkingEffort = payload.thinking_effort ? String(payload.thinking_effort) : 'auto';
  const thinkingBudget = payload.thinking_budget ? Number(payload.thinking_budget) : null;
  const maxRetries = payload.max_retries !== undefined ? Number(payload.max_retries) : 2;
  const customSystemPrompt = payload.custom_system_prompt !== undefined ? String(payload.custom_system_prompt) : null;
  if (!Number.isSafeInteger(batchChars) || batchChars < 500 || batchChars > MAX_BATCH_CHARS) fail(400, 'chapter_preparation_parameters_invalid', `每批原文长度必须在 500 到 ${MAX_BATCH_CHARS} 个码点之间。`);
  if (maxTokens !== 0 && (!Number.isSafeInteger(maxTokens) || maxTokens < 256 || maxTokens > 16384)) fail(400, 'chapter_preparation_parameters_invalid', '每批输出 token 上限必须为 0（不设限）或在 256 到 16384 之间。');
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) fail(400, 'chapter_preparation_parameters_invalid', '温度参数必须在 0 到 2 之间。');
  return {
    batch_char_limit: batchChars,
    max_tokens: maxTokens,
    temperature,
    top_p: topP,
    enable_thinking: enableThinking,
    thinking_effort: thinkingEffort,
    thinking_budget: thinkingBudget,
    max_retries: maxRetries,
    ...(customSystemPrompt !== null ? { custom_system_prompt: customSystemPrompt } : {})
  };
}

export class ChapterPreparationService {
  constructor({ db, library, connections, provider, jobs }) {
    Object.assign(this, { db, library, connections, provider, jobs });
  }

  async enqueue(ownerId, payload, { assistantBinding = null } = {}) {
    const documentId = String(payload.document_id || '').trim();
    if (!documentId) fail(400, 'document_required', '请选择要准备的作品。');
    const document = await this.library.getDocument(ownerId, documentId);
    if (payload.document_revision && payload.document_revision !== document.source_revision) fail(409, 'source_revision_changed', '原文版本已变化，请刷新后重试。');
    const selected = validateSelection(payload);
    const parameters = normalizeParameters(payload);
    const revisionInstruction = String(payload.revision_instruction || '').trim();
    if (revisionInstruction.length > 4000) fail(400, 'chapter_preparation_instruction_invalid', '梗概修改意见不能超过 4000 个字符。');
    const preview = await this.library.previewSourceScope(ownerId, {
      document_id: documentId,
      document_revision: document.source_revision,
      mode: 'chapter',
      selected_chapter_indices: selected,
      input_budget: 1_000_000
    });
    const ranges = preview.ranges || [];
    if (ranges.length !== selected.length || selected.some((index) => !ranges.some((range) => Number(range.chapter_index) === index))) {
      fail(404, 'chapter_not_found', '所选章节中有不存在的章节。');
    }
    const { batches, totalChars } = buildBatches(preview, parameters);
    if (!batches.length) fail(422, 'chapter_preparation_scope_empty', '所选章节没有可准备的正文。');
    const snapshot = connectionRequestSnapshot(await this.connections.snapshot(ownerId, payload.connection_id || '', 'chat'));
    const promptSnapshot=await this.provider.snapshotPrompts?.(ownerId)||null;
    const preparationOverrides=Object.fromEntries(Object.entries(promptSnapshot?.templates||{}).filter(([key,item])=>key.startsWith('preparation')&&item.customized).map(([key,item])=>[key,item.value]));
    const generationConfig = { ...(Object.keys(preparationOverrides).length?{prompt_templates_hash:digest(canonicalJson(preparationOverrides))}:{}), schema_version: SCHEMA_VERSION, prompt_revision: PROMPT_REVISION, revision_instruction: revisionInstruction, parameters, connection: safeConnection(snapshot) };
    const dedupeKey = String(payload.roleplay_dedupe_key || '').trim();
    const requestId = String(payload.request_id || (payload.auto_apply === true && dedupeKey
      ? `roleplay_${digest(canonicalJson({ dedupeKey, generationConfig })).slice(0, 48)}`
      : randomUUID())).trim();
    if (!requestId || requestId.length > 200) fail(400, 'request_id_invalid', '章节准备请求标识无效。');
    const chapterSnapshots = ranges.map((range) => {
      const text = String(range.text || '');
      const hash = digest(text);
      if (hash !== range.chapter_sha256 || codepointLength(text) !== Number(range.end)) fail(409, 'chapter_source_integrity_failed', '章节正文与固定的原文摘要不一致。');
      const generationKey = digest(canonicalJson({
        document_id: document.id,
        source_revision: document.source_revision,
        chapter_id: range.chapter_id,
        chapter_sha256: hash,
        normalizer_version: range.normalizer_version || document.normalizer_version,
        ...generationConfig
      }));
      return {
        chapter_id: range.chapter_id,
        chapter_index: Number(range.chapter_index),
        title: range.chapter_title,
        text_sha256: hash,
        codepoint_length: codepointLength(text),
        generation_key: generationKey
      };
    });
    if (payload.force !== true) {
      const existing = [];
      for (const chapter of chapterSnapshots) {
        const artifact = await this.#currentArtifact(ownerId, documentId, chapter.chapter_id);
        const data = artifact ? JSON.parse(artifact.data_json) : null;
        if (!artifact || artifact.status !== 'ready' || data?.generation?.generation_key !== chapter.generation_key) break;
        existing.push({ chapter_id: chapter.chapter_id, artifact_id: artifact.id, revision: Number(artifact.revision) });
      }
      if (existing.length === chapterSnapshots.length) return { status: 'cached', document_id: documentId, source_revision: document.source_revision, selected_chapter_indices: selected, artifacts: existing };
    }
    const baseRevisions = {};
    for (const chapter of chapterSnapshots) {
      const current = await this.#currentArtifact(ownerId, documentId, chapter.chapter_id);
      baseRevisions[chapter.chapter_id] = current ? Number(current.revision) : 0;
    }
    const request = {
      schema_version: SCHEMA_VERSION,
      prompt_snapshot: promptSnapshot,
      request_id: requestId,
      document_id: documentId,
      source_revision: document.source_revision,
      selected_chapter_indices: selected,
      chapters: chapterSnapshots,
      total_chars: totalChars,
      parameters,
      revision_instruction: revisionInstruction,
      connection_snapshot: snapshot,
      connection_metadata: safeConnection(snapshot),
      force: payload.force === true,
      auto_apply: payload.auto_apply === true,
      base_revisions: baseRevisions,
      ...(assistantBinding ? { assistant_overview_binding: assistantBinding } : {}),
      ...(payload.retry_of ? { retry_of: String(payload.retry_of), explicit_retry: true, acknowledge_duplicate_charge: Boolean(payload.acknowledge_duplicate_charge) } : {}),
    };
    const job = await this.jobs.enqueue(ownerId, 'chapter_preparation', `document:${documentId}`, requestId, request);
    return { job_id: job.id, status: job.status, request_id: requestId };
  }

  async execute(job) {
    const request = job.request || JSON.parse(job.request_json || '{}');
    const ownerId = job.owner_id;
    const document = await this.library.getDocument(ownerId, request.document_id);
    if (document.source_revision !== request.source_revision) fail(409, 'source_revision_changed', '原文版本已变化；本次章节准备未调用模型。');
    const preview = await this.library.previewSourceScope(ownerId, {
      document_id: request.document_id,
      document_revision: request.source_revision,
      mode: 'chapter',
      selected_chapter_indices: request.selected_chapter_indices,
      input_budget: 1_000_000
    });
    if (preview.document_revision !== request.source_revision || preview.ranges.length !== request.chapters.length) fail(409, 'source_revision_changed', '冻结的原文章节集合已变化；本次章节准备未调用模型。');
    const chapters = preview.ranges.map((range) => {
      const frozen = request.chapters.find((chapter) => chapter.chapter_id === range.chapter_id);
      const text = String(range.text || '');
      if (!frozen || frozen.text_sha256 !== range.chapter_sha256 || frozen.text_sha256 !== digest(text) || frozen.codepoint_length !== codepointLength(text)) {
        fail(409, 'chapter_source_integrity_failed', '冻结的章节正文、摘要或长度已变化；本次章节准备未调用模型。');
      }
      return { ...frozen, chapter_index: Number(range.chapter_index), title: range.chapter_title };
    });
    const { batches } = buildBatches(preview, request.parameters);
    if (!batches.length || batches.length > MAX_BATCHES) fail(409, 'chapter_preparation_scope_changed', '冻结的章节分段与准备请求不一致。');
    const frozenTexts = new Map(preview.ranges.map((range) => [range.chapter_id, String(range.text || '')]));
    const connection = await this.connections.fromSnapshot(ownerId, request.connection_snapshot);
    const resultsByIndex = new Map();
    const failedBatches = [];
    const previous = await this.#copySavedBatches(job, batches, connection);
    for (const [index, saved] of previous) {
      if (saved.status === 'result_saved') resultsByIndex.set(index, JSON.parse(saved.result_json));
      else if (saved.status === 'response_saved') {
        const batch = batches[index];
        const responseSnapshot = JSON.parse(saved.result_json);
        try {
          const normalized = normalizeBatch(responseSnapshot, batch, frozenTexts, { requireSynopsis: request.schema_version === SCHEMA_VERSION });
          await this.#saveBatchResult(job, index, normalized);
          resultsByIndex.set(index, normalized);
        } catch (error) {
          const failure = { batch_index: index, status: 'failed', code: error.code || 'chapter_preparation_output_invalid', detail: error.message || error.details?.message || error.code, ...(Number.isInteger(error.status) ? { http_status: error.status } : {}), provider: providerDetails(responseSnapshot) };
          await this.#setBatchState(job.id, index, 'failed', failure);
          failedBatches.push(failure);
          break;
        }
      }
    }
    for (const batch of batches) {
      if (failedBatches.length) break;
      if (resultsByIndex.has(batch.batch_index)) continue;
      const previousFailure = await this.#previousBatchFailure(job, batch);
      const compactOutput = ['chapter_preparation_output_truncated', 'chapter_preparation_citation_out_of_scope', 'chapter_preparation_json_invalid', 'chapter_preparation_output_invalid'].includes(previousFailure?.code);
      const messages = promptFor(batch, request.parameters, { compactOutput, revisionInstruction: String(request.revision_instruction || '') });
      const fingerprint = providerFingerprint(connection, messages, request.parameters, request.prompt_snapshot);
      const prior = await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?', [job.id, batch.batch_index]);
      if (prior && ['failed', 'unknown'].includes(prior.status)) {
        const error = JSON.parse(prior.error_json || '{}');
        failedBatches.push({ batch_index: batch.batch_index, status: prior.status, code: error.code || prior.status, detail: error.detail || error.message || '', ...(Number.isInteger(error.upstream_http_status) ? { upstream_http_status: error.upstream_http_status } : {}), ...(Number.isInteger(error.http_status) ? { http_status: error.http_status } : {}), provider: error.provider || providerDetails(JSON.parse(prior.result_json || '{}')) });
        break;
      }
      if (prior?.status === 'requesting') {
        const attempt = await this.db.get('SELECT status FROM provider_attempts WHERE job_id=? AND request_fingerprint=? ORDER BY started_at DESC LIMIT 1', [job.id, fingerprint]);
        if (attempt) {
          const status = attempt.status === 'failed' ? 'failed' : 'unknown';
          await this.#setBatchState(job.id, batch.batch_index, status, { code: status === 'unknown' ? 'provider_result_unknown' : 'provider_attempt_failed' });
          failedBatches.push({ batch_index: batch.batch_index, status, code: status === 'unknown' ? 'provider_result_unknown' : 'provider_attempt_failed' });
          break;
        }
      }
      await this.#beginBatch(job, batch, fingerprint);
      let responseSnapshot = null;
      try {
        const response = await this.provider.request({
          ownerId,
          connection,
          purpose: 'chapter_preparation',
          promptSnapshot: request.prompt_snapshot,
          jobId: job.id,
          messages,
          maxTokens: request.parameters.max_tokens,
          timeoutMs: Math.max(300_000, Number(request.parameters.timeout_ms) || 300_000),
          temperature: request.parameters.temperature,
          enableThinking: request.parameters.enable_thinking ?? false,
          jsonOutput: true
        });
        responseSnapshot = {
          content: String(response.content || ''),
          model: response.model || null,
          finish_reason: response.finish_reason || 'unknown',
          usage: response.usage || null,
          attempt_id: response.attempt_id || null
        };
        await this.#saveBatchResponse(job, batch.batch_index, responseSnapshot);
          const normalized = normalizeBatch(responseSnapshot, batch, frozenTexts, { requireSynopsis: request.schema_version === SCHEMA_VERSION });
        await this.#saveBatchResult(job, batch.batch_index, normalized);
        resultsByIndex.set(batch.batch_index, normalized);
      } catch (error) {
        const unknown = error.code === 'provider_result_unknown';
        const status = unknown ? 'unknown' : 'failed';
        const upstreamHttpStatus = Number.isInteger(error.details?.upstream_http_status) ? error.details.upstream_http_status : null;
        const failure = { batch_index: batch.batch_index, status, code: error.code || 'chapter_preparation_batch_failed', detail: String(error.message || '').slice(0, 240), ...(upstreamHttpStatus ? { upstream_http_status: upstreamHttpStatus } : {}), ...(Number.isInteger(error.status) ? { http_status: error.status } : {}), ...(providerDetails(responseSnapshot) ? { provider: providerDetails(responseSnapshot) } : {}) };
        await this.#setBatchState(job.id, batch.batch_index, status, { ...failure, detail: String(error.message || '').slice(0, 240) });
        failedBatches.push(failure);
        break;
      }
    }
    const results = [...resultsByIndex.entries()].sort(([a], [b]) => a - b).map(([, value]) => value);
    let output = packageFor(request, chapters, results, failedBatches, frozenTexts, batches);
    if (output.status === 'ready' && request.auto_apply === true) {
      try {
        const application = await this.#publish(ownerId, job.id, request, output, request.base_revisions, false);
        output = { ...output, application };
      } catch (error) {
        output = { ...output, application_error: { code: error.code || 'artifact_apply_failed', message: error.status && error.status < 500 ? error.message : '自动发布章节资料失败；可在章节资料面板手动应用。' } };
      }
    }
    return { ...output, job_id: job.id, batch_count: batches.length };
  }

  async retry(ownerId, jobId, { acknowledge_duplicate_charge = false, request_id = '' } = {}) {
    const job = await this.jobs.get(ownerId, jobId);
    if (job.kind !== 'chapter_preparation') fail(409, 'chapter_preparation_job_required', '只能重试章节准备任务。');
    const retryable = job.status === 'failed' || job.status === 'interrupted_unknown' || job.status === 'unknown'
      || (job.status === 'ready' && job.result?.status === 'partial');
    if (!retryable) fail(409, 'chapter_preparation_job_not_retryable', '当前章节准备任务不能重试。');
    const unresolvedUnknown = await this.#hasUnknownAncestor(job);
    if (unresolvedUnknown && !acknowledge_duplicate_charge) fail(409, 'duplicate_charge_ack_required', '上游请求结果未知；重试可能重复计费，请先明确确认。');
    const retryId = String(request_id || randomUUID()).trim();
    if (!retryId || retryId.length > 200) fail(400, 'request_id_invalid', '章节准备重试标识无效。');
    const batchRows = await this.db.all('SELECT * FROM job_batches WHERE job_id=? ORDER BY batch_index', [job.id]);
    const wasTruncated = batchRows.some((row) => {
      try {
        const response = JSON.parse(row.result_json || '{}');
        const error = JSON.parse(row.error_json || '{}');
        return response.finish_reason === 'length' || response.provider?.finish_reason === 'length' || error.code === 'chapter_preparation_output_truncated';
      } catch { return false; }
    });
    const hasUnknownAttempt = batchRows.some((row) => {
      try { return row.status === 'unknown' || JSON.parse(row.error_json || '{}').code === 'provider_result_unknown'; }
      catch { return row.status === 'unknown'; }
    });
    if (wasTruncated || hasUnknownAttempt) {
      const previousParameters = job.request.parameters || {};
      const previousBatchLimit = Number(previousParameters.batch_char_limit || 12000);
      const previousMaxTokens = previousParameters.max_tokens == null ? 0 : Number(previousParameters.max_tokens);
      const batchCharLimit = hasUnknownAttempt
        ? Math.max(500, Math.min(2000, Math.floor(previousBatchLimit / 2)))
        : previousBatchLimit > 2000 ? 2000 : previousBatchLimit;
      const maxTokens = previousMaxTokens;
      const result = await this.enqueue(ownerId, {
        document_id: job.request.document_id,
        document_revision: job.request.source_revision,
        selected_chapter_indices: job.request.selected_chapter_indices,
        connection_id: job.request.connection_snapshot?.id || '',
        batch_char_limit: batchCharLimit,
        max_tokens: maxTokens,
        temperature: previousParameters.temperature,
        revision_instruction: job.request.revision_instruction || '',
        force: true,
        auto_apply: job.request.auto_apply === true,
        retry_of: job.id,
        acknowledge_duplicate_charge,
        request_id: retryId
      });
      const retryReason = hasUnknownAttempt ? 'provider_result_unknown' : 'output_truncated';
      return { ...result, retry_of: job.id, retry_reason: retryReason, recovery_parameters: { batch_char_limit: batchCharLimit, max_tokens: maxTokens, timeout_ms: 300000 } };
    }
    const request = {
      ...job.request,
      request_id: retryId,
      retry_of: job.id,
      explicit_retry: true,
      acknowledge_duplicate_charge: Boolean(acknowledge_duplicate_charge)
    };
    const result = await this.jobs.enqueue(ownerId, 'chapter_preparation', job.idempotency_scope, `${job.idempotency_key}:retry:${retryId}`, request);
    return { job_id: result.id, status: result.status, request_id: retryId, retry_of: job.id };
  }

  async apply(ownerId, jobId, { base_revisions } = {}) {
    const job = await this.jobs.get(ownerId, jobId);
    if (job.kind !== 'chapter_preparation') fail(409, 'chapter_preparation_job_required', '任务不是章节准备任务。');
    if (job.status === 'committed' && job.result?.application) return job.result.application;
    if (job.status === 'ready' && job.result?.application) return job.result.application;
    const requiresQualityGate = job.request?.schema_version === SCHEMA_VERSION;
    if (job.status !== 'ready' || job.result?.status !== 'ready' || job.result?.coverage?.complete !== true || (requiresQualityGate && job.result?.quality?.complete !== true)) {
      fail(409, 'chapter_preparation_incomplete', '只有全章节覆盖且输出校验通过的准备结果可以应用。');
    }
    const request = job.request;
    const document = await this.library.getDocument(ownerId, request.document_id);
    if (document.source_revision !== request.source_revision) fail(409, 'source_revision_changed', '原文版本已变化，不能应用该章节资料。');
    return this.#publish(ownerId, job.id, request, job.result, base_revisions, true);
  }

  async #publish(ownerId, jobId, request, packageData, base_revisions, commitJob) {
    if (!base_revisions || typeof base_revisions !== 'object' || Array.isArray(base_revisions)) fail(400, 'base_revisions_required', '应用章节资料时必须提供每章的基础修订号。');
    const chapterPayloads = packageData.chapters;
    const currentRows = [];
    for (const chapterData of chapterPayloads) {
      const chapterId = chapterData.chapter.chapter_id;
      const key = `chapter:${chapterId}`;
      const expected = base_revisions[chapterId] ?? base_revisions[key];
      if (!Number.isSafeInteger(Number(expected)) || Number(expected) < 0) fail(400, 'base_revision_required', `章节 ${chapterId} 缺少有效的基础修订号。`);
      const current = await this.#currentArtifact(ownerId, request.document_id, chapterId);
      if(current?.alias_deleted_at)fail(409,'artifact_deleted','该章节资料 alias 已移入回收站；请显式恢复后再应用。');
      const actual = current ? Number(current.revision) : 0;
      if (actual !== Number(expected)) {
        const currentData = current ? JSON.parse(current.data_json) : null;
        if (!commitJob && currentData?.generation?.generation_key === packageData.generation.generation_keys[chapterId]) {
          currentRows.push({ chapterData, chapterId, logicalKey: key, expected: actual, current, reused: true });
          continue;
        }
        fail(409, 'artifact_revision_conflict', '章节资料已更新，请刷新后重新应用。');
      }
      currentRows.push({ chapterData, chapterId, logicalKey: key, expected: Number(expected), current });
    }
    if (Object.keys(base_revisions).length < currentRows.length) fail(400, 'base_revisions_required', '必须为所选的每个章节提供基础修订号。');
    if (currentRows.every((row) => row.reused)) {
      return { job_id: jobId, document_id: request.document_id, source_revision: request.source_revision,
        artifacts: currentRows.map(({ current, chapterId, logicalKey }) => ({ id: current.id, chapter_id: chapterId, logical_key: logicalKey, revision: Number(current.revision), fingerprint: current.fingerprint })), reused: true, applied_at: now() };
    }
    const stamp = now();
    const created = currentRows.filter((row) => !row.reused).map(({ chapterData, chapterId, logicalKey, expected }) => {
      const artifactId = randomUUID();
      const data = {
        schema_version: SCHEMA_VERSION,
        status: 'ready',
        source: {
          ...packageData.source,
          selected_chapter_indices: [chapterData.chapter.chapter_index],
          chapters: packageData.source.chapters.filter((chapter) => chapter.chapter_id === chapterId)
        },
        chapter: chapterData.chapter,
        synopsis: chapterData.synopsis,
        chapter_segments: chapterData.chapter_segments || [],
        ...(chapterData.overview ? { overview: chapterData.overview } : {}),
        scenes: chapterData.scenes,
        events: chapterData.events,
        facts: chapterData.facts,
        person_candidates: chapterData.person_candidates,
        sentence_cards: chapterData.sentence_cards,
        choice_points: chapterData.choice_points || [],
        rule_card_candidates: chapterData.rule_card_candidates || [],
        coverage: chapterData.coverage,
        usage: chapterData.usage,
        generation: {
          ...packageData.generation,
          generation_key: packageData.generation.generation_keys[chapterId]
        },
        prepared_at: stamp
      };
      const encoded = canonicalJson(data);
      return { artifact_id: artifactId, chapter_id: chapterId, logical_key: logicalKey, revision: expected + 1, fingerprint: digest(encoded), encoded, data };
    });
    const statements = [];
    for (const item of created) {
      statements.push({
        sql: 'INSERT INTO artifacts(id,owner_id,document_id,logical_key,fingerprint,revision,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
        params: [item.artifact_id, ownerId, request.document_id, item.logical_key, item.fingerprint, item.revision, 'ready', item.encoded, stamp]
      });
    }
    for (const item of created) {
      const current = currentRows.find((row) => row.chapterId === item.chapter_id)?.current;
      statements.push(current
        ? { sql: 'UPDATE artifact_aliases SET artifact_id=?,updated_at=?,metadata_revision=metadata_revision+1 WHERE owner_id=? AND document_id=? AND logical_key=? AND artifact_id=? AND metadata_revision=? AND deleted_at IS NULL', params: [item.artifact_id, stamp, ownerId, request.document_id, item.logical_key, current.id, Number(current.metadata_revision)], expectChanges: 1 }
        : { sql: 'INSERT INTO artifact_aliases(owner_id,document_id,logical_key,artifact_id,updated_at) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM artifact_aliases WHERE owner_id=? AND document_id=? AND logical_key=?)', params: [ownerId, request.document_id, item.logical_key, item.artifact_id, stamp, ownerId, request.document_id, item.logical_key], expectChanges: 1 });
    }
    const receipt = {
      job_id: jobId,
      document_id: request.document_id,
      source_revision: request.source_revision,
      artifacts: [
        ...created.map(({ artifact_id, chapter_id, logical_key, revision, fingerprint }) => ({ id: artifact_id, chapter_id, logical_key, revision, fingerprint })),
        ...currentRows.filter((row) => row.reused).map(({ current, chapterId, logicalKey }) => ({ id: current.id, chapter_id: chapterId, logical_key: logicalKey, revision: Number(current.revision), fingerprint: current.fingerprint }))
      ],
      applied_at: stamp
    };
    if (commitJob) statements.push({
      sql: "UPDATE jobs SET status='committed',result_json=?,updated_at=? WHERE id=? AND owner_id=? AND status='ready'",
      params: [canonicalJson({ ...packageData, application: receipt }), stamp, jobId, ownerId],
      expectChanges: 1
    });
    try { await this.db.batch(statements); }
    catch (error) {
      if (error.code === 'EXPECT_CHANGES' || String(error.code || '').startsWith('SQLITE_CONSTRAINT')) fail(409, 'artifact_revision_conflict', '章节资料或任务已被其他操作更新。');
      throw error;
    }
    if (commitJob) await this.jobs.event(ownerId, jobId, 'committed', { status: 'committed', artifact_count: created.length });
    return receipt;
  }

  async getPrepared(ownerId, documentId, chapterId) {
    await this.library.getDocument(ownerId, documentId);
    const artifact = await this.#currentArtifact(ownerId, documentId, chapterId);
    if(artifact?.alias_deleted_at)return null;
    return artifact ? { ...artifact, data: JSON.parse(artifact.data_json) } : null;
  }

  async #currentArtifact(ownerId, documentId, chapterId) {
    return this.db.get(`SELECT a.*,x.deleted_at AS alias_deleted_at,x.metadata_revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id
      WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?`, [ownerId, documentId, `chapter:${chapterId}`]);
  }

  async #beginBatch(job, batch, fingerprint) {
    const stamp = now();
    const request = { batch_index: batch.batch_index, chapter_id: batch.chapter_id, start: batch.start, end: batch.end, request_fingerprint: fingerprint };
    await this.db.run(`INSERT INTO job_batches(id,job_id,batch_index,status,request_json,created_at,updated_at)
      VALUES(?,?,?,'requesting',?,?,?) ON CONFLICT(job_id,batch_index) DO UPDATE SET
      status='requesting',request_json=excluded.request_json,error_json=NULL,updated_at=excluded.updated_at`,
    [randomUUID(), job.id, batch.batch_index, canonicalJson(request), stamp, stamp]);
  }

  async #saveBatchResponse(job, batchIndex, response) {
    await this.db.run("UPDATE job_batches SET status='response_saved',result_json=?,error_json=NULL,updated_at=? WHERE job_id=? AND batch_index=?", [canonicalJson(response), now(), job.id, batchIndex]);
  }

  async #saveBatchResult(job, batchIndex, result) {
    await this.db.run("UPDATE job_batches SET status='result_saved',result_json=?,error_json=NULL,updated_at=? WHERE job_id=? AND batch_index=?", [canonicalJson(result), now(), job.id, batchIndex]);
  }

  async #setBatchState(jobId, batchIndex, status, error) {
    await this.db.run('UPDATE job_batches SET status=?,error_json=?,updated_at=? WHERE job_id=? AND batch_index=?', [status, canonicalJson(error), now(), jobId, batchIndex]);
  }

  async #copySavedBatches(job, batches, connection) {
    const saved = new Map();
    const matchesRequest = async (row, contextJob) => {
      const batch = batches[Number(row.batch_index)];
      if (!batch) return false;
      let stored;
      try { stored = JSON.parse(row.request_json || '{}'); } catch { return false; }
      if (stored.chapter_id !== batch.chapter_id || Number(stored.start) !== batch.start || Number(stored.end) !== batch.end) return false;
      const previousFailure = await this.#previousBatchFailure(contextJob, batch);
      const compactOutput = ['chapter_preparation_output_truncated', 'chapter_preparation_citation_out_of_scope', 'chapter_preparation_json_invalid', 'chapter_preparation_output_invalid'].includes(previousFailure?.code);
      const expected = providerFingerprint(connection, promptFor(batch, contextJob.request.parameters, { compactOutput, revisionInstruction: String(contextJob.request.revision_instruction || '') }), contextJob.request.parameters, contextJob.request.prompt_snapshot);
      return stored.request_fingerprint === expected;
    };
    const currentRows = await this.db.all('SELECT * FROM job_batches WHERE job_id=? ORDER BY batch_index', [job.id]);
    for (const row of currentRows) {
      if (['result_saved', 'response_saved'].includes(row.status) && await matchesRequest(row, job)) saved.set(Number(row.batch_index), row);
    }
    let parentId = job.request?.retry_of;
    while (parentId) {
      const parent = await this.jobs.get(job.owner_id, parentId);
      const rows = await this.db.all('SELECT * FROM job_batches WHERE job_id=? ORDER BY batch_index', [parentId]);
      for (const row of rows) {
        if (saved.has(Number(row.batch_index))) continue;
        if (!await matchesRequest(row, parent)) continue;
        if (['result_saved', 'response_saved'].includes(row.status)) saved.set(Number(row.batch_index), row);
      }
      parentId = parent.request?.retry_of || '';
    }
    const copied = new Map();
    for (const [index, row] of saved) {
      if (!batches[index]) continue;
      const stamp = now();
      await this.db.run(`INSERT OR IGNORE INTO job_batches(id,job_id,batch_index,status,request_json,result_json,error_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`, [randomUUID(), job.id, index, row.status, row.request_json, row.result_json, row.error_json, stamp, stamp]);
      const current = await this.db.get('SELECT * FROM job_batches WHERE job_id=? AND batch_index=?', [job.id, index]);
      copied.set(index, current);
    }
    return copied;
  }

  async #previousBatchFailure(job, batch) {
    let parentId = job.request?.retry_of;
    while (parentId) {
      const parent = await this.jobs.get(job.owner_id, parentId);
      const rows = await this.db.all("SELECT * FROM job_batches WHERE job_id=? AND status IN ('failed','unknown')", [parentId]);
      for (const row of rows) {
        let stored;
        let error;
        try {
          stored = JSON.parse(row.request_json || '{}');
          error = JSON.parse(row.error_json || '{}');
        } catch { continue; }
        if (stored.chapter_id === batch.chapter_id && Number(stored.start) === batch.start && Number(stored.end) === batch.end) {
          return { code: error.code || (row.status === 'unknown' ? 'provider_result_unknown' : row.status), job_id: parentId };
        }
      }
      parentId = parent.request?.retry_of || '';
    }
    return null;
  }

  async #hasUnknownAncestor(job) {
    let parentId = job.id;
    let first = true;
    while (parentId) {
      const current = first ? job : await this.jobs.get(job.owner_id, parentId);
      const rows = await this.db.all('SELECT * FROM job_batches WHERE job_id=?', [parentId]);
      for (const row of rows) {
        if (row.status === 'unknown') return true;
        if (row.status !== 'requesting') continue;
        const request = JSON.parse(row.request_json || '{}');
        const attempt = await this.db.get('SELECT status FROM provider_attempts WHERE job_id=? AND request_fingerprint=? ORDER BY started_at DESC LIMIT 1', [parentId, request.request_fingerprint || '']);
        if (attempt && attempt.status !== 'failed') return true;
      }
      parentId = current.request?.retry_of || '';
      first = false;
    }
    return false;
  }
}
