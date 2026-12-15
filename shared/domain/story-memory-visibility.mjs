// Shared by the story, the memory drawer and compression. Source locks and
// reveal coordinates are never relaxed by a committed roleplay event.
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function storyMemoryCursor(story, cursor = story?.state?.cursor || {}) {
  const prior=Object.values(story?.state?.source_positions || {});
  if (prior.length) {
    const books=Object.fromEntries(prior.filter(p=>p?.binding?.document_revision && p.binding.document_revision!==story.state.source_binding?.document_revision)
      .map(p=>[p.binding.document_revision,{chapter_index:p.chapter_index,active_end:p.active_end}]));
    cursor={...cursor,other_books:books};
  }
  const legacy = story?.legacy_memory_points;
  return legacy && legacy.chapter === cursor.chapter_index && legacy.branch === story.current_branch_id
    ? { ...cursor, legacy_memory_points: legacy }
    : cursor;
}

export function cursorPosition(cursor = {}) {
  const chapter = Number(cursor.chapter_index);
  const end = Number(cursor.active_end ?? cursor.source_offset ?? cursor.active_window?.consumption_range?.end ?? cursor.next_offset ?? 0);
  return {
    chapterIndex: Number.isSafeInteger(chapter) ? chapter : 0,
    activeEnd: Number.isFinite(end) ? end : 0,
    ...(cursor.other_books ? { other_books:cursor.other_books } : {}),
    ...(cursor.legacy_memory_points ? { legacy_memory_points: cursor.legacy_memory_points } : {})
  };
}

// Old automatic memories used the *end of the model preview*. Only use a
// corrected coordinate supplied by the server for this exact committed item.
// Do not mutate the source, which is hashed when compressed or restored.
export function memoryKnownFrom(entry, cursor) {
  const point = entry?.known_from;
  const legacy = cursor?.legacy_memory_points;
  if (!legacy || !point || point.basis || point.source_offset != null ||
      point.chapter_index !== legacy.chapter || point.document_revision !== legacy.document ||
      entry.branch_id !== legacy.branch) return point;
  const id = entry.item_id ?? entry.id;
  const turn = entry.turn_id ?? point.turn_id;
  const spec = id && legacy.items && Object.hasOwn(legacy.items, id) ? legacy.items[id] : null;
  return spec && spec[0] === turn && spec[1] === point.offset ? { ...point, offset: spec[2] } : point;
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

export function memoryEligible(entry, position) {
  if (!record(entry)) return true;
  const revision = entry.known_from?.document_revision || entry.document_revision;
  const saved = revision && Object.hasOwn(position.other_books || {},revision) && position.other_books[revision];
  if (saved) position = cursorPosition(saved);
  const chapter = entry.chapter_index ?? entry.start_chapter_index ?? entry.source_chapter_index;
  if (!coordinateEligible(chapter, entry.reveal_at ?? entry.source_range?.start, position)) return false;
  const point = memoryKnownFrom(entry, position);
  if (point && !coordinateEligible(point.chapter_index, point.source_offset ?? point.offset, position)) return false;
  const unlock = record(entry.unlock_condition) ? entry.unlock_condition : null;
  return !unlock || coordinateEligible(unlock.chapter_index, unlock.source_offset, position);
}

export function memoryEntries(value) {
  return Array.isArray(value) ? value : record(value)
    ? Object.entries(value).map(([id, entry]) => record(entry)
      ? { id, ...entry }
      : typeof entry === 'string' ? { id, text: entry } : { id, value: entry })
    : [];
}

export function eligibleEntries(value, position) {
  return memoryEntries(value).filter(entry => memoryEligible(entry, position)).map(item => structuredClone(item));
}
