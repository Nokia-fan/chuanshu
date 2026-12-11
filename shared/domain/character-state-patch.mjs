import {
  CHARACTER_CLOTHING_LAYERS,
  CHARACTER_STATE_FIELDS,
  isControlledCharacterStatePath,
  validateCharacterClothingPatch
} from './character-state-schema.mjs';
import { CHARACTER_TEXT_STATE_VERSION } from '../schema/versions.mjs';

const clone = (value) => structuredClone(value);
const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function setPath(root, path, value) {
  const parts = path.split('.');
  let target = root;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(target[part])) target[part] = {};
    target = target[part];
  }
  target[parts.at(-1)] = clone(value);
}

function getPath(root, path) {
  return path.split('.').reduce((value, key) => value && typeof value === 'object' ? value[key] : undefined, root);
}

function newId() {
  return globalThis.crypto?.randomUUID?.() || `obs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function stateNamespace(character) {
  const extra = isRecord(character.extra) ? character.extra : {};
  const chuanshu = isRecord(extra.chuanshu) ? extra.chuanshu : {};
  const state = isRecord(chuanshu.character_state) ? chuanshu.character_state : {};
  const observations = Array.isArray(state.observations) ? state.observations : [];
  return { extra, chuanshu, state, observations };
}

export function appendCharacterObservation(character, input, { idFactory = newId } = {}) {
  if (!character || typeof character !== 'object' || !isRecord(input) || !isControlledCharacterStatePath(input.field)) return null;
  const { extra, chuanshu, state, observations } = stateNamespace(character);
  const observation = {
    id: String(input.id || idFactory()),
    field: input.field,
    ...(input.item_id ? { item_id: String(input.item_id) } : {}),
    value: clone(input.value),
    certainty: ['explicit', 'inferred', 'user', 'legacy_unverified'].includes(input.certainty) ? input.certainty : 'explicit',
    origin: ['generation', 'preparation', 'turn', 'user', 'migration'].includes(input.origin) ? input.origin : 'user',
    ...(input.rationale ? { rationale: String(input.rationale).slice(0, 2000) } : {}),
    ...(Array.isArray(input.evidence_refs) ? { evidence_refs: [...new Set(input.evidence_refs.map(String))] } : {}),
    known_from: clone(input.known_from || {}),
    effective_at: clone(input.effective_at || input.known_from || {}),
    branch_id: input.branch_id ?? null,
    observed_revision_id: input.observed_revision_id ?? null,
    ...(input.artifact_revision_id ? { artifact_revision_id: String(input.artifact_revision_id) } : {}),
    ...(input.supersedes ? { supersedes: String(input.supersedes) } : {})
  };
  observations.push(observation);
  character.extra = {
    ...extra,
    chuanshu: {
      ...chuanshu,
      text_state_version: CHARACTER_TEXT_STATE_VERSION,
      character_state: { ...state, version: 1, observations }
    }
  };
  return observation;
}

function validateStatePatch(patch) {
  const errors = [];
  if (!isRecord(patch)) return { valid: false, errors: [{ path: '', code: 'patch_invalid' }] };
  for (const group of Object.keys(patch)) {
    if (!Object.hasOwn(CHARACTER_STATE_FIELDS, group) || !isRecord(patch[group])) {
      errors.push({ path: group, code: 'group_invalid' });
      continue;
    }
    for (const [key, value] of Object.entries(patch[group])) {
      const path = `${group}.${key}`;
      if (!isControlledCharacterStatePath(path)) { errors.push({ path, code: 'field_invalid' }); continue; }
      if (group === 'variable' && key === 'clothing') {
        if (typeof value === 'string') continue; // Preserve legacy prose; changing it is handled by an explicit confirmation path.
        const validated = validateCharacterClothingPatch(value);
        if (!validated.valid) errors.push(...validated.errors);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function observationEntries(group, values, cursor, origin, certainty, rationale, fieldProvenance = {}) {
  const entries = [];
  const addEntry = (entry) => {
    const detail = fieldProvenance[entry.field] || {};
    entries.push({ ...entry,
      certainty: detail.certainty || entry.certainty,
      origin: detail.origin || entry.origin,
      ...(detail.rationale ? { rationale: detail.rationale } : {}),
      ...(Array.isArray(detail.evidence_refs) ? { evidence_refs: detail.evidence_refs } : {})
    });
  };
  for (const [key, value] of Object.entries(values || {})) {
    if (group === 'variable' && key === 'clothing' && isRecord(value)) {
      for (const layer of CHARACTER_CLOTHING_LAYERS) {
        if (Object.hasOwn(value, layer)) addEntry({ field: `variable.clothing.${layer}`, value: value[layer], origin, certainty, rationale, known_from: cursor });
      }
      continue;
    }
    if (group === 'temporary' && key === 'pose' && isRecord(value)) {
      for (const leaf of ['upper', 'lower']) {
        if (Object.hasOwn(value, leaf)) addEntry({ field: `temporary.pose.${leaf}`, value: value[leaf], origin, certainty, rationale, known_from: cursor });
      }
      continue;
    }
    const path = `${group}.${key}`;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isRecord(item) && item.id) addEntry({ field: path, item_id: item.id, value: item, origin, certainty, rationale, known_from: item.known_from || cursor });
      }
    } else addEntry({ field: path, value, origin, certainty, rationale, known_from: cursor });
  }
  return entries;
}

/** Apply a validated partial character patch and append provenance per changed leaf/item. */
export function applyCharacterStatePatch(character, patch, {
  knownFrom = {}, branchId = null, observedRevisionId = null, origin = 'user', certainty = 'user', rationale = '',
  fieldProvenance = {}, idFactory = newId
} = {}) {
  const validation = validateStatePatch(patch);
  if (!validation.valid) return { valid: false, errors: validation.errors, changed_paths: [] };
  const normalizedPatch = clone(patch);
  const changedPaths = [];
  for (const [group, values] of Object.entries(normalizedPatch)) {
    if (!Object.hasOwn(CHARACTER_STATE_FIELDS, group)) continue;
    character[group] = isRecord(character[group]) ? character[group] : {};
    for (const [key, value] of Object.entries(values)) {
      const path = `${group}.${key}`;
      if (path === 'temporary.pose' && isRecord(value)) {
        character.temporary.pose = { ...(isRecord(character.temporary.pose) ? character.temporary.pose : {}), ...clone(value) };
        changedPaths.push(...Object.keys(value).map(leaf=>'temporary.pose.'+leaf));
      } else if (group === 'variable' && key === 'clothing' && isRecord(value)) {
        const previous = isRecord(character.variable.clothing) ? character.variable.clothing : {};
        const validated = validateCharacterClothingPatch(value);
        character.variable.clothing = { ...previous, ...validated.patch };
        changedPaths.push(...Object.keys(validated.patch).map((layer) => `variable.clothing.${layer}`));
      } else if (Array.isArray(value) && ['variable.memories', 'variable.effects', 'variable.development', 'temporary.effects', 'temporary.scheduleExceptions'].includes(path)) {
        const items = value.map((item) => {
          if (path === 'variable.memories' && typeof item === 'string') return { id: idFactory(), text: item, known_from: clone(knownFrom) };
          if (!isRecord(item)) return clone(item);
          return { ...item, id: String(item.id || idFactory()), known_from: clone(item.known_from || knownFrom) };
        });
        values[key] = items;
        character[group][key] = clone(items);
        changedPaths.push(path);
      } else {
        setPath(character, path, value);
        changedPaths.push(path);
      }
    }
  }
  const entryValues = Object.fromEntries(Object.entries(normalizedPatch).filter(([group]) => Object.hasOwn(CHARACTER_STATE_FIELDS, group)));
  for (const [group, values] of Object.entries(entryValues)) {
    for (const entry of observationEntries(group, values, knownFrom, origin, certainty, rationale, fieldProvenance)) {
      appendCharacterObservation(character, { ...entry, branch_id: branchId, observed_revision_id: observedRevisionId }, { idFactory });
    }
  }
  return { valid: true, errors: [], changed_paths: [...new Set(changedPaths)] };
}

export function characterStatePatchFieldValue(character, path) {
  return clone(getPath(character, path));
}
