export const CHARACTER_STATE_FIELDS = Object.freeze({
  fixed: Object.freeze([
    'name', 'gender', 'role', 'description', 'background', 'firstMessage', 'age', 'mbti',
    'personalityKeywords', 'identityKeywords', 'hairColor', 'appearance', 'body'
  ]),
  temporary: Object.freeze([
    'location', 'present', 'behavior', 'expression', 'expressionKey', 'psychology', 'pose',
    'holdingItem', 'effects', 'scheduleExceptions'
  ]),
  variable: Object.freeze([
    'hairStyle', 'clothing', 'attitude', 'relationship', 'intimacy', 'memories', 'possibilities', 'socialIdentity',
    'residentLocation', 'effects', 'sceneActivity', 'development'
  ])
});

export const CHARACTER_CLOTHING_LAYERS = Object.freeze([
  'underwear', 'underpants', 'top', 'bottom', 'outerwear', 'socks', 'shoes', 'other'
]);

export const CHARACTER_CLOTHING_LAYER_LABELS = Object.freeze({
  underwear: '内衣',
  underpants: '内裤',
  top: '上装',
  bottom: '下装',
  outerwear: '外套',
  socks: '袜子',
  shoes: '鞋',
  other: '其他'
});

export const PLAYER_FIELD_CHARACTER_PATHS = Object.freeze({
  name: 'fixed.name',
  role: 'fixed.role',
  background: 'fixed.background',
  behavior: 'temporary.behavior',
  'pose.upper': 'temporary.pose.upper',
  'pose.lower': 'temporary.pose.lower',
  ...Object.fromEntries(CHARACTER_CLOTHING_LAYERS.map(layer => [`clothing.${layer}`, `variable.clothing.${layer}`]))
});

export function playerLockedFields(player, character) {
  const locks = character?.extra?.chuanshu?.field_locks;
  const fields = Object.entries(PLAYER_FIELD_CHARACTER_PATHS)
    .filter(([field, path]) => character ? locks?.[path]?.locked === true : player?.field_locks?.[field] === true)
    .map(([field]) => field);
  // The current situation belongs to this player, even while playing a roster character.
  if (player?.field_locks?.situation === true) fields.push('situation');
  return fields;
}

export const MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS = 400;

export const CHARACTER_STATE_ARRAY_PATHS = Object.freeze([
  'fixed.personalityKeywords',
  'fixed.identityKeywords',
  'temporary.effects',
  'temporary.scheduleExceptions',
  'variable.intimacy.partnerCounts',
  'variable.effects',
  'variable.memories',
  'variable.possibilities',
  'variable.development'
]);

export const CHARACTER_INFERENCE_ALLOWED_PATHS = Object.freeze([
  'fixed.age',
  'fixed.hairColor',
  'fixed.appearance',
  'fixed.body',
  'temporary.expression',
  'temporary.pose.upper',
  'temporary.pose.lower',
  'variable.hairStyle',
  'variable.clothing.*'
]);

const CLOTHING_LAYER_SET = new Set(CHARACTER_CLOTHING_LAYERS);
const ARRAY_PATH_SET = new Set(CHARACTER_STATE_ARRAY_PATHS);
const INFERENCE_PATH_SET = new Set(CHARACTER_INFERENCE_ALLOWED_PATHS.filter((path) => !path.endsWith('.*')));
const CONTROLLED_NESTED_PATHS = new Set([
  ...CHARACTER_CLOTHING_LAYERS.map((layer) => `variable.clothing.${layer}`),
  'temporary.pose.upper',
  'temporary.pose.lower',
  'variable.relationship.affection',
  'variable.relationship.trust',
  'variable.relationship.familiarity',
  'variable.intimacy.sexualStatus',
  'variable.intimacy.totalCount',
  'variable.intimacy.partnerCounts'
]);
const FIELD_PATH_SET = new Set(Object.entries(CHARACTER_STATE_FIELDS)
  .flatMap(([group, fields]) => fields.map((field) => `${group}.${field}`)));
const EMPTY_CLOTHING_LAYERS = Object.freeze(Object.fromEntries(CHARACTER_CLOTHING_LAYERS.map((layer) => [layer, ''])));

function codepointLength(value) {
  return Array.from(value).length;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return structuredClone(value);
}

