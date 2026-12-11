import { createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { autoCompressConfigFingerprint, normalizeAutoCompressConfig } from './story-memory-auto-compress.mjs';

/** Pure, storage-free selection, validation, and projection for versioned memory summaries. */
const clone = (value) => structuredClone(value);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function cursorPosition(cursor = {}) {
  const chapter = Number(cursor.chapter_index);
  const end = Number(cursor.active_end ?? cursor.source_offset ?? cursor.active_window?.consumption_range?.end ?? cursor.next_offset ?? 0);
  return {
    chapterIndex: Number.isSafeInteger(chapter) ? chapter : 0,
    activeEnd: Number.isFinite(end) ? end : 0,
  };
}

function coordinateEligible(chapterValue, offsetValue, position) {
  const chapter = Number(chapterValue);
  if (!Number.isSafeInteger(chapter)) return true;
  if (chapter > position.chapterIndex) return false;
  if (chapter === position.chapterIndex && offsetValue != null) {
    const offset = Number(offsetValue);
    if (Number.isFinite(offset) && offset > position.activeEnd) return false;
  }
  return true;
}

function memoryEligible(entry, position) {
  if (!isRecord(entry)) return true;
  const chapterValue = entry.chapter_index ?? entry.start_chapter_index ?? entry.source_chapter_index;
  const revealAt = entry.reveal_at ?? entry.source_range?.start;
  if (!coordinateEligible(chapterValue, revealAt, position)) return false;

  const knownFrom = isRecord(entry.known_from) ? entry.known_from : null;
  if (knownFrom && !coordinateEligible(knownFrom.chapter_index, knownFrom.source_offset ?? knownFrom.offset, position)) return false;

  const unlock = isRecord(entry.unlock_condition) ? entry.unlock_condition : null;
  if (unlock && !coordinateEligible(unlock.chapter_index, unlock.source_offset, position)) return false;
  return true;
}

function eligibleEntries(value, position) {
  const source = Array.isArray(value) ? value : isRecord(value)
    ? Object.entries(value).map(([id, entry]) => isRecord(entry)
      ? { id, ...entry }
      : typeof entry === 'string' ? { id, text: entry } : { id, value: clone(entry) })
    : [];
  return source.filter((entry) => memoryEligible(entry, position)).map(clone);
}

function entryText(entry) {
  if (typeof entry === 'string') return entry;
  if (isRecord(entry)) {
    const value = entry.text ?? entry.content ?? entry.summary;
    return typeof value === 'string' ? value : '';
  }
  return '';
}

function textCharacters(entries) {
  return entries.reduce((total, entry) => total + Array.from(entryText(entry)).length, 0);
}

function makeSource(key, entries) {
  return { key, entries, fingerprint: digest(canonicalJson(entries)) };
}

function memoryGroups(world = {}, cursor = {}) {
  const position = cursorPosition(cursor);
  const worldEntries = eligibleEntries(world.memories, position);
  const characters = {};
  const sources = [];

  if (isCompressible(worldEntries)) sources.push(makeSource('world', worldEntries));
  for (const character of Array.isArray(world.characters) ? world.characters : []) {
    const id = String(character?.id ?? '');
    if (!id || Object.hasOwn(characters, id)) continue;
    const entries = eligibleEntries(character?.variable?.memories, position);
    Object.defineProperty(characters, id, { value: entries, enumerable: true, configurable: true, writable: true });
    if (isCompressible(entries)) sources.push(makeSource(`character:${id}`, entries));
  }
  return { worldEntries, characters, sources };
}

export function isCompressible(entries, options = {}) {
  const minEntries = options.min_entries ?? (options.auto ? 1 : 8);
  const minChars = options.trigger_chars ?? (options.auto ? 200 : 600);
  return entries.length >= minEntries && textCharacters(entries) >= minChars;
}

function exactKeys(value, expected) {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function validScopeKey(key) {
  return key === 'world' || (typeof key === 'string' && key.startsWith('character:') && key.length > 'character:'.length);
}

export function normalizedSummary(summary, entries, options = {}) {
  if (!Array.isArray(summary) || summary.length < 1 || (!options.auto && summary.length > 8)) return null;
  const values = [];
  for (const item of summary) {
    if (typeof item !== 'string') return null;
    const value = item.trim();
    const characters = Array.from(value).length;
    if (!characters || (!options.auto && characters > 400)) return null;
    values.push(value);
  }
  const summaryCharacters = values.reduce((total, item) => total + Array.from(item).length, 0);
  const originalCharacters = textCharacters(entries);
  if (!isCompressible(entries, options)) return null;
  const targetChars = options.target_chars;
  const maximum = targetChars
    ? Math.min(targetChars, originalCharacters - 1)
    : Math.floor(Math.min(2000, originalCharacters * 0.7));
  if (summaryCharacters > maximum || summaryCharacters >= originalCharacters) return null;
  return values;
}

function projectedScope(world, key, entries) {
  const saved = world?.memoryCompression?.scopes?.[key];
  if (!isRecord(saved) || !Number.isSafeInteger(saved.source_count) || saved.source_count < 1 || saved.source_count > entries.length) return null;
  const prefix = entries.slice(0, saved.source_count);
  const fingerprint = digest(canonicalJson(prefix));
  if (typeof saved.source_hash !== 'string' || saved.source_hash !== fingerprint) return null;
  const autoCfg = world?.memoryConfig?.auto_compress;
  const isWorld = key === 'world';
  const cfg = normalizeAutoCompressConfig(autoCfg)[isWorld ? 'world' : 'personal'];
  if (saved.derived && (!cfg || cfg.enabled !== true || saved.config_fingerprint !== autoCompressConfigFingerprint(autoCfg, isWorld ? 'world' : 'personal'))) return null;
  const options = {
    auto: Boolean(saved.derived),
    ...(saved.derived ? { trigger_chars: cfg.trigger_chars } : {}),
    ...(saved.derived ? { target_chars: cfg.target_chars } : {})
  };
  const summary = normalizedSummary(saved.summary, prefix, options);
  if (!summary) return null;
  return [
    ...summary.map((text, index) => ({
      id: `compressed:${digest(canonicalJson({ key, source_hash: fingerprint, index, text }))}`,
      text,
    })),
    ...entries.slice(saved.source_count).map(clone),
  ];
}

/** Select eligible world and character memory snapshots for compression. */
export function collectMemorySources(world, cursor) {
  return memoryGroups(world, cursor).sources;
}

/** Project only summaries whose stored source prefix still matches exactly. */
export function projectMemoryCompression(world, cursor) {
  const groups = memoryGroups(world, cursor);
  const validScopes = [];
  const worldProjection = projectedScope(world, 'world', groups.worldEntries);
  if (worldProjection) validScopes.push('world');
  const worldMemories = worldProjection || groups.worldEntries.map(clone);
  const characterMemories = {};
  for (const [id, entries] of Object.entries(groups.characters)) {
    const key = `character:${id}`;
    const projection = projectedScope(world, key, entries);
    if (projection) validScopes.push(key);
    const projected = projection || entries.map(clone);
    Object.defineProperty(characterMemories, id, { value: projected, enumerable: true, configurable: true, writable: true });
  }
  return { worldMemories, characterMemories, validScopes };
}

/** Parse a complete strict-JSON compression result against its source snapshots. */
export function parseMemoryCompression(content, sources, options = {}) {
  if (typeof content !== 'string') throw new TypeError('Memory compression response must be JSON text');
  let payload;
  try {
    payload = JSON.parse(content);
  } catch {
    let clean = content.trim().replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const fenced = clean.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced) clean = fenced[1].trim();
    try {
      payload = JSON.parse(clean);
    } catch {
      throw new TypeError('Memory compression response is not valid JSON');
    }
    if (!exactKeys(payload, ['scopes'])) {
      throw new TypeError('Memory compression response is not valid JSON');
    }
  }
  if (!exactKeys(payload, ['scopes']) || !Array.isArray(payload.scopes) || !Array.isArray(sources) || !sources.length) {
    throw new TypeError('Memory compression response must contain every source scope exactly once');
  }

  const sourceByKey = new Map();
  for (const source of sources) {
    if (!isRecord(source) || !validScopeKey(source.key) || !Array.isArray(source.entries) || sourceByKey.has(source.key)) {
      throw new TypeError('Memory compression sources are invalid');
    }
    const fingerprint = digest(canonicalJson(source.entries));
    if (source.fingerprint !== fingerprint || !isCompressible(source.entries, options)) throw new TypeError('Memory compression source fingerprint or scope is invalid');
    sourceByKey.set(source.key, { entries: source.entries, fingerprint, source });
  }
  if (payload.scopes.length !== sourceByKey.size) throw new TypeError('Memory compression response omitted or added a scope');

  const scopes = {};
  const seen = new Set();
  for (const scope of payload.scopes) {
    const memoryList=options.auto && exactKeys(scope,['key','memories']);
    if ((!memoryList && !exactKeys(scope, ['key', 'summary'])) || !sourceByKey.has(scope.key) || seen.has(scope.key)) {
      throw new TypeError('Memory compression response contains an unknown or repeated scope');
    }
    const source = sourceByKey.get(scope.key);
    const targetChars = source.source?.target_chars || options.scopes?.[scope.key]?.target_chars || options.target_chars || null;
    const scopeOptions = {
      ...options,
      ...(targetChars ? { target_chars: targetChars } : {})
    };
    let items = memoryList ? scope.memories : scope.summary;
    if (options.auto && targetChars) {
      // Keep complete facts in provider priority order. A missing group must never be invented.
      if (typeof items === 'string') items = [items];
      if (Array.isArray(items) && items.every(item => typeof item === 'string')) {
        let remaining = targetChars;
        const facts = [];
        for (const raw of items) {
          const item = raw.trim();
          if (!item) continue;
          const parts = Array.from(item).length > remaining ? item.split(/(?<=[。！？；.!?\n])/u) : [item];
          for (const part of parts) {
            const text = part.trim();
            const length = Array.from(text).length;
            if (!length || length > remaining) continue;
            facts.push(text);
            remaining -= length;
          }
        }
        items = facts;
      }
    }
    const summary = normalizedSummary(items, source.entries, scopeOptions);
    if (!summary) throw new TypeError('Memory compression summary is empty, oversized, or does not shrink the source');
    Object.defineProperty(scopes, scope.key, {
      value: { source_count: source.entries.length, source_hash: source.fingerprint, summary },
      enumerable: true, configurable: true, writable: true,
    });
    seen.add(scope.key);
  }
  return { version: 1, scopes };
}

/** Defensively sanitize and smooth model compression responses to fit contract limits. */
export function sanitizeModelCompressionContent(content, sources, scopeTargets = {}) {
  if (typeof content !== 'string') return content;
  let clean = content.trim().replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = clean.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) clean = fenced[1].trim();

  let payload;
  try {
    payload = JSON.parse(clean);
  } catch {
    const match = clean.match(/\{[\s\S]*\}/);
    if (match) {
      try { payload = JSON.parse(match[0]); } catch {}
    }
  }
  if (!payload || typeof payload !== 'object') return content;

  let rawScopes = Array.isArray(payload.scopes) ? payload.scopes : [];
  if (!rawScopes.length && Array.isArray(payload)) rawScopes = payload;

  const sanitizedScopes = [];
  for (const source of sources || []) {
    const key = source.key;
    const found = rawScopes.find((s) => s && (s.key === key || s.scope_key === key || s.scope === key));
    const entries = source.entries || [];
    const origChars = entries.reduce((total, entry) => {
      const text = typeof entry === 'string' ? entry : (entry?.text ?? entry?.content ?? entry?.summary ?? '');
      return total + Array.from(String(text)).length;
    }, 0);
    const targetChars = source.target_chars || scopeTargets[key]?.target_chars;
    const maximum = targetChars
      ? Math.min(targetChars, origChars - 1)
      : Math.floor(Math.min(2000, origChars * 0.7));

    let summaryItems = [];
    if (found) {
      if (Array.isArray(found.summary)) summaryItems = found.summary;
      else if (typeof found.summary === 'string' && found.summary.trim()) summaryItems = [found.summary.trim()];
      else if (typeof found.text === 'string' && found.text.trim()) summaryItems = [found.text.trim()];
    }

    let cleanedItems = [];
    for (const item of summaryItems) {
      if (typeof item !== 'string') continue;
      const t = item.trim();
      if (!t) continue;
      const chars = Array.from(t);
      cleanedItems.push(chars.length > 400 ? chars.slice(0, 400).join('') : t);
    }
    if (cleanedItems.length > 8) cleanedItems = cleanedItems.slice(0, 8);

    if (cleanedItems.length > 0) {
      let budget = maximum;
      const trimmed = [];
      for (const item of cleanedItems) {
        if (budget <= 0) break;
        const chars = Array.from(item);
        if (chars.length <= budget) {
          trimmed.push(item);
          budget -= chars.length;
        } else {
          const sliceLen = Math.max(1, budget);
          trimmed.push(chars.slice(0, sliceLen).join(''));
          budget = 0;
          break;
        }
      }
      cleanedItems = trimmed.filter((t) => t.trim().length > 0);
    }

    if (!cleanedItems.length && entries.length) {
      const firstText = String(entries[0]?.text || entries[0]?.content || entries[0] || '记忆摘要').trim();
      const safeLen = Math.min(maximum, 200, origChars - 1);
      cleanedItems = [Array.from(firstText).slice(0, safeLen).join('')];
    }

    sanitizedScopes.push({
      key,
      summary: cleanedItems
    });
  }

  return JSON.stringify({ scopes: sanitizedScopes });
}

