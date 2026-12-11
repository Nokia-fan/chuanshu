import test from 'node:test';
import assert from 'node:assert/strict';
import {
  codepointLength,
  findKeywordRanges,
  findRegexRanges,
  indexOfCodepoints,
  mergeOverlappingRanges,
  normalizeTextV1,
  sliceCodepoints,
} from '../../shared/domain/source-text.mjs';

test('codepoint helpers treat supplementary and combining codepoints separately', () => {
  const text = 'A😀𠀀e\u0301Z';
  assert.equal(codepointLength(text), 6);
  assert.equal(sliceCodepoints(text, 1, 4), '😀𠀀e');
  assert.equal(indexOfCodepoints(text, '𠀀'), 2);
  assert.equal(indexOfCodepoints(text, '\u0301'), 4);
});

test('codepoint helpers preserve zero and offsets around 200', () => {
  const text = `${'x'.repeat(199)}😀𠮷${'z'.repeat(4)}`;
  assert.equal(codepointLength(text), 205);
  assert.equal(sliceCodepoints(text, 0, 2), 'xx');
  assert.equal(sliceCodepoints(text, 0, 0), '');
  assert.equal(sliceCodepoints(text, 198, 202), 'x😀𠮷z');
  assert.equal(indexOfCodepoints(text, '𠮷'), 200);
  assert.equal(indexOfCodepoints(text, 'z', 201), 201);
});

test('normalizer v1 converts line endings without Unicode normalization', () => {
  const decomposed = 'e\u0301';
  assert.equal(normalizeTextV1(`a\r\nb\rc\n${decomposed}`), `a\nb\nc\n${decomposed}`);
  assert.equal(codepointLength(normalizeTextV1(decomposed)), 2);
});

test('keyword hits use codepoint ranges and merge overlapping or adjacent windows', () => {
  const unicode = findKeywordRanges('😀𠀀名x', ['名'], {
    left_chars: 2,
    right_chars: 0,
    chapter_id: 'unicode-chapter',
    chapter_index: 3,
  });
  assert.deepEqual(
    [unicode.hits[0].hit_start, unicode.hits[0].hit_end, unicode.merged_ranges[0].start,
      unicode.merged_ranges[0].end, unicode.merged_ranges[0].text],
    [2, 3, 0, 3, '😀𠀀名'],
  );

  const overlapping = findKeywordRanges('0123456789', ['345', '567'], {
    left_chars: 2,
    right_chars: 2,
    document_id: 'doc-1',
    document_revision: 'rev-2',
    chapter_id: 'ch-1',
    chapter_index: 0,
    chapter_sha256: 'hash-1',
  });
  assert.deepEqual(overlapping.hits.map(({ hit_start, hit_end }) => [hit_start, hit_end]), [[3, 6], [5, 8]]);
  assert.equal(overlapping.merged_range_count, 1);
  assert.deepEqual(
    [overlapping.merged_ranges[0].start, overlapping.merged_ranges[0].end, overlapping.merged_ranges[0].text],
    [1, 10, '123456789'],
  );
  assert.equal(overlapping.merged_ranges[0].offset_basis, 'source_normalized_v1');
  assert.equal(overlapping.merged_ranges[0].chapter_id, 'ch-1');
  assert.equal(overlapping.merged_ranges[0].hits_count, 2);

  const adjacent = findKeywordRanges('abcdef', ['ab', 'ef'], { left_chars: 0, right_chars: 2 });
  assert.equal(adjacent.merged_range_count, 1);
  assert.deepEqual(
    [adjacent.merged_ranges[0].start, adjacent.merged_ranges[0].end, adjacent.merged_ranges[0].text],
    [0, 6, 'abcdef'],
  );
});

test('keyword scanning trims and deduplicates terms and skips overlapping matches of one term', () => {
  const result = findKeywordRanges('aaaa', [' aa ', 'aa'], { left_chars: 0, right_chars: 0 });
  assert.deepEqual(result.hits.map(({ hit_start, hit_end }) => [hit_start, hit_end]), [[0, 2], [2, 4]]);
  assert.equal(result.raw_hit_count, 2);
  assert.equal(result.unique_hit_count, 2);
});

test('regex scanning maps Unicode matches to codepoint ranges and merges source windows', () => {
  const result = findRegexRanges('前😀阿青在屋里。后', ['阿青|屋里'], {
    left_chars: 1, right_chars: 1, chapter_id: 'regex-chapter', chapter_index: 2,
  });
  assert.deepEqual(result.hits.map(({ hit_start, hit_end, matched_text }) => [hit_start, hit_end, matched_text]), [
    [2, 4, '阿青'], [5, 7, '屋里'],
  ]);
  assert.equal(result.merged_ranges.length, 1);
  assert.equal(result.merged_ranges[0].text, '😀阿青在屋里。');
  assert.equal(result.merged_ranges[0].start, 1);
  assert.equal(result.merged_ranges[0].end, 8);
});

test('regex scanning rejects malformed and high-risk unsupported expressions', () => {
  assert.throws(() => findRegexRanges('长文本', ['[']), /正则格式无效/u);
  assert.throws(() => findRegexRanges('长文本', ['(a|aa)+']), /分支/u);
  assert.throws(() => findRegexRanges('长文本', ['(a+)+']), /重复/u);
});

test('range merge never crosses source chapter identity', () => {
  const common = {
    document_id: 'doc-1',
    document_revision: 'rev-1',
    chapter_sha256: 'hash',
    normalizer_version: 'v1',
    offset_basis: 'source_normalized_v1',
  };
  const ranges = mergeOverlappingRanges([
    { ...common, chapter_id: 'ch-1', chapter_index: 0, start: 0, end: 2, text: 'ab' },
    { ...common, chapter_id: 'ch-2', chapter_index: 1, start: 2, end: 4, text: 'cd' },
  ]);
  assert.equal(ranges.length, 2);
  assert.deepEqual(ranges.map(({ chapter_id, start, end, text }) => [chapter_id, start, end, text]), [
    ['ch-1', 0, 2, 'ab'],
    ['ch-2', 2, 4, 'cd'],
  ]);
});