function invalidClothing(code, path, message, raw) {
  return {
    layers: null,
    legacy_text: null,
    format: 'invalid',
    valid: false,
    read_only: true,
    errors: [{ code, path, message }],
    raw: clone(raw)
  };
}

/** Check whether a dot-separated path names a field or supported nested leaf. */
export function isControlledCharacterStatePath(path) {
  if (typeof path !== 'string' || !path.trim()) return false;
  const normalized = path.trim();
  return FIELD_PATH_SET.has(normalized) || CONTROLLED_NESTED_PATHS.has(normalized);
}

/** Check whether a path is one of the schema's explicitly supported arrays. */
export function isCharacterStateArrayPath(path) {
  return typeof path === 'string' && ARRAY_PATH_SET.has(path.trim());
}

/** Check whether a path may receive a source-grounded initial inference. */
export function isCharacterInferenceAllowedPath(path) {
  if (typeof path !== 'string' || !path.trim()) return false;
  const normalized = path.trim();
  if (INFERENCE_PATH_SET.has(normalized)) return true;
  const prefix = 'variable.clothing.';
  return normalized.startsWith(prefix) && CLOTHING_LAYER_SET.has(normalized.slice(prefix.length));
}

/**
 * Read a clothing value without converting legacy prose into guessed layers.
 * Valid object values are normalized to the eight named layers while unknown
 * extension keys are preserved. Invalid inputs carry diagnostics and raw data.
 */
export function inspectCharacterClothing(value) {
  if (value === undefined || value === null) {
    return { layers: { ...EMPTY_CLOTHING_LAYERS }, legacy_text: null, format: 'missing', valid: true, read_only: false, errors: [] };
  }
  if (typeof value === 'string') {
    return { layers: { ...EMPTY_CLOTHING_LAYERS }, legacy_text: value, format: 'legacy', valid: true, read_only: true, errors: [] };
  }
  if (Array.isArray(value)) {
    return invalidClothing('clothing_array_invalid', 'variable.clothing', '衣装必须是文字或对象，不能是数组。', value);
  }
  if (!isRecord(value)) {
    return invalidClothing('clothing_value_invalid', 'variable.clothing', '衣装必须是文字或对象。', value);
  }

  for (const layer of CHARACTER_CLOTHING_LAYERS) {
    if (!Object.hasOwn(value, layer)) continue;
    const layerValue = value[layer];
    if (layerValue !== null && typeof layerValue !== 'string') {
      return invalidClothing('clothing_layer_invalid', `variable.clothing.${layer}`, '衣装层必须是文本或 null。', value);
    }
    if (typeof layerValue === 'string' && codepointLength(layerValue) > MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS) {
      return invalidClothing('clothing_layer_too_long', `variable.clothing.${layer}`, '衣装层不能超过 400 个 Unicode 码点。', value);
    }
  }

  const source = clone(value);
  const layers = { ...EMPTY_CLOTHING_LAYERS, ...source };
  for (const layer of CHARACTER_CLOTHING_LAYERS) {
    if (layers[layer] === null) layers[layer] = '';
  }
  return { layers, legacy_text: null, format: 'layered', valid: true, read_only: false, errors: [] };
}

/** Validate a partial layer patch; omitted keys stay omitted and null clears to an empty string. */
export function validateCharacterClothingPatch(patch) {
  if (!isRecord(patch)) {
    return { valid: false, patch: null, errors: [{ code: 'clothing_patch_invalid', path: 'variable.clothing', message: '衣装层补丁必须是对象。' }] };
  }
  const normalized = {};
  const errors = [];
  for (const [layer, value] of Object.entries(patch)) {
    const path = `variable.clothing.${layer}`;
    if (!CLOTHING_LAYER_SET.has(layer)) {
      errors.push({ code: 'clothing_layer_unknown', path, message: '衣装补丁包含未知层。' });
    } else if (value === null) {
      normalized[layer] = '';
    } else if (typeof value !== 'string') {
      errors.push({ code: 'clothing_layer_invalid', path, message: '衣装层必须是文本或 null。' });
    } else if (codepointLength(value) > MAX_CHARACTER_CLOTHING_LAYER_CODEPOINTS) {
      errors.push({ code: 'clothing_layer_too_long', path, message: '衣装层不能超过 400 个 Unicode 码点。' });
    } else {
      normalized[layer] = value;
    }
  }
  return { valid: errors.length === 0, patch: errors.length === 0 ? normalized : null, errors };
}
