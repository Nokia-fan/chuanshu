import { memoryKnownFrom } from './story-memory-visibility.mjs';
import {
  CHARACTER_STATE_FIELDS,
  isCharacterStateArrayPath,
  inspectCharacterClothing
} from './character-state-schema.mjs';

const clone = (value) => structuredClone(value);
const hasValue = (value) => value !== undefined && value !== null
  && (typeof value !== 'string' || Boolean(value.trim()));

function valueAt(root, path) {
  return String(path).split('.').reduce((value, key) => value && typeof value === 'object' ? value[key] : undefined, root);
}

function compareCoordinate(left = {}, right = {}) {
  const leftChapter = Number(left.chapter_index);
  const rightChapter = Number(right.chapter_index);
  if (!Number.isSafeInteger(leftChapter) || !Number.isSafeInteger(rightChapter)) return null;
  if (leftChapter !== rightChapter) return leftChapter - rightChapter;
  const leftOffset = Number(left.offset ?? left.source_offset ?? left.end);
  const rightOffset = Number(right.offset ?? right.source_offset ?? right.active_end);
  if (!Number.isFinite(leftOffset) || !Number.isFinite(rightOffset)) return null;
  return leftOffset - rightOffset;
}

function coordinateVisible(coordinate, cursor, expectedRevision) {
  if (!coordinate || typeof coordinate !== 'object') return null;
  const revision = coordinate.document_revision ?? coordinate.source_revision;
  if (expectedRevision && revision && revision !== expectedRevision) {
    if (!Object.hasOwn(cursor.other_books || {},revision)) return false;
    cursor=cursor.other_books[revision];
  }
  const result = compareCoordinate(coordinate, {
    chapter_index: cursor.chapter_index,
    active_end: cursor.active_end ?? cursor.source_offset ?? cursor.next_offset ?? 0
  });
  return result === null ? null : result <= 0;
}

function observationVisibility(observation, cursor, { sourceRevision, branchId } = {}) {
  if (!observation || typeof observation !== 'object') return null;
  if (observation.branch_id && branchId && observation.branch_id !== branchId) return false;
  if (observation.branch_id && !branchId) return null;
  const point = observation.field === 'variable.memories' || (!observation.field && observation.turn_id)
    ? memoryKnownFrom(observation, cursor) : observation.known_from;
  return coordinateVisible(point, cursor, sourceRevision);
}

function evidenceVisible(claim, cursor, sourceRevision) {
  const citations = Array.isArray(claim?.citations) ? claim.citations : [];
  if (!citations.length) return null;
  const applicable = citations.filter((citation) => !sourceRevision || !citation.document_revision || citation.document_revision === sourceRevision);
  if (sourceRevision && !applicable.length) return false;
  return applicable.every((citation) => {
    const result = compareCoordinate({ chapter_index: citation.chapter_index, end: citation.end }, {
      chapter_index: cursor.chapter_index,
      active_end: cursor.active_end ?? cursor.source_offset ?? cursor.next_offset ?? 0
    });
    return result === null ? null : result <= 0;
  });
}

