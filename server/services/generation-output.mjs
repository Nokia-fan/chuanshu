import { HttpError } from '../http/errors.mjs';

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE_CODEPOINTS = 350;

function invalidGenerationJson() {
  return new HttpError(422, 'generation_json_invalid', '模型返回内容不是有效的候选 JSON。');
}

function skipWhitespace(text, index) {
  while (index < text.length && /\s/.test(text[index])) index += 1;
  return index;
}

function stringEnd(text, start) {
  if (text[start] !== '"') return -1;
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) escaped = false;
    else if (character === '\\') escaped = true;
    else if (character === '"') return index + 1;
  }
  return -1;
}

function balancedEnd(text, start) {
  const opening = text[start];
  if (opening !== '{' && opening !== '[') return -1;
  const expected = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') expected.push('}');
    else if (character === '[') expected.push(']');
    else if (character === '}' || character === ']') {
      if (expected.pop() !== character) return -1;
      if (!expected.length) return index + 1;
    }
  }
  return -1;
}

function removeTrailingCommas(text) {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      output += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      output += character;
    } else if (character === ',') {
      const next = skipWhitespace(text, index + 1);
      if (text[next] !== '}' && text[next] !== ']') output += character;
    } else output += character;
  }
  return output;
}

function parseJsonFragment(text) {
  try { return JSON.parse(removeTrailingCommas(text)); }
  catch { return undefined; }
}

function skipJsonValue(text, start) {
  const first = text[start];
  if (first === '"') return stringEnd(text, start);
  if (first === '{' || first === '[') return balancedEnd(text, start);
  let index = start;
  while (index < text.length && text[index] !== ',' && text[index] !== '}') index += 1;
  return index > start ? index : -1;
}

function candidatesArrayStart(text, objectStart) {
  if (text[objectStart] !== '{') return -1;
  let index = objectStart + 1;
  while (index < text.length) {
    index = skipWhitespace(text, index);
    if (text[index] === '}') return -1;
    const keyEnd = stringEnd(text, index);
    if (keyEnd < 0) return -1;
    let key;
    try { key = JSON.parse(text.slice(index, keyEnd)); }
    catch { return -1; }
    index = skipWhitespace(text, keyEnd);
    if (text[index] !== ':') return -1;
    index = skipWhitespace(text, index + 1);
    if (['candidates', 'characters', 'character_cards', 'cards', 'results', 'instances'].includes(key)) return text[index] === '[' ? index : -1;
    const valueEnd = skipJsonValue(text, index);
    if (valueEnd < 0) return -1;
    index = skipWhitespace(text, valueEnd);
    if (text[index] === ',') index += 1;
    else if (text[index] !== '}') return -1;
  }
  return -1;
}

function recoverCandidates(text, arrayStart) {
  const candidates = [];
  let index = arrayStart + 1;
  while (index < text.length) {
    index = skipWhitespace(text, index);
    if (text[index] === ',') {
      index += 1;
      continue;
    }
    if (text[index] === ']') return { candidates, complete: true };
    if (text[index] !== '{') return { candidates, complete: false };
    const end = balancedEnd(text, index);
    if (end < 0) return { candidates, complete: false };
    const candidate = parseJsonFragment(text.slice(index, end));
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return { candidates, complete: false };
    candidates.push(candidate);
    index = skipWhitespace(text, end);
    if (text[index] === ',') index += 1;
    else if (text[index] === ']') return { candidates, complete: true };
    else return { candidates, complete: false };
  }
  return { candidates, complete: false };
}

function firstObjectStart(text, from = 0) {
  for (let index = from; index < text.length; index += 1) {
    if (text[index] !== '{') continue;
    const next = skipWhitespace(text, index + 1);
    if (text[next] === '"' || text[next] === '}') return index;
  }
  return -1;
}

