import { canonicalJson } from '../schema/canonical.mjs';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) => isRecord(value) && Object.hasOwn(value, key);
const clone = (value) => value === undefined ? undefined : structuredClone(value);
const setOwn = (target, key, value) => Object.defineProperty(target, key, {
  value,
  enumerable: true,
  configurable: true,
  writable: true
});

function mergeRecords(existing, incoming) {
  if (!isRecord(existing)) return clone(incoming === undefined ? existing : incoming);
  if (!isRecord(incoming)) return clone(incoming === undefined ? existing : incoming);

  const merged = clone(existing);
  for (const [key, value] of Object.entries(incoming)) {
    setOwn(merged, key, isRecord(merged[key]) && isRecord(value)
      ? mergeRecords(merged[key], value)
      : clone(value));
  }
  return merged;
}

function memoryId(item) {
  const id = isRecord(item) ? item.id : undefined;
  return id === undefined || id === null || String(id).trim() === '' ? null : String(id);
}

function memoryContent(item) {
  if (typeof item === 'string') return item;
  if (!isRecord(item)) return null;
  if (typeof item.text === 'string') return item.text;
  if (typeof item.content === 'string') return item.content;
  return null;
}

function mergeByIdOrContent(existing, incoming) {
  const merged = [];
  const ids = new Set();
  const contents = new Set();

  for (const item of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const id = memoryId(item);
    const content = memoryContent(item);
    if ((id && ids.has(id)) || (content !== null && contents.has(content))) continue;
    merged.push(clone(item));
    if (id) ids.add(id);
    if (content !== null) contents.add(content);
  }

  return merged;
}

function valueAt(root, path) {
  return path.split('.').reduce((value, key) => hasOwn(value, key) ? value[key] : undefined, root);
}

function setAt(root, path, value) {
  const keys = path.split('.');
  let target = root;
  for (const key of keys.slice(0, -1)) {
    if (!isRecord(target[key]) || !hasOwn(target, key)) setOwn(target, key, {});
    target = target[key];
  }
  setOwn(target, keys.at(-1), clone(value));
}

function safeFieldPath(path) {
  return typeof path === 'string'
    && /^(?:fixed|temporary|variable)\.[^\.\s]+(?:\.[^\.\s]+)*$/u.test(path)
    && !path.split('.').some((segment) => ['__proto__', 'prototype', 'constructor'].includes(segment));
}

export function effectiveCharacterFieldLocks(previous, branchId = null) {
  const explicit = isRecord(previous?.extra?.chuanshu?.field_locks) ? previous.extra.chuanshu.field_locks : {};
  const locks = Object.fromEntries(Object.entries(explicit).filter(([path, value]) => safeFieldPath(path) && value?.locked === true));
  if (!branchId) return locks;

  const observations = [
    ...(Array.isArray(previous?.extra?.chuanshu?.character_state?.observations) ? previous.extra.chuanshu.character_state.observations : []),
    ...(Array.isArray(previous?.character_state?.observations) ? previous.character_state.observations : [])
  ];
  const latestUser = new Map();
  for (const observation of observations) {
    if (!isRecord(observation) || observation.origin !== 'user' || observation.branch_id !== branchId || !safeFieldPath(observation.field)) continue;
    latestUser.set(observation.field, observation);
  }
  for (const [path, observation] of latestUser) {
    if (locks[path] || explicit[path]?.locked === false || !Object.hasOwn(observation, 'value')) continue;
    const current = valueAt(previous, path);
    if (current === undefined) continue;
    try {
      if (canonicalJson(current) !== canonicalJson(observation.value)) continue;
    } catch { continue; }
    locks[path] = { locked: true, origin: 'user', migrated_from_observation: observation.id || null };
  }
  return locks;
}

export function applyCharacterFieldLocks(previous, target, locks = effectiveCharacterFieldLocks(previous)) {
  for (const path of Object.keys(locks)) {
    if (!safeFieldPath(path)) continue;
    const current = valueAt(previous, path);
    if (current !== undefined) setAt(target, path, current);
  }
  return target;
}

