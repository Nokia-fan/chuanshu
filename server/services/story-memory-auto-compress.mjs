import { createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { HttpError } from '../http/errors.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => structuredClone(value);

import { cursorPosition, eligibleEntries } from '../../shared/domain/story-memory-visibility.mjs';
export { cursorPosition, eligibleEntries };

export function entryText(entry) {
  if (typeof entry === 'string') return entry;
  if (isRecord(entry)) {
    const value = entry.text ?? entry.content ?? entry.summary;
    return typeof value === 'string' ? value : '';
  }
  return '';
}

export function textCharacters(entries) {
  return (Array.isArray(entries) ? entries : []).reduce((total, entry) => total + Array.from(entryText(entry)).length, 0);
}

export function normalizeAutoCompressConfig(raw = {}) {
  const input = isRecord(raw) ? raw : {};
  const normalizeScope = (scope, defaultTrigger, defaultTarget) => {
    const s = isRecord(scope) ? scope : {};
    const enabled = s.enabled == null ? true : Boolean(s.enabled);
    let triggerChars = Number(s.trigger_chars);
    if (!Number.isSafeInteger(triggerChars) || triggerChars < 200) triggerChars = defaultTrigger;
    let targetChars = Number(s.target_chars);
    if (!Number.isSafeInteger(targetChars) || targetChars < 100) targetChars = defaultTarget;
    if (targetChars >= triggerChars) {
      targetChars = Math.floor(triggerChars * 0.5);
    }
    const prompt = typeof s.prompt === 'string' ? s.prompt.slice(0, 2000) : '';
    let keywords = [];
    if (Array.isArray(s.keywords)) {
      keywords = s.keywords.map((k) => String(k || '').trim()).filter(Boolean);
    } else if (typeof s.keywords === 'string') {
      keywords = s.keywords.split(/[,，\n]/).map((k) => k.trim()).filter(Boolean);
    }
    return {
      enabled,
      trigger_chars: triggerChars,
      target_chars: targetChars,
      prompt,
      keywords: keywords.slice(0, 50)
    };
  };

  return {
    world: normalizeScope(input.world, 600, 250),
    personal: normalizeScope(input.personal ?? input.character, 400, 150)
  };
}

export function autoCompressConfigFingerprint(config = {}, key = 'world') {
  const normalized = normalizeAutoCompressConfig(config);
  const scope = key === 'world' ? normalized.world : normalized.personal;
  return digest(canonicalJson({
    enabled: scope.enabled,
    trigger_chars: scope.trigger_chars,
    target_chars: scope.target_chars,
    prompt: scope.prompt,
    keywords: scope.keywords
  }));
}

export function validateAutoCompressConfig(config) {
  if (!isRecord(config)) return;
  for (const key of ['world', 'personal', 'character']) {
    const scope = config[key];
    if (!isRecord(scope)) continue;
    if (scope.trigger_chars != null) {
      const trigger = Number(scope.trigger_chars);
      if (!Number.isSafeInteger(trigger) || trigger < 200) {
        throw new HttpError(400, 'memory_config_invalid', `${key} 记忆自动压缩触发字符量必须是 >= 200 的整数。`);
      }
    }
    if (scope.target_chars != null) {
      const target = Number(scope.target_chars);
      if (!Number.isSafeInteger(target) || target < 100) {
        throw new HttpError(400, 'memory_config_invalid', `${key} 记忆自动压缩目标字符量必须是 >= 100 的整数。`);
      }
      const trigger = Number(scope.trigger_chars ?? (key === 'world' ? 600 : 400));
      if (target >= trigger) {
        throw new HttpError(400, 'memory_config_invalid', `${key} 记忆压缩目标字符数必须小于触发字符量。`);
      }
    }
  }
}

function takeEntriesUpToChars(entries, maxChars) {
  let sum = 0;
  const result = [];
  for (const entry of entries) {
    const len = Array.from(entryText(entry)).length;
    if (result.length >= 8 && sum + len > maxChars) break;
    result.push(entry);
    sum += len;
  }
  return result;
}

export function planAutoCompression({
  world = {},
  cursor = {},
  config = {},
  derivedScopes = {},
  maxBatchChars = 60000
} = {}) {
  const normConfig = normalizeAutoCompressConfig(config);
  if (!normConfig.world.enabled && !normConfig.personal.enabled) {
    return null;
  }
  const pos = cursorPosition(cursor);
  const plannedScopes = [];
  const sources = [];

  // 1. World memory planning
  if (normConfig.world.enabled) {
    const entries = eligibleEntries(world.memories, pos);
    const existing = derivedScopes['world'] || world.memoryCompression?.scopes?.world;
    const hasExisting = Boolean(
      existing &&
      Number.isSafeInteger(existing.source_count) &&
      existing.source_count > 0 &&
      existing.source_count <= entries.length
    );
    const existingPrefix = hasExisting ? entries.slice(0, existing.source_count) : [];
    const existingConfigMatches = !existing?.derived || existing.config_fingerprint === autoCompressConfigFingerprint(normConfig, 'world');
    const existingMatches = hasExisting && existingConfigMatches && digest(canonicalJson(existingPrefix)) === existing.source_hash;

    if (existingMatches) {
      const tail = entries.slice(existing.source_count);
      const tailChars = textCharacters(tail);
      if (tailChars + textCharacters(existing.summary) >= normConfig.world.trigger_chars && tail.length >= 1) {
        const batchTail = takeEntriesUpToChars(tail, maxBatchChars);
        const sourceCount = existing.source_count + batchTail.length;
        const sourceHash = digest(canonicalJson(entries.slice(0, sourceCount)));
        const summaryEntries = (existing.summary || []).map((text, idx) => ({
          id: `prev_summary_${idx}`,
          text: `【既有长期世界记忆】${text}`
        }));
        const inputEntries = [...summaryEntries, ...batchTail];
        const fingerprint = digest(canonicalJson(inputEntries));
        plannedScopes.push({
          key: 'world',
          source_count: sourceCount,
          source_hash: sourceHash,
          config_fingerprint: autoCompressConfigFingerprint(normConfig, 'world'),
          target_chars: normConfig.world.target_chars,
          prompt: normConfig.world.prompt,
          keywords: normConfig.world.keywords
        });
        sources.push({
          key: 'world',
          entries: inputEntries,
          fingerprint,
          target_chars: normConfig.world.target_chars,
          prompt: normConfig.world.prompt,
          keywords: normConfig.world.keywords
        });
      }
    } else {
      const totalChars = textCharacters(entries);
      if (totalChars >= normConfig.world.trigger_chars && entries.length >= 1) {
        const batchEntries = takeEntriesUpToChars(entries, maxBatchChars);
        const sourceCount = batchEntries.length;
        const sourceHash = digest(canonicalJson(entries.slice(0, sourceCount)));
        const fingerprint = digest(canonicalJson(batchEntries));
        plannedScopes.push({
          key: 'world',
          source_count: sourceCount,
          source_hash: sourceHash,
          config_fingerprint: autoCompressConfigFingerprint(normConfig, 'world'),
          target_chars: normConfig.world.target_chars,
          prompt: normConfig.world.prompt,
          keywords: normConfig.world.keywords
        });
        sources.push({
          key: 'world',
          entries: batchEntries,
          fingerprint,
          target_chars: normConfig.world.target_chars,
          prompt: normConfig.world.prompt,
          keywords: normConfig.world.keywords
        });
      }
    }
  }

  // 2. Personal memory planning (isolated per character)
  if (normConfig.personal.enabled) {
    for (const character of Array.isArray(world.characters) ? world.characters : []) {
      const charId = String(character?.id ?? '');
      if (!charId) continue;
      const key = `character:${charId}`;
      const entries = eligibleEntries(character?.variable?.memories, pos);
      const existing = derivedScopes[key] || world.memoryCompression?.scopes?.[key];
      const hasExisting = Boolean(
        existing &&
        Number.isSafeInteger(existing.source_count) &&
        existing.source_count > 0 &&
        existing.source_count <= entries.length
      );
      const existingPrefix = hasExisting ? entries.slice(0, existing.source_count) : [];
      const existingConfigMatches = !existing?.derived || existing.config_fingerprint === autoCompressConfigFingerprint(normConfig, 'personal');
      const existingMatches = hasExisting && existingConfigMatches && digest(canonicalJson(existingPrefix)) === existing.source_hash;

      if (existingMatches) {
        const tail = entries.slice(existing.source_count);
        const tailChars = textCharacters(tail);
        if (tailChars + textCharacters(existing.summary) >= normConfig.personal.trigger_chars && tail.length >= 1) {
          const batchTail = takeEntriesUpToChars(tail, maxBatchChars);
          const sourceCount = existing.source_count + batchTail.length;
          const sourceHash = digest(canonicalJson(entries.slice(0, sourceCount)));
          const summaryEntries = (existing.summary || []).map((text, idx) => ({
            id: `prev_summary_${idx}`,
            text: `【既有个人记忆】${text}`
          }));
          const inputEntries = [...summaryEntries, ...batchTail];
          const fingerprint = digest(canonicalJson(inputEntries));
          plannedScopes.push({
            key,
            character_id: charId,
            source_count: sourceCount,
            source_hash: sourceHash,
            config_fingerprint: autoCompressConfigFingerprint(normConfig, 'personal'),
            target_chars: normConfig.personal.target_chars,
            prompt: normConfig.personal.prompt,
            keywords: normConfig.personal.keywords
          });
          sources.push({
            key,
            entries: inputEntries,
            fingerprint,
            target_chars: normConfig.personal.target_chars,
            prompt: normConfig.personal.prompt,
            keywords: normConfig.personal.keywords
          });
        }
      } else {
        const totalChars = textCharacters(entries);
        if (totalChars >= normConfig.personal.trigger_chars && entries.length >= 1) {
          const batchEntries = takeEntriesUpToChars(entries, maxBatchChars);
          const sourceCount = batchEntries.length;
          const sourceHash = digest(canonicalJson(entries.slice(0, sourceCount)));
          const fingerprint = digest(canonicalJson(batchEntries));
          plannedScopes.push({
            key,
            character_id: charId,
            source_count: sourceCount,
            source_hash: sourceHash,
            config_fingerprint: autoCompressConfigFingerprint(normConfig, 'personal'),
            target_chars: normConfig.personal.target_chars,
            prompt: normConfig.personal.prompt,
            keywords: normConfig.personal.keywords
          });
          sources.push({
            key,
            entries: batchEntries,
            fingerprint,
            target_chars: normConfig.personal.target_chars,
            prompt: normConfig.personal.prompt,
            keywords: normConfig.personal.keywords
          });
        }
      }
    }
  }

  if (!plannedScopes.length) return null;

  return {
    plannedScopes,
    sources,
    custom_prompt: [normConfig.world.prompt, normConfig.personal.prompt].filter(Boolean).join('；'),
    keywords: [...new Set([...normConfig.world.keywords, ...normConfig.personal.keywords])]
  };
}

export {
  planAutoMemoryCompression,
  mergeDerivedMemoryCompressions,
  validateMemoryConfig,
  DEFAULT_MEMORY_AUTO_CONFIG
} from './story-memory-auto.mjs';
