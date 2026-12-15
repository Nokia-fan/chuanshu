import { SOURCE_OFFSET_BASIS } from './source-text.mjs';

export const DEFAULT_SOURCE_WINDOW_CHARS = 1200;
export const DEFAULT_MODEL_SOURCE_WINDOW_CHARS = 2000;
export const MIN_SOURCE_WINDOW_CHARS = 10;
export const MAX_SOURCE_WINDOW_CHARS = 20_000;

const CUT_MARKS = new Set(['。', '！', '？', '!', '?', '…', '”', '’', '"', "'"]);

function boundedInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(MIN_SOURCE_WINDOW_CHARS, Math.min(MAX_SOURCE_WINDOW_CHARS, Math.trunc(number)));
}

function paragraphBoundary(points, start, target, endLimit) {
  const advance = target - start;
  const drift = Math.min(180, Math.max(40, Math.floor(advance * 0.2)));
  const targetMin = Math.max(start + Math.min(600, Math.floor(advance * 0.5)), target - drift);
  const targetMax = Math.min(endLimit, target + drift);
  let best = -1;
  let distance = Infinity;
  for (let index = start; index < points.length; index += 1) {
    const newline = points[index] === '\n';
    const indentation = /[ \t\u3000]/u.test(points[index] || '')
      && index > start && !/[ \t\u3000]/u.test(points[index - 1] || '');
    if (!newline && !indentation) continue;
    let cut = index;
    while (cut < points.length && /[ \t\u3000\n]/u.test(points[cut] || '')) cut += 1;
    if (indentation && cut - index < 2) { index = cut - 1; continue; }
    if (cut < targetMin || cut > targetMax) {
      index = cut - 1;
      continue;
    }
    const current = Math.abs(cut - target);
    if (current < distance) { best = cut; distance = current; }
    index = cut - 1;
  }
  // End-of-chapter is also a paragraph boundary when the last paragraph has no trailing newline.
  if (points.length >= targetMin && points.length <= targetMax) {
    const current = Math.abs(points.length - target);
    if (current < distance) best = points.length;
  }
  return best;
}

function sentenceBoundary(points, start, target, endLimit) {
  const drift = Math.max(60, Math.min(180, Math.floor((target - start) * 0.12)));
  let best = -1;
  let distance = Infinity;
  for (let index = Math.max(start + 1, target - drift); index < Math.min(points.length, target + drift); index += 1) {
    if (!CUT_MARKS.has(points[index]) && points[index] !== '\n') continue;
    let cut = index + 1;
    while (cut < points.length && ['”', '’', '"', "'"].includes(points[cut])) cut += 1;
    if (cut > endLimit) continue;
    const current = Math.abs(cut - target);
    if (current < distance) { best = cut; distance = current; }
  }
  return best;
}

export const DEFAULT_ADVANCE_PARAGRAPHS = 1;
export const MIN_ADVANCE_PARAGRAPHS = 1;
export const MAX_ADVANCE_PARAGRAPHS = 50;

export function findParagraphEnd(points, start, paragraphCount = 1) {
  const safeStart = Math.max(0, Math.min(points.length, Math.trunc(Number(start) || 0)));
  if (safeStart >= points.length) return points.length;

  let count = 0;
  let index = safeStart;
  const targetCount = Math.max(1, Math.trunc(Number(paragraphCount) || 1));

  while (index < points.length && count < targetCount) {
    while (index < points.length && /[ \t\u3000\r\n]/u.test(points[index] || '')) {
      index += 1;
    }
    if (index >= points.length) break;

    while (index < points.length) {
      const char = points[index];
      if (char === '\n') {
        while (index < points.length && /[ \t\u3000\r\n]/u.test(points[index] || '')) {
          index += 1;
        }
        count += 1;
        break;
      }
      const isIndent = (char === '\u3000' || (char === ' ' && points[index + 1] === ' '))
        && index > safeStart && !/[ \t\u3000\r\n]/u.test(points[index - 1] || '');
      if (isIndent) {
        count += 1;
        break;
      }
      index += 1;
    }

    if (index >= points.length) {
      count += 1;
      return points.length;
    }
  }

  return Math.min(points.length, Math.max(safeStart + 1, index));
}

// Use the same paragraph breaks as automatic progression. An indented opening
// starts at zero so that previous/next round trips preserve the chapter start.
export function paragraphOffsets(text) {
  const points = Array.from(text);
  const starts = [];
  for (let start = 0; start < points.length;) {
    starts.push(start);
    start = findParagraphEnd(points, start, 1);
  }
  return starts;
}