function existingRuntimeObservations(existing) {
  const nested = existing?.extra?.chuanshu?.character_state?.observations;
  const legacy = existing?.character_state?.observations;
  return [...(Array.isArray(nested) ? nested : []), ...(Array.isArray(legacy) ? legacy : [])]
    .filter((item) => isRecord(item)
      && typeof item.field === 'string'
      && /^(?:temporary|variable)\.[^.\s]+(?:\.[^.\s]+)*$/u.test(item.field)
      && !item.field.split('.').some((segment) => ['__proto__', 'prototype', 'constructor'].includes(segment))
      && item.origin !== 'generation');
}

function mergeObservations(artifactObservations, runtimeObservations) {
  const merged = [];
  const indexesById = new Map();
  for (const item of [
    ...(Array.isArray(artifactObservations) ? artifactObservations : []),
    ...runtimeObservations
  ]) {
    const id = isRecord(item) && item.id !== undefined && item.id !== null && String(item.id).trim()
      ? String(item.id)
      : null;
    if (id && indexesById.has(id)) merged[indexesById.get(id)] = null;
    if (id) indexesById.set(id, merged.length);
    merged.push(clone(item));
  }
  return merged.filter((item) => item !== null);
}

function mergeExtra(existingExtra, artifactExtra, runtimeObservations) {
  const extra = mergeRecords(existingExtra, artifactExtra);
  if (!isRecord(extra)) return extra;

  const existingChuanshu = isRecord(existingExtra?.chuanshu) ? existingExtra.chuanshu : {};
  const artifactChuanshu = isRecord(artifactExtra?.chuanshu) ? artifactExtra.chuanshu : {};
  const chuanshu = mergeRecords(existingChuanshu, artifactChuanshu);
  const sourceEvidence = isRecord(existingChuanshu.source_evidence) || isRecord(artifactChuanshu.source_evidence)
    ? { ...(isRecord(existingChuanshu.source_evidence) ? clone(existingChuanshu.source_evidence) : {}),
      ...(isRecord(artifactChuanshu.source_evidence) ? clone(artifactChuanshu.source_evidence) : {}) }
    : mergeRecords(existingChuanshu.source_evidence, artifactChuanshu.source_evidence);
  if (sourceEvidence !== undefined) chuanshu.source_evidence = sourceEvidence;

  const existingState = isRecord(existingChuanshu.character_state) ? existingChuanshu.character_state : {};
  const artifactState = isRecord(artifactChuanshu.character_state) ? artifactChuanshu.character_state : {};
  if (Object.keys(existingState).length || Object.keys(artifactState).length || runtimeObservations.length) {
    const characterState = mergeRecords(existingState, artifactState);
    characterState.observations = mergeObservations(artifactState.observations, runtimeObservations);
    chuanshu.character_state = characterState;
  }
  if (Object.keys(existingChuanshu).length || Object.keys(artifactChuanshu).length) extra.chuanshu = chuanshu;

  const existingLegacy = isRecord(existingExtra?.legacy) ? existingExtra.legacy : {};
  const artifactLegacy = isRecord(artifactExtra?.legacy) ? artifactExtra.legacy : {};
  if (Object.keys(existingLegacy).length || Object.keys(artifactLegacy).length) {
    const legacy = mergeRecords(existingLegacy, artifactLegacy);
    if (hasOwn(artifactLegacy, 'generation_claims')) {
      legacy.generation_claims = clone(artifactLegacy.generation_claims);
    } else {
      delete legacy.generation_claims;
    }
    extra.legacy = legacy;
  }

  return extra;
}

