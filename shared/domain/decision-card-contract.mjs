import { canonicalJson } from '../schema/canonical.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const codepoints = (value) => Array.from(value).length;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inspectValue(value, depth, budget) {
  budget.nodes += 1;
  if (budget.nodes > 2000) throw new TypeError('decision state has too many values');
  if (depth > 12) throw new TypeError('decision state nesting exceeds 12 levels');
  if (Array.isArray(value)) {
    for (const entry of value) inspectValue(entry, depth + 1, budget);
    return;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new TypeError(`decision state contains forbidden key: ${key}`);
      inspectValue(item, depth + 1, budget);
    }
    return;
  }
  if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new TypeError('decision state contains an unsupported JSON value');
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('decision state contains a non-finite number');
}

function inspectState(value) {
  if (!isRecord(value)) throw new TypeError('decision state must be a JSON object');
  inspectValue(value, 0, { nodes: 0 });
}

export function validateDecisionTemplate(input) {
  if (!isRecord(input)) throw new TypeError('decision template must be a JSON object');
  const allowed = new Set(['name', 'instructions', 'state', 'extra']);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw new TypeError('decision template contains unsupported fields');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : '';
  if (!name || codepoints(name) > 100) throw new TypeError('decision template name must contain 1 to 100 Unicode code points');
  if (!instructions || codepoints(instructions) > 12000) throw new TypeError('decision instructions must contain 1 to 12000 Unicode code points');
  inspectState(input.state);
  if (input.extra !== undefined) {
    if (!isRecord(input.extra)) throw new TypeError('decision card extra must be a JSON object');
    inspectValue(input.extra, 0, { nodes: 0 });
  }
  const data = {
    name, instructions, state: structuredClone(input.state),
    ...(input.extra !== undefined ? { extra: structuredClone(input.extra) } : {}),
  };
  if (new TextEncoder().encode(canonicalJson(data)).byteLength > 512 * 1024) throw new TypeError('decision template exceeds 512 KiB');
  return data;
}

export function normalizeDecisionCard(input, { idFactory = () => globalThis.crypto.randomUUID() } = {}) {
  if (!isRecord(input)) throw new TypeError('decision card must be a JSON object');
  const template = validateDecisionTemplate({
    name: input.name, instructions: input.instructions, state: input.state,
    ...(input.extra !== undefined ? { extra: input.extra } : {}),
  });
  const id = String(input.id || idFactory()).trim();
  if (!id || codepoints(id) > 100) throw new TypeError('decision card id must contain 1 to 100 Unicode code points');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new TypeError('decision card enabled must be boolean');
  return { ...template, id, enabled: input.enabled ?? true };
}

export function decisionCardPatch(current, patch) {
  if (!isRecord(current) || !isRecord(patch)) throw new TypeError('decision card patch must be a JSON object');
  const allowed = new Set(['name', 'instructions', 'state', 'enabled']);
  if (Object.keys(patch).some((key) => !allowed.has(key))) throw new TypeError('decision card patch contains unsupported fields');
  const next = { ...structuredClone(current), ...structuredClone(patch), id: current.id };
  return normalizeDecisionCard(next);
}