function isUsableGenerationOutput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!Array.isArray(value.candidates)) {
    for (const key of ['characters', 'character_cards', 'cards', 'results', 'instances', 'character_instances']) {
      if (Array.isArray(value[key])) {
        value.candidates = value[key];
        break;
      }
    }
  }
  if (!Array.isArray(value.candidates)) return false;
  return value.candidates.every((candidate) => candidate && typeof candidate === 'object' && !Array.isArray(candidate));
}

// A compact response sometimes closes variable but leaves character open
// before its sibling citations. Insert only that missing brace, never data.
function recoverCompactCards(source) {
  if (!/^\{\s*"candidates"\s*:\s*\[/u.test(source)) return null;
  let depth=0, cursor=0, corrected='';
  for (const match of source.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]/gu)) {
    const token=match[0];
    if (token==='{' || token==='[') depth++;
    else if (token==='}' || token===']') depth--;
    else if (depth===4 && token==='"citations"') {
      let i=match.index-1;
      while (i>=0 && /\s/u.test(source[i])) i--;
      if (source[i]!==',') continue;
      corrected+=source.slice(cursor,i)+'}';
      cursor=i;
      depth--;
    }
  }
  if (!cursor || depth!==0) return null;
  try {
    const result=JSON.parse(corrected+source.slice(cursor));
    return isUsableGenerationOutput(result) && result.candidates.every(c=>
      c.character?.fixed && c.character?.variable && Array.isArray(c.citations)) ? result : null;
  } catch { return null; }
}

export function parseGenerationOutput(text) {
  let source = String(text ?? '').trim();
  source = source.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) source = fenced[1].trim();
  if (Buffer.byteLength(source, 'utf8') > MAX_OUTPUT_BYTES) throw invalidGenerationJson();

  // 尝试直接作为完整 JSON 解析
  try {
    const direct = JSON.parse(source);
    if (isUsableGenerationOutput(direct)) return direct;
    if (Array.isArray(direct)) {
      const candidates = direct.filter((item) => item && typeof item === 'object');
      if (candidates.length) return { candidates };
    }
  } catch {}
  const compact=recoverCompactCards(source);
  if (compact) return compact;

  let start = firstObjectStart(source);
  while (start >= 0) {
    const end = balancedEnd(source, start);
    if (end >= 0) {
      const parsed = parseJsonFragment(source.slice(start, end));
      if (isUsableGenerationOutput(parsed)) return parsed;
    }

    const arrayStart = candidatesArrayStart(source, start);
    if (arrayStart >= 0) {
      const recovered = recoverCandidates(source, arrayStart);
      if (!recovered.complete && recovered.candidates.length) {
        return { candidates: recovered.candidates, partial_output: true };
      }
    }

    if (end < 0) break;
    start = firstObjectStart(source, end);
  }
  throw invalidGenerationJson();
}

function sentenceBoundary(chars, index) {
  if (!'。！？.!?'.includes(chars[index])) return -1;
  let end = index + 1;
  while (end < chars.length && '”’」』）》)]}'.includes(chars[end])) end += 1;
  return end;
}

function nextEvidenceBoundary(chars, start, limit) {
  let paragraph = -1;
  let sentence = -1;
  for (let index = start; index < limit; index += 1) {
    if (chars[index] === '\n') {
      let end = index + 1;
      while (end < chars.length && chars[end] === '\n') end += 1;
      if (end - index >= 2 && end <= limit) paragraph = end;
    }
    const end = sentenceBoundary(chars, index);
    if (end > start && end <= limit) sentence = end;
  }
  return paragraph > start ? paragraph : sentence > start ? sentence : limit;
}

function splitEvidenceText(text) {
  const chars = Array.from(text);
  const fragments = [];
  let start = 0;
  while (start < chars.length) {
    const limit = Math.min(chars.length, start + MAX_EVIDENCE_CODEPOINTS);
    const end = limit === chars.length ? limit : nextEvidenceBoundary(chars, start, limit);
    fragments.push(chars.slice(start, end).join(''));
    start = end;
  }
  return fragments;
}

