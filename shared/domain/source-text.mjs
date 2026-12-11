export const NORMALIZER_VERSION = 'v1';
export const SOURCE_OFFSET_BASIS = 'source_normalized_v1';
const MAX_OFFSET_CHARS = 20_000;

function requireText(value, name = 'text') {
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a string`);
  }
  return value;
}

function boundedOffset(value, length) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(length, Math.max(0, Math.trunc(number)));
}

function option(options, snakeCase, camelCase, fallback) {
  return options[snakeCase] ?? options[camelCase] ?? fallback;
}

function sourceMetadata(options = {}) {
  return {
    document_id: String(option(options, 'document_id', 'documentId', '')),
    document_revision: String(option(options, 'document_revision', 'documentRevision', '')),
    chapter_id: String(option(options, 'chapter_id', 'chapterId', '')),
    chapter_index: Number(option(options, 'chapter_index', 'chapterIndex', 0)) || 0,
    chapter_sha256: String(option(options, 'chapter_sha256', 'chapterSha256', '')),
    normalizer_version: NORMALIZER_VERSION,
    offset_basis: SOURCE_OFFSET_BASIS,
  };
}

function identityOf(range) {
  return [
    range.document_id ?? range.documentId ?? '',
    range.document_revision ?? range.documentRevision ?? '',
    range.chapter_id ?? range.chapterId ?? '',
    range.chapter_index ?? range.chapterIndex ?? '',
    range.chapter_sha256 ?? range.chapterSha256 ?? '',
    range.normalizer_version ?? range.normalizerVersion ?? '',
    range.offset_basis ?? range.offsetBasis ?? '',
  ];
}

function validateRange(range) {
  if (range === null || typeof range !== 'object') {
    throw new TypeError('Each range must be an object');
  }
  if (!Number.isInteger(range.start) || !Number.isInteger(range.end)
      || range.start < 0 || range.end < range.start) {
    throw new RangeError('Each range must use non-negative integer [start, end) offsets');
  }
  if (range.text !== undefined) {
    requireText(range.text, 'range.text');
    if (codepointLength(range.text) !== range.end - range.start) {
      throw new RangeError('range.text length must match its codepoint range');
    }
  }
}

// Most chapters contain only BMP characters. Index only supplementary pairs.
export function textView(text) {
  requireText(text);
  const pairs = [];
  if (/[\uD800-\uDBFF]/.test(text)) {
    for (const m of text.matchAll(/[\u{10000}-\u{10FFFF}]/gu)) pairs.push(m.index);
  }
  function before(position, byPoint) {
    let lo = 0, hi = pairs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pairs[mid] - (byPoint ? mid : 0) < position) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const length = text.length - pairs.length;
  const unit = point => point + before(point, true);
  const point = offset => offset - before(offset, false);
  function slice(start = 0, end = length) {
    return text.slice(unit(boundedOffset(start, length)), unit(boundedOffset(end, length)));
  }
  function* matches(term) {
    if (!term) return;
    for (let i = text.indexOf(term); i !== -1; i = text.indexOf(term, i + term.length)) {
      const start = point(i), end = point(i + term.length);
      if (unit(start) === i && unit(end) === i + term.length) yield { start, end };
    }
  }
  return {length, unit, point, slice, matches};
}

export function codepointLength(text) {
  return textView(text).length;
}

export function sliceCodepoints(text, start, end) {
  return textView(text).slice(start ?? 0, end ?? undefined);
}

export function indexOfCodepoints(text, search, fromIndex = 0) {
  const haystack = Array.from(requireText(text));
  const needle = Array.from(requireText(search, 'search'));
  const from = boundedOffset(fromIndex, haystack.length);
  if (needle.length === 0) return from;

  for (let start = from; start <= haystack.length - needle.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return start;
  }
  return -1;
}

export function normalizeTextV1(text) {
  return requireText(text).replace(/\r\n?/g, '\n');
}

export function mergeOverlappingRanges(ranges, { maxGap = 0, sourceText = '' } = {}) {
  if (!Array.isArray(ranges)) throw new TypeError('ranges must be an array');

  const groups = new Map();
  ranges.forEach((range, inputIndex) => {
    validateRange(range);
    const key = JSON.stringify(identityOf(range));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ range, inputIndex });
  });

  const merged = [];
  for (const entries of groups.values()) {
    entries.sort((a, b) => a.range.start - b.range.start
      || a.range.end - b.range.end || a.inputIndex - b.inputIndex);

    for (const { range } of entries) {
      const current = merged.at(-1);
      const sameSource = current && JSON.stringify(identityOf(current)) === JSON.stringify(identityOf(range));
      const canBridge = sameSource && maxGap > 0 && sourceText && range.start > current.end && (range.start - current.end <= maxGap);

      if (!sameSource || (range.start > current.end && !canBridge)) {
        merged.push({ ...range });
        continue;
      }

      const previousEnd = current.end;
      const nextEnd = Math.max(current.end, range.end);
      if (current.text !== undefined || range.text !== undefined) {
        if (current.text === undefined || range.text === undefined) {
          throw new TypeError('All merged ranges must either include text or omit it');
        }
        if (canBridge) {
          current.text += sliceCodepoints(sourceText, previousEnd, range.start) + range.text;
        } else if (range.end > previousEnd) {
          current.text += sliceCodepoints(range.text, Math.max(0, previousEnd - range.start));
        }
      }
      current.end = nextEnd;

      if (range.matched_terms !== undefined) {
        const terms = current.matched_terms ?? [];
        current.matched_terms = [...new Set([...terms, ...range.matched_terms])];
      }
      if (range.hits !== undefined) current.hits = [...(current.hits ?? []), ...range.hits];
    }
  }

  return merged;
}

function scan(source, terms, options, regex) {
  const view = textView(source);
  const left = Math.min(MAX_OFFSET_CHARS, Math.max(0, Math.trunc(Number(option(options, 'left_chars', 'leftChars', 500)) || 0)));
  const right = Math.min(MAX_OFFSET_CHARS, Math.max(0, Math.trunc(Number(option(options, 'right_chars', 'rightChars', 500)) || 0)));
  const hits = [];
  function add(start, end, data) {
    hits.push({...data, hit_start:start, hit_end:end, range_start:Math.max(0,start-left),
      range_end:Math.min(view.length,end+right), snippet:view.slice(start-25,end+25)});
  }
  for (const term of terms) {
    if (!regex) {
      for (const hit of view.matches(term)) add(hit.start, hit.end, {keyword:term});
      continue;
    }
    // matchAll advances by an entire Unicode character after a zero-width match.
    for (const match of source.matchAll(new RegExp(term, 'giu'))) {
      if (!match[0]) continue;
      add(view.point(match.index), view.point(match.index+match[0].length), {pattern:term, matched_text:match[0]});
      if (hits.length > 10000) throw new RangeError('命中超过 10000 条，请收窄章节范围或关键词。');
    }
  }
  hits.sort((a,b)=>a.hit_start-b.hit_start);
  if (hits.length && option(options,'align_mode','alignMode','exact') === 'sentence') {
    // Binary search avoids walking the same long sentence for every match.
    const ends = Array.from(source.matchAll(/[\n。！？!?]/gu), m=>view.point(m.index)+1);
    function next(offset) {
      let lo=0, hi=ends.length;
      while (lo<hi) {
        const mid=(lo+hi)>>>1;
        if (ends[mid]<=offset) lo=mid+1;
        else hi=mid;
      }
      return lo;
    }
    for (const hit of hits) {
      hit.range_start=ends[next(hit.range_start)-1] ?? 0;
      let end=ends[next(hit.range_end)] ?? view.length;
      while (end<view.length && /[”’"']/.test(source[view.unit(end)])) end++;
      hit.range_end=end;
    }
  }
  const metadata = sourceMetadata(options);
  const bridge = regex ? 100 : Math.min(150,Math.trunc((left+right)/10));
  const ranges=[];
  const unique=new Set();
  for (const hit of hits) {
    unique.add(hit.hit_start+':'+hit.hit_end);
    let range=ranges.at(-1);
    if (!range || hit.range_start>range.end+bridge) {
      range={...metadata,start:hit.range_start,end:hit.range_end,matched_terms:[],hits:[]};
      ranges.push(range);
    }
    range.end=Math.max(range.end,hit.range_end);
    const term=hit.pattern ?? hit.keyword;
    if (!range.matched_terms.includes(term)) range.matched_terms.push(term);
    range.hits.push(hit);
  }
  let total=0;
  for (const range of ranges) {
    range.text=view.slice(range.start,range.end);
    range.char_count=range.end-range.start;
    range.hits_count=range.hits.length;
    total+=range.char_count;
  }
  return {hits,merged_ranges:ranges,raw_hit_count:hits.length,unique_hit_count:unique.size,
    merged_range_count:ranges.length,total_chars:total,
    merged_text_snippets:ranges.map(({start,end,text})=>({start,end,text}))};
}

export function findKeywordRanges(text, keywords, options = {}) {
  requireText(text);
  if (!Array.isArray(keywords)) throw new TypeError('keywords must be an array');
  return scan(text, [...new Set(keywords.map(k=>String(k).trim()).filter(Boolean))], options, false);
}
function validateRegexPattern(pattern) {
  if (!pattern || pattern.length > 256) throw new RangeError('正则表达式不能为空且不能超过 256 个字符。');
  if (/\\[1-9]|\(\?[=!<]/u.test(pattern)) throw new RangeError('正则暂不支持回溯引用和前后查找，请改用普通分组与字符范围。');
  if (/\([^)]*[+*{][^)]*\)[+*{]/u.test(pattern)) throw new RangeError('正则不能对含重复匹配的分组再次重复，以免长文本搜索失控。');
  if (/\([^)]*\|[^)]*\)[+*{]/u.test(pattern)) throw new RangeError('正则暂不支持重复匹配含分支的分组，请将分支拆成多条条件。');
  try { new RegExp(pattern, 'giu'); }
  catch { throw new RangeError(`正则格式无效：${pattern}`); }
}

export function findRegexRanges(text, patterns, options = {}) {
  const source = requireText(text);
  if (!Array.isArray(patterns)) throw new TypeError('patterns must be an array');
  const uniquePatterns = [...new Set(patterns.map((pattern) => String(pattern).trim()).filter(Boolean))];
  if (uniquePatterns.length > 40) throw new RangeError('正则条件最多 40 条。');
  uniquePatterns.forEach(validateRegexPattern);
  return scan(source, uniquePatterns, options, true);
}
