const V5_SCHEMA_VERSION = 'chapter-preparation-v5';
const DEFAULT_MAX_CHARS = 4000;
const MAX_MAX_CHARS = 20000;
const MAX_SUMMARY_CITATIONS = 8;
const MAX_TIMELINE_CITATIONS = 3;

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value : '';
}

function normalizeBudget(value, omitted) {
  if (value === undefined) return DEFAULT_MAX_CHARS;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('maxChars 必须是非负安全整数。');
  if (value > MAX_MAX_CHARS) {
    omitted.push({ field: 'maxChars', reason: 'maximum_budget_cap', requested_chars: value, effective_chars: MAX_MAX_CHARS });
    return MAX_MAX_CHARS;
  }
  return value;
}

function citationRefs(value, limit, field, omitted) {
  if (!Array.isArray(value)) return [];
  if (value.length > limit) omitted.push({ field, reason: 'citation_limit', omitted_count: value.length - limit });
  return value.slice(0, limit).filter(record).map((citation) => ({
    ...(typeof citation.document_id === 'string' ? { document_id: citation.document_id } : {}),
    ...(typeof citation.document_revision === 'string' ? { document_revision: citation.document_revision } : {}),
    ...(typeof citation.chapter_id === 'string' ? { chapter_id: citation.chapter_id } : {}),
    ...(Number.isSafeInteger(citation.chapter_index) ? { chapter_index: citation.chapter_index } : {}),
    ...(Number.isSafeInteger(citation.start) ? { start: citation.start } : {}),
    ...(Number.isSafeInteger(citation.end) ? { end: citation.end } : {})
  }));
}

function normalizeTimeline(data, chapterId, perspective, sourceOffset, omitted) {
  const rootBeats = Array.isArray(data.route_beats) ? data.route_beats : [];
  const nestedBeats = Array.isArray(data.synopsis?.route_beats) ? data.synopsis.route_beats : [];
  const positionedEvents = (data.synopsis?.events || []).filter((event) => record(event) && Number.isSafeInteger(event.source_order) && event.citations?.length)
    .map((event) => ({ ...event, chapter_id: chapterId, summary: [event.condition, event.event].filter(Boolean).join('：') }));
  const beats = positionedEvents.length ? positionedEvents : rootBeats.length ? rootBeats : nestedBeats;
  const timeline = [];
  let unpositionedCount = 0;
  let otherChapterCount = 0;

  for (let index = 0; index < beats.length; index += 1) {
    const beat = beats[index];
    if (!record(beat) || beat.chapter_id !== chapterId) {
      otherChapterCount += 1;
      continue;
    }
    if (!Number.isSafeInteger(beat.source_order) || beat.source_order < 0) {
      unpositionedCount += 1;
      continue;
    }
    const citedEnd = Array.isArray(beat.citations)
      ? Math.max(0, ...beat.citations.filter(record).map((citation) => Number.isSafeInteger(citation.end) ? citation.end : 0))
      : 0;
    const sourceEnd = Number.isSafeInteger(beat.source_end) && beat.source_end >= beat.source_order
      ? beat.source_end
      : citedEnd;
    if (perspective === 'actor' && (beat.source_order > sourceOffset || sourceEnd > sourceOffset)) continue;
    const item = {
      chapter_id: chapterId,
      source_order: beat.source_order,
      ...(sourceEnd >= beat.source_order ? { source_end: sourceEnd } : {}),
      ...(typeof beat.id === 'string' ? { id: beat.id } : {}),
      ...(typeof beat.phase === 'string' ? { phase: beat.phase } : {}),
      summary: stringOrEmpty(beat.summary),
      citations: citationRefs(beat.citations, MAX_TIMELINE_CITATIONS, 'timeline.citations', omitted)
    };
    timeline.push({ ...item, _source_index: index });
  }

  timeline.sort((left, right) => left.source_order - right.source_order || left._source_index - right._source_index);
  if (unpositionedCount) omitted.push({ field: 'timeline', reason: 'v5_route_beats_missing_source_order', omitted_count: unpositionedCount });
  if (perspective === 'author' && otherChapterCount) omitted.push({ field: 'timeline', reason: 'chapter_mismatch', omitted_count: otherChapterCount });
  return timeline.map(({ _source_index, ...item }) => item);
}

function normalizeUnpositionedEvents(data) {
  const events = Array.isArray(data.synopsis?.events)
    ? data.synopsis.events
    : Array.isArray(data.events) ? data.events : [];
  return events.filter((event) => record(event) && !Number.isSafeInteger(event.source_order)).map((event) => ({
    ...(Number.isSafeInteger(event.order) ? { order: event.order } : {}),
    ...(typeof event.condition === 'string' ? { condition: event.condition } : {}),
    ...(typeof event.event === 'string' ? { event: event.event } : {}),
    ...(typeof event.location === 'string' ? { location: event.location } : {}),
    source_order: null
  }));
}