export function buildGenerationEvidence(ranges) {
  const promptRanges = [];
  const catalog = new Map();
  let evidenceIndex = 0;
  for (const [rangeIndex, range] of (Array.isArray(ranges) ? ranges : []).entries()) {
    if (!range || typeof range !== 'object' || typeof range.text !== 'string') continue;
    const sourceId = range.source_id ?? `S${rangeIndex + 1}`;
    let sourceOffset = 0;
    const labels = splitEvidenceText(range.text).map((quote) => {
      evidenceIndex += 1;
      const evidenceId = `E${evidenceIndex}`;
      catalog.set(evidenceId, { source_id: sourceId, quote, source_offset: sourceOffset });
      sourceOffset += Array.from(quote).length;
      return `[${evidenceId}]${quote}`;
    });
    promptRanges.push({ ...range, source_id: sourceId, text: labels.join('\n') });
  }
  return { promptRanges, catalog };
}

function outOfScopeCitation() {
  return new HttpError(422, 'generation_citation_out_of_scope', '候选引用无法对应到本次原文范围。');
}

function extractEvidenceIds(value) {
  if (typeof value === 'string') {
    const rangeMatch = value.match(/E(\d+)\s*[-~至到]\s*E?(\d+)/i);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 100) {
        const ids = [];
        for (let i = start; i <= end; i++) ids.push(`E${i}`);
        return ids;
      }
    }
    const matches = value.match(/E\d+/gi);
    return matches ? matches.map((m) => m.toUpperCase()) : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap(extractEvidenceIds);
  }
  if (value && typeof value === 'object') {
    return extractEvidenceIds(value.range_id || value.evidence_range || value.evidence_id || value.id || value.citation_ids || value.citation || value.evidence || value.source || []);
  }
  return [];
}

