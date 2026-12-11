import { createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { HttpError } from '../http/errors.mjs';

const clone = (value) => structuredClone(value);
const digest = (value) => createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const DEFAULT_MEMORY_AUTO_CONFIG = Object.freeze({
  world: {
    enabled: true,
    trigger_chars: 600,
    target_chars: 250,
    prompt: '',
    keywords: ''
  },
  character: {
    enabled: true,
    trigger_chars: 400,
    target_chars: 150,
    prompt: '',
    keywords: ''
  }
});

function normalizeScopeConfig(raw = {}, fallback = {}) {
  const input = isRecord(raw) ? raw : {};
  const enabled = input.enabled == null ? Boolean(fallback.enabled) : Boolean(input.enabled);
  const triggerChars = Number(input.trigger_chars ?? fallback.trigger_chars ?? 600);
  const targetChars = Number(input.target_chars ?? fallback.target_chars ?? 250);

  if (!Number.isSafeInteger(triggerChars) || triggerChars < 200 || triggerChars > 60000) {
    throw new HttpError(400, 'memory_config_invalid', '触发字数必须在 200 到 60,000 字符之间。');
  }
  if (!Number.isSafeInteger(targetChars) || targetChars < 100 || targetChars >= triggerChars) {
    throw new HttpError(400, 'memory_config_invalid', '压缩目标字数必须在 100 字符以上且必须严格小于触发字数。');
  }

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim().slice(0, 4000) : (fallback.prompt || '');
  let keywords = '';
  if (Array.isArray(input.keywords)) {
    keywords = input.keywords.map(String).map((k) => k.trim()).filter(Boolean).join('、');
  } else if (typeof input.keywords === 'string') {
    keywords = input.keywords.trim();
  } else {
    keywords = fallback.keywords || '';
  }
  if (keywords.length > 1000) {
    throw new HttpError(400, 'memory_config_invalid', '关键词长度不能超过 1000 字符。');
  }

  return {
    enabled,
    trigger_chars: triggerChars,
    target_chars: targetChars,
    prompt,
    keywords
  };
}

/**
 * 校验并规范化记忆自动压缩设置
 * @param {any} config
 * @returns {Object} normalized config
 */
export function validateMemoryConfig(config) {
  if (config == null) return clone(DEFAULT_MEMORY_AUTO_CONFIG);
  if (!isRecord(config)) {
    throw new HttpError(400, 'memory_config_invalid', '记忆自动压缩配置必须是对象。');
  }

  const world = normalizeScopeConfig(config.world, DEFAULT_MEMORY_AUTO_CONFIG.world);
  const character = normalizeScopeConfig(config.character, DEFAULT_MEMORY_AUTO_CONFIG.character);

  return { world, character };
}

export function entryText(entry) {
  if (typeof entry === 'string') return entry;
  if (isRecord(entry)) {
    const value = entry.text ?? entry.content ?? entry.summary;
    return typeof value === 'string' ? value : '';
  }
  return '';
}

export function textCharacters(entries) {
  return (Array.isArray(entries) ? entries : []).reduce(
    (total, entry) => total + Array.from(entryText(entry)).length,
    0
  );
}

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

export function eligibleEntries(value, position) {
  const source = Array.isArray(value) ? value : isRecord(value)
    ? Object.entries(value).map(([id, entry]) => isRecord(entry)
      ? { id, ...entry }
      : typeof entry === 'string' ? { id, text: entry } : { id, value: clone(entry) })
    : [];
  return source.filter((entry) => memoryEligible(entry, position)).map(clone);
}

/**
 * 规划待自动压缩的记忆源
 * 支持增量尾部压缩：若既有压缩有效，仅取“既有摘要 + 新增尾部”，防止条目过大导致超限失败。
 */
export function planAutoMemoryCompression(world = {}, cursor = {}, memoryConfig = {}, existingDerived = {}) {
  const config = validateMemoryConfig(memoryConfig);
  const position = cursorPosition(cursor);
  const plannedSources = [];

  // 1. 世界记忆分区
  if (config.world.enabled) {
    const rawEntries = eligibleEntries(world.memories, position);
    const totalChars = textCharacters(rawEntries);
    if (rawEntries.length >= 2 && totalChars >= config.world.trigger_chars) {
      const derived = existingDerived['world'];
      const rawHash = digest(canonicalJson(rawEntries));
      const alreadyCurrent = derived && derived.source_count === rawEntries.length && derived.source_hash === rawHash;

      if (!alreadyCurrent) {
        let entriesToCompress = rawEntries;
        // 增量尾部压缩检查：若既有摘要覆盖前缀且仍匹配，将输入替换为“既有摘要条目 + 新增尾部”，保持输入有界
        if (derived && derived.source_count > 0 && derived.source_count < rawEntries.length && Array.isArray(derived.summary)) {
          const prefixHash = digest(canonicalJson(rawEntries.slice(0, derived.source_count)));
          if (prefixHash === derived.source_hash) {
            const summaryEntries = derived.summary.map((text, idx) => ({
              id: `prev_summary_${idx}`,
              text: `[前期摘要] ${text}`
            }));
            const tailEntries = rawEntries.slice(derived.source_count);
            entriesToCompress = [...summaryEntries, ...tailEntries];
          }
        }

        plannedSources.push({
          key: 'world',
          entries: entriesToCompress,
          fingerprint: digest(canonicalJson(entriesToCompress)),
          full_count: rawEntries.length,
          full_hash: rawHash,
          target_chars: config.world.target_chars,
          prompt: config.world.prompt,
          keywords: config.world.keywords
        });
      }
    }
  }

  // 2. 角色个人记忆分区
  if (config.character.enabled) {
    for (const character of Array.isArray(world.characters) ? world.characters : []) {
      const charId = String(character?.id ?? '');
      if (!charId) continue;
      const rawEntries = eligibleEntries(character?.variable?.memories, position);
      const totalChars = textCharacters(rawEntries);
      if (rawEntries.length >= 2 && totalChars >= config.character.trigger_chars) {
        const scopeKey = `character:${charId}`;
        const derived = existingDerived[scopeKey];
        const rawHash = digest(canonicalJson(rawEntries));
        const alreadyCurrent = derived && derived.source_count === rawEntries.length && derived.source_hash === rawHash;

        if (!alreadyCurrent) {
          let entriesToCompress = rawEntries;
          if (derived && derived.source_count > 0 && derived.source_count < rawEntries.length && Array.isArray(derived.summary)) {
            const prefixHash = digest(canonicalJson(rawEntries.slice(0, derived.source_count)));
            if (prefixHash === derived.source_hash) {
              const summaryEntries = derived.summary.map((text, idx) => ({
                id: `prev_summary_${idx}`,
                text: `[前期摘要] ${text}`
              }));
              const tailEntries = rawEntries.slice(derived.source_count);
              entriesToCompress = [...summaryEntries, ...tailEntries];
            }
          }

          plannedSources.push({
            key: scopeKey,
            entries: entriesToCompress,
            fingerprint: digest(canonicalJson(entriesToCompress)),
            full_count: rawEntries.length,
            full_hash: rawHash,
            target_chars: config.character.target_chars,
            prompt: config.character.prompt,
            keywords: config.character.keywords
          });
        }
      }
    }
  }

  return plannedSources;
}

/**
 * 将从独立派生缓存读取的自动摘要安全合并至 world.memoryCompression
 * 保证：
 * 1. 若对应开关关闭，不予生效（回退到原始记忆）；
 * 2. 若原始记忆前缀已被修改或截断，不予生效；
 * 3. 原始数据在 world.memories / character.variable.memories 中完全保留。
 */
export function mergeDerivedMemoryCompressions(world, derivedRows = []) {
  if (!isRecord(world)) return;
  const config = validateMemoryConfig(world.memoryConfig);
  if (!Array.isArray(derivedRows) || derivedRows.length === 0) return;

  world.memoryCompression = world.memoryCompression && isRecord(world.memoryCompression)
    ? world.memoryCompression
    : { version: 1, scopes: {} };
  world.memoryCompression.scopes = world.memoryCompression.scopes || {};

  const charsById = new Map((Array.isArray(world.characters) ? world.characters : []).map((c) => [String(c.id), c]));

  for (const row of derivedRows) {
    const scopeKey = String(row.scope_key || '');
    let isEnabled = false;
    let currentEntries = [];

    if (scopeKey === 'world') {
      isEnabled = config.world.enabled;
      currentEntries = Array.isArray(world.memories) ? world.memories : [];
    } else if (scopeKey.startsWith('character:')) {
      isEnabled = config.character.enabled;
      const charId = scopeKey.slice('character:'.length);
      const char = charsById.get(charId);
      currentEntries = Array.isArray(char?.variable?.memories) ? char.variable.memories : [];
    }

    if (!isEnabled) continue;
    if (row.source_count < 1 || row.source_count > currentEntries.length) continue;

    // 前缀一致性校验：确认在后台生成期间或之后，前缀记忆未被非法篡改或撤回
    const prefix = currentEntries.slice(0, row.source_count);
    const prefixHash = digest(canonicalJson(prefix));
    if (prefixHash !== row.source_hash) continue;

    let summary;
    try {
      summary = typeof row.summary_json === 'string' ? JSON.parse(row.summary_json) : row.summary_json;
    } catch {
      continue;
    }
    if (!Array.isArray(summary) || summary.length === 0) continue;

    // 写入派生作用域，供 projectMemoryCompression 使用
    world.memoryCompression.scopes[scopeKey] = {
      source_count: row.source_count,
      source_hash: row.source_hash,
      summary,
      derived: true
    };
  }
}

export {
  planAutoCompression,
  normalizeAutoCompressConfig,
  validateAutoCompressConfig,
  cursorPosition
} from './story-memory-auto-compress.mjs';