function spendText(text, budget, field, omitted) {
  const points = Array.from(text);
  const included = Math.min(points.length, budget.remaining);
  budget.remaining -= included;
  if (included < points.length) omitted.push({
    field,
    reason: 'max_chars',
    original_chars: points.length,
    included_chars: included,
    omitted_chars: points.length - included
  });
  return { text: points.slice(0, included).join(''), complete: included === points.length };
}

function sourceMetadata(data, chapter) {
  return {
    schema_version: V5_SCHEMA_VERSION,
    ...(typeof data.source?.document_id === 'string' ? { document_id: data.source.document_id } : {}),
    ...(typeof data.source?.document_revision === 'string' ? { document_revision: data.source.document_revision } : {}),
    chapter_id: chapter.chapter_id,
    chapter_index: chapter.chapter_index,
    ...(typeof chapter.title === 'string' ? { title: chapter.title } : {}),
    ...(typeof chapter.text_sha256 === 'string' ? { text_sha256: chapter.text_sha256 } : {}),
    ...(Number.isSafeInteger(chapter.codepoint_length) ? { codepoint_length: chapter.codepoint_length } : {})
  };
}

/** Adapts a stored chapter-preparation-v5 artifact without inferring absent facts. */
export function adaptChapterOverview(artifactData, {
  perspective = 'author',
  chapterIndex,
  sourceOffset,
  maxChars
} = {}) {
  if (!record(artifactData)) throw new TypeError('artifactData 必须是章节资料对象。');
  if (artifactData.schema_version !== V5_SCHEMA_VERSION) {
    throw new TypeError(`仅支持 ${V5_SCHEMA_VERSION} artifact。`);
  }
  if (!['author', 'actor'].includes(perspective)) throw new TypeError('perspective 必须是 author 或 actor。');

  const chapter = artifactData.chapter;
  if (!record(chapter) || typeof chapter.chapter_id !== 'string' || !chapter.chapter_id
      || !Number.isSafeInteger(chapter.chapter_index) || chapter.chapter_index < 0) {
    throw new TypeError('artifactData 缺少有效的单章节资料。');
  }
  const requestedChapterIndex = chapterIndex === undefined ? chapter.chapter_index : chapterIndex;
  if (!Number.isSafeInteger(requestedChapterIndex) || requestedChapterIndex < 0) {
    throw new RangeError('chapterIndex 必须是非负安全整数。');
  }
  if (requestedChapterIndex !== chapter.chapter_index) throw new RangeError('artifactData 与请求章节不匹配。');

  const omitted = [];
  const effectiveMaxChars = normalizeBudget(maxChars, omitted);
  const budget = { remaining: effectiveMaxChars };
  let effectiveSourceOffset = null;
  if (perspective === 'actor') {
    const chapterLength = chapter.codepoint_length;
    if (Number.isSafeInteger(sourceOffset) && sourceOffset >= 0
        && Number.isSafeInteger(chapterLength) && chapterLength >= 0 && sourceOffset <= chapterLength) {
      effectiveSourceOffset = sourceOffset;
    } else {
      omitted.push({ field: 'timeline', reason: 'valid_chapter_source_offset_required' });
    }
  }

  const timeline = effectiveSourceOffset === null && perspective === 'actor'
    ? []
    : normalizeTimeline(artifactData, chapter.chapter_id, perspective, effectiveSourceOffset, omitted);
  const synopsisText = stringOrEmpty(artifactData.synopsis?.text);
  const synopsisCitations = citationRefs(artifactData.synopsis?.citations, MAX_SUMMARY_CITATIONS, 'synopsis.citations', omitted);
  const unpositionedEvents = normalizeUnpositionedEvents(artifactData);

  let synopsis;
  let visibleTimeline = timeline;
  let visibleEvents = [];
  if (perspective === 'author') {
    if (synopsisText) {
      const spent = spendText(synopsisText, budget, 'synopsis.text', omitted);
      synopsis = { status: spent.complete ? 'available' : 'truncated', text: spent.text, citations: synopsisCitations };
    } else {
      synopsis = { status: 'not_provided', text: '', citations: synopsisCitations };
    }
    visibleTimeline = [];
    for (let index = 0; index < timeline.length; index += 1) {
      const beat = timeline[index];
      const spent = spendText(beat.summary, budget, `timeline[${index}].summary`, omitted);
      if (!spent.text && beat.summary) {
        omitted.push({ field: 'timeline', reason: 'max_chars', omitted_count: timeline.length - index });
        break;
      }
      visibleTimeline.push({ ...beat, summary: spent.text, ...(spent.complete ? {} : { truncated: true }) });
      if (!spent.complete) {
        if (index + 1 < timeline.length) omitted.push({ field: 'timeline', reason: 'max_chars', omitted_count: timeline.length - index - 1 });
        break;
      }
    }
    visibleEvents = [];
    for (let index = 0; index < unpositionedEvents.length; index += 1) {
      const event = unpositionedEvents[index];
      const spent = spendText(event.event || '', budget, `unpositioned_events[${index}].event`, omitted);
      if (!spent.text && event.event) {
        if (index < unpositionedEvents.length) omitted.push({ field: 'unpositioned_events', reason: 'max_chars', omitted_count: unpositionedEvents.length - index });
        break;
      }
      visibleEvents.push({ ...event, event: spent.text, ...(spent.complete ? {} : { truncated: true }) });
      if (!spent.complete) {
        if (index + 1 < unpositionedEvents.length) omitted.push({ field: 'unpositioned_events', reason: 'max_chars', omitted_count: unpositionedEvents.length - index - 1 });
        break;
      }
    }
  } else {
    omitted.push({ field: 'synopsis', reason: 'actor_projection_excludes_full_chapter_synopsis' });
    if (unpositionedEvents.length) omitted.push({ field: 'unpositioned_events', reason: 'actor_projection_excludes_events_without_source_order' });
    visibleTimeline = [];
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      const beat = timeline[index];
      const spent = spendText(beat.summary, budget, `timeline[${index}].summary`, omitted);
      if (!spent.text && beat.summary) {
        omitted.push({ field: 'timeline', reason: 'max_chars', omitted_count: index + 1 });
        break;
      }
      visibleTimeline.push({ ...beat, summary: spent.text, ...(spent.complete ? {} : { truncated: true }) });
      if (!spent.complete) {
        if (index > 0) omitted.push({ field: 'timeline', reason: 'max_chars', omitted_count: index });
        break;
      }
    }
    visibleTimeline.reverse();
  }

  const extra = (raw, key, field) => {
    if (perspective !== 'author' || !record(raw) || !raw.citations?.length || !stringOrEmpty(raw[key])) return null;
    const spent = spendText(raw[key], budget, field, omitted);
    return { status: spent.complete ? 'available' : 'truncated', [key]: spent.text, citations: citationRefs(raw.citations, 3, field, omitted) };
  };
  const opening = extra(artifactData.overview?.opening, 'location', 'opening.location');
  const ending = extra(artifactData.overview?.ending, 'state', 'ending.state');
  const clues = perspective === 'author' ? (artifactData.overview?.unresolved_clues || []).map((clue) => extra(clue, 'text', 'unresolved_clues')).filter(Boolean) : [];
  const chapterSegments=[];
  let invalidActorSegmentCount=0;
  for(const segment of artifactData.chapter_segments||[]){
    if(perspective==='actor'){
      const ref=segment?.source_ref;
      const validRef=record(ref)
        && ref.document_id===artifactData.source?.document_id
        && ref.source_revision===artifactData.source?.document_revision
        && ref.chapter_id===chapter.chapter_id
        && ref.chapter_index===chapter.chapter_index
        && ref.offset_basis==='source_normalized_v1'
        && Number.isSafeInteger(ref.start)&&ref.start>=0
        && Number.isSafeInteger(ref.end)&&ref.end>ref.start&&ref.end<=chapter.codepoint_length;
      if(!Number.isSafeInteger(effectiveSourceOffset)||!validRef){invalidActorSegmentCount++;continue;}
      if(ref.end>effectiveSourceOffset)continue;
    }
    const spent=spendText(segment.summary||'',budget,'chapter_segments.summary',omitted);
    if(spent.text)chapterSegments.push({...segment,summary:spent.text,...(!spent.complete?{truncated:true}:{})});
  }
  if(invalidActorSegmentCount)omitted.push({field:'chapter_segments',reason:'invalid_source_ref',omitted_count:invalidActorSegmentCount});
  return {
    chapter_segments:chapterSegments,
    status: 'adapted',
    perspective,
    source: sourceMetadata(artifactData, chapter),
    budget: { max_chars: effectiveMaxChars, remaining_chars: budget.remaining },
    opening: opening || { status: 'not_provided', location: null },
    ...(synopsis ? { synopsis } : {}),
    timeline: visibleTimeline,
    ...(perspective === 'author' ? { unpositioned_events: visibleEvents } : {}),
    ending: ending || { status: 'not_provided' },
    unresolved_clues: { status: clues.length ? 'available' : 'not_provided', items: clues },
    omitted
  };
}
