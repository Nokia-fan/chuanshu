import { resolveCharacterView } from './character-state-projection.mjs';

/** Compatibility entry point for older callers; all roleplay projections now share one resolver. */
export function projectCharacterAtSource(character, cursor, options = {}) {
  return resolveCharacterView(character, cursor, {
    audience: options.audience || 'story_reader',
    sourceText: options.sourceText || '',
    knownCharacterIds: options.knownCharacterIds || [],
    requireKnown: options.requireKnown !== false,
    sourceRevision: options.sourceRevision || cursor?.document_revision || cursor?.source_revision || '',
    branchId: options.branchId || '',
    sameScene: options.sameScene === true
  });
}

/** Legacy stamps are retained for old snapshots only; new writes use observations. */
export function stampRuntimeFieldUpdates(character, fields, cursor, kind = 'story') {
  if (!character || !cursor) return;
  const range = cursor.active_window?.consumption_range || {};
  const chapter = Number(range.chapter_index ?? cursor.chapter_index);
  const offset = Number(range.end ?? cursor.active_end ?? cursor.next_offset ?? 0);
  if (!Number.isSafeInteger(chapter) || !Number.isFinite(offset)) return;
  const extra = character.extra && typeof character.extra === 'object' && !Array.isArray(character.extra) ? character.extra : {};
  const legacy = extra.legacy && typeof extra.legacy === 'object' && !Array.isArray(extra.legacy) ? extra.legacy : {};
  const updates = legacy.runtime_field_updates && typeof legacy.runtime_field_updates === 'object' ? legacy.runtime_field_updates : {};
  for (const field of fields) updates[field] = { chapter_index: chapter, source_offset: offset, kind };
  character.extra = { ...extra, legacy: { ...legacy, runtime_field_updates: updates } };
}