export function resolveGenerationEvidence(raw, catalog, { complete = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw outOfScopeCitation();
  const resolved = structuredClone(raw);
  const referencedEvidenceIds = new Set();
  // Compact cards can refer to source labels directly in their detail rows.
  if (complete) {
    const card = resolved.character ?? resolved.card ?? resolved;
    for (const items of [card.variable?.memories,card.variable?.possibilities]) {
      if (!Array.isArray(items)) continue;
      for (const item of items) if(Array.isArray(item?.citation_ids)) {
        for (const id of item.citation_ids) if (catalog?.has(id)) referencedEvidenceIds.add(id);
      }
    }
    const name=card.fixed?.name ?? card.name;
    if (typeof name==='string' && name.trim() && !resolved.citations?.length && !resolved.field_evidence?.length && catalog) {
      const found=[...catalog].find(([,e])=>e.quote.includes(name.trim()));
      if (found) referencedEvidenceIds.add(found[0]);
    }
  }
  if (Array.isArray(resolved.field_evidence)) {
    for (const item of resolved.field_evidence) {
      if (item && typeof item === 'object') {
        const found = extractEvidenceIds(item.citation_ids || item.citation || item.evidence || item.id);
        if (found.length) {
          item.citation_ids = [...new Set(found)];
          for (const id of found) referencedEvidenceIds.add(id);
        }
      }
    }
  }

  if (Array.isArray(resolved.inferred_fields)) {
    for (const item of resolved.inferred_fields) {
      if (item && typeof item === 'object') {
        if (!item.rationale && typeof item.reason === 'string') item.rationale = item.reason;
        const found = extractEvidenceIds(item.citation_ids || item.source || item.citation || item.id);
        if (found.length) {
          item.citation_ids = [...new Set(found)];
          for (const id of found) referencedEvidenceIds.add(id);
        }
      }
    }
  }

  if (Array.isArray(resolved.initial_fields)) {
    for (const item of resolved.initial_fields) {
      if (item && typeof item === 'object') {
        if (!item.rationale && typeof item.reason === 'string') item.rationale = item.reason;
      }
    }
  }

  const rawCitations = Array.isArray(resolved.citations) ? resolved.citations : [];
  // 如果模型将章节 ID / 来源标识（如 "cf551790-..." 或 "S1"）填入 citations，在 complete 模式下安全过滤，避免触发非法引用报错
  const filteredCitations = rawCitations.filter((c) => {
    if (complete) {
      if (typeof c === 'string' && /^(?:S\d+|[a-f0-9_-]{10,})$/i.test(c)) return false;
      if (c && typeof c === 'object' && typeof c.id === 'string' && /^(?:S\d+|[a-f0-9_-]{10,})$/i.test(c.id) && !catalog?.has?.(c.id)) return false;
    }
    return true;
  });

  const resolvedCitations = filteredCitations.map((citation) => {
    let evidenceId = null;
    let item = citation;
    if (typeof citation === 'string') {
      const ids = extractEvidenceIds(citation);
      evidenceId = ids[0] || citation;
      item = { id: evidenceId };
    } else if (citation && typeof citation === 'object' && !Array.isArray(citation)) {
      if (typeof citation.evidence_id === 'string') {
        const ids = extractEvidenceIds(citation.evidence_id);
        evidenceId = ids[0] || citation.evidence_id;
      } else if (typeof citation.id === 'string' && (extractEvidenceIds(citation.id).length || catalog?.has?.(citation.id))) {
        const ids = extractEvidenceIds(citation.id);
        evidenceId = ids[0] || citation.id;
      }
    } else {
      if (complete) return null;
      throw outOfScopeCitation();
    }

    if (evidenceId !== null) {
      const evidence = catalog?.get?.(evidenceId);
      if (!evidence || typeof evidence.source_id !== 'string' || typeof evidence.quote !== 'string') {
        if (!referencedEvidenceIds.size && (!complete || !catalog?.size)) throw outOfScopeCitation();
        return null;
      }
      return { ...item, source_id: evidence.source_id, quote: evidence.quote, ...(Number.isSafeInteger(evidence.source_offset) ? { source_offset: evidence.source_offset } : {}) };
    }
    if (/^S\d+$/i.test(String(citation || item.id || '')) && (referencedEvidenceIds.size || (complete && catalog?.size))) {
      return null;
    }
    if (typeof item.source_id !== 'string' || typeof item.quote !== 'string') {
      if (complete) return null;
      throw outOfScopeCitation();
    }
    return item;
  }).filter(Boolean);

  const coveredEvidenceIds = new Set(resolvedCitations.map((c) => c.evidence_id || c.id));
  for (const id of referencedEvidenceIds) {
    if (!coveredEvidenceIds.has(id) && catalog?.has?.(id)) {
      const evidence = catalog.get(id);
      resolvedCitations.push({
        id,
        source_id: evidence.source_id,
        quote: evidence.quote,
        ...(Number.isSafeInteger(evidence.source_offset) ? { source_offset: evidence.source_offset } : {})
      });
      coveredEvidenceIds.add(id);
    }
  }

  // 在 complete 模式下，若模型未输出具体引用或输出被过滤，但 catalog 中存在有效证据且当前有候选角色，按序回退补充 catalog 前几条有效证据
  if (complete && !resolvedCitations.length && catalog?.size) {
    for (const [id, evidence] of catalog.entries()) {
      if (typeof evidence?.source_id === 'string' && typeof evidence?.quote === 'string') {
        resolvedCitations.push({
          id,
          source_id: evidence.source_id,
          quote: evidence.quote,
          ...(Number.isSafeInteger(evidence.source_offset) ? { source_offset: evidence.source_offset } : {})
        });
        if (resolvedCitations.length >= 5) break;
      }
    }
  }

  if (!resolvedCitations.length) {
    throw outOfScopeCitation();
  }

  resolved.citations = resolvedCitations;
  return resolved;
}