// Chapter lengths are already indexed. Read prose only for paragraph moves,
// one chapter at a time, and never count a synthetic separator between chapters.
export async function shiftSourcePosition(chapters, current, unit, delta, readText) {
  const index = chapters.findIndex(c => c.chapter_index === current.chapter_index);
  if (index < 0) throw new Error('找不到当前位置对应的原文。');
  const direction = Math.sign(delta);
  let remaining = Math.abs(delta);
  let target = current;
  for (let i = index; i >= 0 && i < chapters.length; i += direction) {
    const chapter = chapters[i];
    const starts = unit === 'paragraphs' ? paragraphOffsets(await readText(chapter)) : null;
    const count = starts ? starts.length : chapter.codepoint_length;
    if (!count) continue;
    let pos = direction > 0 ? -1 : count;
    if (i === index) {
      pos = starts ? starts.findLastIndex(offset => offset <= current.start) : current.start;
    }
    const available = direction > 0 ? count - 1 - pos : pos;
    const next = pos + direction * Math.min(remaining, available);
    target = {chapter_index: chapter.chapter_index, start: starts ? starts[next] : next};
    remaining -= Math.min(remaining, available);
    if (!remaining) break;
  }
  return {...target, limited: remaining > 0};
}

export function countSourceParagraphs(text) {
  const paragraphs = String(text || '').split(/\n+|[ \t\u3000]{2,}/u).map((item) => item.trim()).filter(Boolean);
  return Math.max(1, paragraphs.length);
}

/**
 * Build the immutable original-text window used by both a live turn and its prefetch.
 * Supports dual-mode progression:
 * - 'chars': Advance by target Unicode code points, snapping to nearby paragraph or sentence boundaries.
 * - 'paragraphs': Advance by exact paragraph count.
 */
export function buildSourceWindow({
  chapter,
  document,
  start = 0,
  exactEnd,
  stepMode = 'chars',
  advanceChars = DEFAULT_SOURCE_WINDOW_CHARS,
  advanceParagraphs = DEFAULT_ADVANCE_PARAGRAPHS,
  role = 'current'
}) {
  const text = String(chapter?.text || '');
  const points = Array.from(text);
  const safeStart = Math.max(0, Math.min(points.length, Math.trunc(Number(start) || 0)));
  if (safeStart >= points.length) return null;

  let end;
  const isParagraphMode = stepMode === 'paragraphs';

  if (exactEnd !== undefined) {
    if (!Number.isSafeInteger(exactEnd) || exactEnd <= safeStart || exactEnd > points.length) return null;
    end = exactEnd;
  } else if (isParagraphMode) {
    end = findParagraphEnd(points, safeStart, advanceParagraphs);
  } else {
    const advance = boundedInteger(advanceChars, DEFAULT_SOURCE_WINDOW_CHARS);
    const target = Math.min(points.length, safeStart + advance);
    end = target;
    if (target < points.length) {
      const endLimit = Math.min(points.length, target + Math.max(180, Math.floor(advance * 0.2)));
      const paragraphEnd = paragraphBoundary(points, safeStart, target, endLimit);
      const sentenceEnd = sentenceBoundary(points, safeStart, target, endLimit);
      const chosen = paragraphEnd > 0 ? paragraphEnd : sentenceEnd;
      if (chosen > safeStart) end = chosen;
    }
  }

  const range = {
    document_id: document.id,
    document_revision: document.source_revision,
    chapter_id: chapter.id,
    chapter_index: Number(chapter.chapter_index),
    chapter_sha256: chapter.text_hash,
    normalizer_version: document.normalizer_version,
    offset_basis: SOURCE_OFFSET_BASIS,
    start: safeStart,
    end
  };
  const windowText = points.slice(safeStart, end).join('');
  const windowId = `w_${chapter.id}_${safeStart}_${end}`;
  return {
    window_id: windowId,
    scene_id: `source_${chapter.id}_${safeStart}_${end}`,
    scene_label: `${chapter.title} · 原文场景 ${safeStart + 1}–${end}`,
    source_ranges: [range],
    consumption_range: range,
    role,
    step_mode: isParagraphMode ? 'paragraphs' : 'chars',
    state: 'text_ready',
    text: windowText,
    char_count: end - safeStart,
    paragraph_count: countSourceParagraphs(windowText),
    artifact_id: '',
    artifact_revision: null,
    facts: [],
    events: [],
    sentence_cards: [],
    character_candidates: []
  };
}
