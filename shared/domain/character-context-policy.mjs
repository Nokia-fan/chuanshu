import { sameScene } from './world-runtime.mjs';

const MAX_PATTERN_COUNT = 8;
const MAX_PATTERN_CODE_POINTS = 120;
const MAX_INPUT_CODE_POINTS = 12000;

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function hasBackreference(pattern) {
  return /\\(?:[1-9]|k<[^>]+>)/u.test(pattern);
}

function quantifierAt(pattern, index) {
  const char = pattern[index];
  if (char === '*' || char === '+' || char === '?') return index + 1;
  if (char !== '{') return -1;
  const match = /^\{\d+(?:,\d*)?\}/u.exec(pattern.slice(index));
  return match ? index + match[0].length : -1;
}

function hasRiskyNestedQuantifier(pattern) {
  const groups = [];
  let inCharacterClass = false;

  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (inCharacterClass) {
      if (char === ']') inCharacterClass = false;
      continue;
    }
    if (char === '[') {
      inCharacterClass = true;
      continue;
    }
    if (char === '(') {
      groups.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (char === '|') {
      if (groups.length) groups.at(-1).hasAlternation = true;
      continue;
    }
    if (char === ')') {
      if (!groups.length) continue;
      const group = groups.pop();
      const end = quantifierAt(pattern, index + 1);
      if (end !== -1) {
        if (group.hasQuantifier || group.hasAlternation) return true;
        if (groups.length) groups.at(-1).hasQuantifier = true;
        if (end < pattern.length && pattern[end] === '?') index = end;
      }
      if (groups.length && group.hasAlternation) groups.at(-1).hasAlternation = true;
      continue;
    }
    const end = quantifierAt(pattern, index);
    if (end === -1 || (char === '?' && pattern[index - 1] === '(')) continue;
    if (groups.length) groups.at(-1).hasQuantifier = true;
    if (end < pattern.length && pattern[end] === '?') index = end;
  }
  return false;
}

function compilePatterns(character) {
  const patterns = [];
  const name = character?.fixed?.name || character?.name;
  if (typeof name === 'string' && name.trim().length >= 1) {
    const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      patterns.push(new RegExp(escaped, 'u'));
    } catch {}
  }
  const aliases = character?.fixed?.aliases || character?.aliases;
  if (Array.isArray(aliases)) {
    for (const alias of aliases) {
      if (typeof alias === 'string' && alias.trim().length >= 1) {
        const escaped = alias.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        try {
          patterns.push(new RegExp(escaped, 'u'));
        } catch {}
      }
    }
  }
  const configured = character?.extra?.chuanshu?.context_patterns;
  if (Array.isArray(configured)) {
    for (const pattern of configured.slice(0, MAX_PATTERN_COUNT)) {
      if (typeof pattern !== 'string' || !pattern || pattern.length > MAX_PATTERN_CODE_POINTS * 2 || Array.from(pattern).length > MAX_PATTERN_CODE_POINTS) continue;
      if (hasBackreference(pattern) || hasRiskyNestedQuantifier(pattern)) continue;
      try {
        patterns.push(new RegExp(pattern, 'u'));
      } catch {}
    }
  }
  return patterns;
}

function buildMatchText({ action, sourceText, recentText }) {
  const parts = [action, sourceText, recentText];
  const characters = [];
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    if (characters.length < MAX_INPUT_CODE_POINTS && characters.length > 0) characters.push('\n');
    for (const character of part) {
      if (characters.length >= MAX_INPUT_CODE_POINTS) break;
      characters.push(character);
    }
    if (characters.length >= MAX_INPUT_CODE_POINTS) break;
  }
  return characters.join('');
}

function characterIsInWorldScene(character, world) {
  if (!record(world.location)) return false;
  const locations = [character.location, character.temporary?.location];
  return locations.some((location) => record(location)
    && sameScene(location, world.location, world.useSceneIds !== false, Array.isArray(world.locationRegistry) ? world.locationRegistry : []));
}

/** Selects IDs for full, silhouette, and omitted character context without changing world state. */
export function selectCharacterContext(world, { action = '', sourceText = '', recentText = '' } = {}) {
  const source = record(world) ? world : {};
  const characters = Array.isArray(source.characters) ? source.characters : [];
  const playerId = typeof source.player?.character_id === 'string' ? source.player.character_id : '';
  const matchText = buildMatchText({ action, sourceText, recentText });
  const result = { fullIds: [], silhouetteIds: [], omittedIds: [], matchedIds: [] };
  const seen = new Set();

  for (const character of characters) {
    if (!record(character) || typeof character.id !== 'string' || !character.id || seen.has(character.id)) continue;
    seen.add(character.id);
    const patterns = compilePatterns(character);
    const matched = patterns.some((pattern) => pattern.test(matchText));
    if (matched) result.matchedIds.push(character.id);

    const isPlayer = character.id === playerId;
    const enabled = character.present !== false;
    if (isPlayer || (enabled && (characterIsInWorldScene(character, source) || matched))) {
      result.fullIds.push(character.id);
    } else if (enabled && character.extra?.chuanshu?.followed === true) {
      result.silhouetteIds.push(character.id);
    } else {
      result.omittedIds.push(character.id);
    }
  }

  return result;
}