function observationEnvelope(character) {
  const root = character?.extra?.chuanshu?.character_state;
  // Generation records written by the early v1 implementation used this
  // top-level slot. Some characters now have newer state in the namespaced
  // location as well, so merge both observation lists during the transition.
  const legacy = character?.character_state;
  const nestedRecord = root && typeof root === 'object' && !Array.isArray(root) ? root : null;
  const legacyRecord = legacy && typeof legacy === 'object' && !Array.isArray(legacy) ? legacy : null;
  if (!nestedRecord) return legacyRecord;
  if (!legacyRecord || !Array.isArray(legacyRecord.observations)) return nestedRecord;
  const nestedObservations = Array.isArray(nestedRecord.observations) ? nestedRecord.observations : [];
  const seen = new Set(nestedObservations.map((item) => String(item?.id || '')).filter(Boolean));
  const legacyObservations = legacyRecord.observations.filter((item) => {
    const id = String(item?.id || '');
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { ...nestedRecord, observations: [...nestedObservations, ...legacyObservations] };
}

function observationFor(observations, path, cursor, context, itemId = null) {
  if (isCharacterStateArrayPath(path) && !itemId) return null;
  const allMatches = observations.filter((item) => item?.field === path && (item_id(item) === itemId));
  const matches = allMatches.filter((item) => !item.application_status || ['applied', 'observed'].includes(item.application_status));
  if (!matches.length && allMatches.length) return { observation: null, status: 'legacy_unverified' };
  if (!matches.length) return null;
  const visible = matches.map((item) => ({ item, visible: observationVisibility(item, cursor, context) }));
  const eligible = visible.filter((entry) => entry.visible === true);
  // Coordinates in different books have no ordering. Applied observations
  // are appended in story order, including later edits on returning to a book.
  if (!cursor.other_books) eligible.sort((left, right) => (compareCoordinate(left.item.known_from, right.item.known_from) ?? 0));
  if (eligible.length) return { observation: eligible.at(-1).item, status: 'observed', future: visible.some((entry) => entry.visible === false) };
  if (visible.some((entry) => entry.visible === false)) return { observation: null, status: 'future' };
  return { observation: null, status: 'legacy_unverified' };
}

function item_id(item) {
  return item?.item_id ?? null;
}

function legacyFieldStatus(character, path, cursor, sourceRevision) {
  const legacy = character?.extra?.legacy || {};
  const updates = legacy.runtime_field_updates || {};
  if (isCharacterStateArrayPath(path)) return null;
  const update = updates[path];
  if (update) {
    const visible = coordinateVisible({ chapter_index: update.chapter_index, offset: update.source_offset }, cursor, sourceRevision);
    if (visible === true) return 'observed';
    if (visible === false) return 'future';
    return 'legacy_unverified';
  }
  const claims = (Array.isArray(legacy.generation_claims) ? legacy.generation_claims : [])
    .filter((claim) => claim?.field === path);
  if (claims.length) {
    const ranked = claims.map((claim) => ({ claim, visible: evidenceVisible(claim, cursor, sourceRevision) }));
    const verified = ranked.filter((entry) => entry.visible === true);
    if (verified.length) return 'observed';
    if (ranked.some((entry) => entry.visible === false)) return 'future';
    return 'legacy_unverified';
  }
  const lastSource = legacy.profile_last_source;
  if (lastSource && Number.isSafeInteger(Number(lastSource.chapter_index))) {
    const visible = coordinateVisible({
      chapter_index: lastSource.chapter_index,
      offset: lastSource.source_offset ?? lastSource.end ?? Number.MAX_SAFE_INTEGER,
      document_revision: lastSource.document_revision
    }, cursor, sourceRevision);
    if (visible === true) return 'observed';
    if (visible === false) return 'future';
    return 'legacy_unverified';
  }
  return 'unverified';
}

function resolveScalar(character, path, cursor, context, observations) {
  const direct = observationFor(observations, path, cursor, context);
  if (direct) {
    if (direct.observation) return { value: clone(direct.observation.value), provenance: direct.observation, status: 'observed', future: direct.future };
    return { status: direct.status };
  }
  const legacyStatus = legacyFieldStatus(character, path, cursor, context.sourceRevision);
  if (legacyStatus === 'future' || legacyStatus === 'legacy_unverified' || (context.audience === 'actor' && legacyStatus === 'unverified')) return { status: legacyStatus === 'unverified' ? 'legacy_unverified' : legacyStatus };
  const value = valueAt(character, path);
  if (!hasValue(value)) return { status: 'missing' };
  if (legacyStatus === 'observed') return { value: clone(value), provenance: { certainty: 'legacy_unverified', origin: 'migration' }, status: 'observed' };
  return { value: clone(value), provenance: { certainty: 'legacy_unverified', origin: 'migration' }, status: 'legacy_unverified' };
}

function projectArray(character, path, cursor, context, observations) {
  const source = valueAt(character, path);
  if (!Array.isArray(source)) return { value: undefined, status: 'missing', items: [] };
  const projected = [];
  const itemProvenance = {};
  let legacyHidden = false;
  for (const item of source) {
    const id = item && typeof item === 'object' && !Array.isArray(item) ? String(item.id || '') : '';
    const evidence = observationFor(observations, path, cursor, context, id || null);
    let visibility;
    let provenance;
    if (evidence) {
      visibility = evidence.status === 'observed';
      provenance = evidence.observation;
    } else if (item && typeof item === 'object' && item.known_from) {
      const visible = observationVisibility(item, cursor, context);
      visibility = visible === true;
      provenance = item;
      if (visible === null) legacyHidden = true;
    } else if (path === 'variable.memories' && item?.source === 'original' && item.id && item.document_revision && item.evidence?.length) {
      // A character remembers their own past even if the book explains it much later.
      visibility = !context.sourceRevision || item.document_revision === context.sourceRevision || Object.hasOwn(cursor.other_books || {},item.document_revision);
    } else if (context.audience === 'author_library' || (path === 'variable.memories' && item?.source === 'manual' && item.id)) {
      visibility = true;
    } else {
      // A field-level legacy stamp cannot tell which array entries were added then.
      legacyHidden = true;
      visibility = false;
    }
    if (!visibility || provenance?.value === null) continue;
    projected.push(clone(item));
    if (id && provenance) itemProvenance[id] = publicProvenance(provenance);
  }
  return { value: projected, status: legacyHidden ? (projected.length ? 'partial' : 'legacy_unverified') : 'observed', items: projected, itemProvenance };
}

function publicProvenance(observation) {
  return {
    certainty: observation.certainty || 'legacy_unverified',
    origin: observation.origin || 'migration',
    ...(observation.rationale ? { rationale: String(observation.rationale).slice(0, 500) } : {}),
    ...(observation.known_from ? { known_from: clone(observation.known_from) } : {}),
    ...(Array.isArray(observation.evidence_refs) ? { evidence_refs: [...observation.evidence_refs] } : [])
  };
}

/** Shared current-time projection for roster, story context and read-only queries. */
export function resolveCharacterView(character, cursor, options = {}) {
  if (!character || typeof character !== 'object' || !cursor) return null;
  const audience = ['actor', 'author_library', 'story_reader'].includes(options.audience) ? options.audience : 'story_reader';
  const activeEnd = Number(cursor.active_end ?? cursor.source_offset ?? cursor.next_offset ?? cursor.active_window?.consumption_range?.end ?? 0);
  const normalizedCursor = { ...cursor, active_end: activeEnd };
  const context = {
    audience,
    sourceRevision: options.sourceRevision || cursor.document_revision || cursor.source_revision || '',
    branchId: options.branchId || ''
  };
  const state = observationEnvelope(character);
  const observations = Array.isArray(state?.observations) ? state.observations : [];
  const fixed = {};
  const temporary = {};
  const variable = {};
  const provenanceByPath = {};
  const unavailable = [];
  const groupTargets = { fixed, temporary, variable };

  for (const [group, fields] of Object.entries(CHARACTER_STATE_FIELDS)) {
    for (const field of fields) {
      const path = `${group}.${field}`;
      if (path === 'variable.clothing') continue;
      if (isCharacterStateArrayPath(path)) {
        const projected = projectArray(character, path, normalizedCursor, context, observations);
        if (projected.value?.length) groupTargets[group][field] = projected.value;
        for (const [itemId, provenance] of Object.entries(projected.itemProvenance || {})) provenanceByPath[`${path}#${itemId}`] = provenance;
        if (projected.status === 'legacy_unverified') unavailable.push({ path, status: 'legacy_unverified' });
        continue;
      }
      const result = resolveScalar(character, path, normalizedCursor, context, observations);
      if (result.value !== undefined) {
        groupTargets[group][field] = result.value;
        if (result.provenance) provenanceByPath[path] = publicProvenance(result.provenance);
        if (result.future) unavailable.push({ path, status: 'future', available_value: true });
      } else if (result.status === 'future' || result.status === 'legacy_unverified') {
        unavailable.push({ path, status: result.status });
      }
    }
  }

  const clothingValue = character.variable?.clothing;
  const clothingStatus = legacyFieldStatus(character, 'variable.clothing', normalizedCursor, context.sourceRevision);
  if (typeof clothingValue === 'string') {
    if (clothingStatus !== 'future' && clothingStatus !== 'legacy_unverified' && !(audience === 'actor' && clothingStatus === 'unverified')) {
      variable.clothing = clothingValue;
      provenanceByPath['variable.clothing'] = { certainty: 'legacy_unverified', origin: 'migration' };
    } else unavailable.push({ path: 'variable.clothing', status: clothingStatus });
  } else if (clothingValue && typeof clothingValue === 'object' && !Array.isArray(clothingValue)) {
    const layered = {};
    for (const [key, value] of Object.entries(clothingValue)) {
      if (!['underwear', 'underpants', 'top', 'bottom', 'outerwear', 'socks', 'shoes', 'other'].includes(key)) {
        layered[key] = clone(value);
        continue;
      }
      const path = `variable.clothing.${key}`;
      const direct = observationFor(observations, path, normalizedCursor, context);
      const status = direct?.status || clothingStatus;
      if (direct?.observation) {
        layered[key] = clone(direct.observation.value);
        provenanceByPath[path] = publicProvenance(direct.observation);
        if (direct.future) unavailable.push({ path, status: 'future', available_value: true });
      } else if (status !== 'future' && status !== 'legacy_unverified' && !(audience === 'actor' && status === 'unverified')) {
        layered[key] = clone(value);
        provenanceByPath[path] = { certainty: 'legacy_unverified', origin: 'migration' };
      } else unavailable.push({ path, status });
    }
    if (Object.keys(layered).length) variable.clothing = layered;
  } else if (clothingValue != null) {
    unavailable.push({ path: 'variable.clothing', status: 'legacy_unverified' });
  }

  // Name is required to list a character, but is never copied from a future observation.
  const name = String(character.fixed?.name || character.name || '').trim();
  if (!name) return null;
  fixed.name = name;
  if (Object.hasOwn(variable, 'clothing')) {
    const clothing = inspectCharacterClothing(variable.clothing);
    if (!character.temporaryNpc && clothing.valid && clothing.format === 'layered') variable.clothing = clothing.layers;
  }

  const knownIds = options.knownCharacterIds || [];
  const isKnown = knownIds.includes(String(character.id)) || String(options.sourceText || '').includes(name);
  if (audience === 'actor' && options.requireKnown !== false && !isKnown && !isActiveTemporary(character)) return null;

  const extension = character.extra?.chuanshu && typeof character.extra.chuanshu === 'object' ? character.extra.chuanshu : {};
  const sceneParticipation = clone(character.sceneParticipation || { mode: character.present === false ? 'none' : 'local', legacy: true });
  const mainRole = extension.story_role === 'main' || extension.story_role === 'supporting' ? extension.story_role : 'supporting';
  const view = {
    id: String(character.id || ''),
    fixed,
    temporary,
    variable,
    story_role: mainRole,
    present: character.present !== false,
    location: clone(character.location ?? null),
    sceneParticipation,
    can_reply: actorEligible({ present: character.present !== false, location: character.location, sceneParticipation, enabled: !isActiveTemporary(character) || character.temporaryNpc?.status === 'active', sameScene: options.sameScene === true }),
    provenance_by_path: provenanceByPath,
    unavailable_paths: unavailable,
    source_revision: context.sourceRevision || null,
    text_state_version: Number(extension.text_state_version) || 0,
    ...(character.temporaryNpc ? { temporaryNpc: clone(character.temporaryNpc) } : {})
  };
  if (audience === 'author_library') view.author_character = clone(character);
  return view;
}

function isActiveTemporary(character) {
  return character?.temporaryNpc && !['dismissed', 'expired'].includes(String(character.temporaryNpc.status || 'active'));
}

export function actorEligible({ present, location, sceneParticipation, enabled = true, sameScene = false } = {}) {
  if (!enabled || present === false) return false;
  const mode = String(sceneParticipation?.mode || 'none');
  if (mode === 'remote') {
    const remote = sceneParticipation?.remote;
    return Boolean(remote
      && ['call', 'message', 'other'].includes(String(remote.kind || ''))
      && ['user', 'event'].includes(String(remote.origin || ''))
      && String(remote.reference_id || '').trim()
      && String(remote.established_revision || '').trim());
  }
  if (mode !== 'local') return false;
  return sameScene || !location;
}