/** Replace character-card data while retaining stable identity and story runtime state. */
export function refreshStoryCharacter(existing, artifactCharacter, { branchId = null } = {}) {
  const previous = isRecord(existing) ? existing : {};
  const artifact = isRecord(artifactCharacter) ? artifactCharacter : {};
  const refreshed = clone(artifact);

  for (const field of ['id', 'location', 'present', 'sceneParticipation', 'enabled', 'temporaryNpc']) {
    if (hasOwn(previous, field)) refreshed[field] = clone(previous[field]);
  }
  delete refreshed.character_state;
  const preservedPaths=new Set();
  const informative=(value)=>value!==undefined&&value!==null&&(typeof value!=='string'||Boolean(value.trim()))&&(!Array.isArray(value)||value.length>0);
  const preserveMissing=(oldValue,newValue,prefix)=>{const result=isRecord(newValue)?clone(newValue):{};for(const [key,value]of Object.entries(isRecord(oldValue)?oldValue:{})){if(['__proto__','prototype','constructor'].includes(key))continue;const path=`${prefix}.${key}`;if(!informative(result[key])&&informative(value)){setOwn(result,key,clone(value));preservedPaths.add(path);}else if(isRecord(value)&&isRecord(result[key]))setOwn(result,key,preserveMissing(value,result[key],path));}return result;};
  for(const group of ['fixed','temporary','variable'])refreshed[group]=preserveMissing(previous[group],refreshed[group],group);

  const previousVariable = isRecord(previous.variable) ? previous.variable : {};
  const artifactVariable = isRecord(artifact.variable) ? artifact.variable : {};
  const variable = isRecord(refreshed.variable) ? refreshed.variable : {};
  if (Array.isArray(previousVariable.memories) || Array.isArray(artifactVariable.memories)) {
    variable.memories = mergeByIdOrContent(previousVariable.memories, artifactVariable.memories);
  } else if (hasOwn(previousVariable, 'memories') && !hasOwn(artifactVariable, 'memories')) {
    variable.memories = clone(previousVariable.memories);
  }
  if (Array.isArray(previousVariable.possibilities) || Array.isArray(artifactVariable.possibilities)) {
    const kept = clone(previousVariable.possibilities || []);
    for (const entry of artifactVariable.possibilities || []) {
      if (!kept.some(p=>p.id===entry.id || p.condition===entry.condition)) kept.push(clone(entry));
    }
    variable.possibilities = kept;
  }
  if (hasOwn(previousVariable, 'relationship')) variable.relationship = clone(previousVariable.relationship);
  if (hasOwn(previousVariable, 'intimacy')) variable.intimacy = clone(previousVariable.intimacy);
  if (Array.isArray(previousVariable.development) || Array.isArray(artifactVariable.development)) {
    variable.development = mergeByIdOrContent(previousVariable.development, artifactVariable.development);
  } else if (hasOwn(previousVariable, 'development')) {
    variable.development = clone(previousVariable.development);
  }
  if (Object.keys(variable).length || hasOwn(artifact, 'variable') || hasOwn(previous, 'variable')) refreshed.variable = variable;

  const runtimeObservations = existingRuntimeObservations(previous);
  for (const observation of runtimeObservations) {
    if (observation.field === 'variable.memories' || observation.field === 'variable.development') continue;
    const value = valueAt(previous, observation.field);
    if (value !== undefined) setAt(refreshed, observation.field, value);
  }

  const fieldLocks = effectiveCharacterFieldLocks(previous, branchId);
  applyCharacterFieldLocks(previous, refreshed, fieldLocks);

  const preservedObservations=[...(previous.extra?.chuanshu?.character_state?.observations||[]),...(previous.character_state?.observations||[])].filter((item)=>[...preservedPaths].some((path)=>item?.field===path||String(item?.field||'').startsWith(`${path}.`)));
  const extra = mergeExtra(previous.extra, artifact.extra, [...runtimeObservations,...preservedObservations]);
  if (extra !== undefined) {
    if (Object.keys(fieldLocks).length) {
      extra.chuanshu = isRecord(extra.chuanshu) ? extra.chuanshu : {};
      extra.chuanshu.field_locks = { ...(isRecord(extra.chuanshu.field_locks) ? extra.chuanshu.field_locks : {}), ...fieldLocks };
    }
    refreshed.extra = extra;
  }
  return refreshed;
}
