import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGenerationEvidence,
  parseGenerationOutput,
  resolveGenerationEvidence
} from '../../server/services/generation-output.mjs';

function errorCode(callback, code) {
  assert.throws(callback, (error) => error.code === code);
}

test('parses standard JSON with escaped Chinese and English quotes and trailing commas', () => {
  const output = String.raw`{"candidates":[{"quote":"她说：\"先别走，\"他说 'wait, }'。","escaped":"\\\"still quoted\"","tail":true,},],}`;
  const parsed = parseGenerationOutput(output);
  assert.equal(parsed.candidates[0].quote, `她说："先别走，"他说 'wait, }'。`);
  assert.equal(parsed.candidates[0].escaped, `\\"still quoted"`);
  assert.equal(parsed.candidates[0].tail, true);
});

test('extracts fenced JSON surrounded by explanatory prose', () => {
  const parsed = parseGenerationOutput('模型结果如下：\n```json\n{"candidates":[{"name":"林遥"}]}\n```\n以上。');
  assert.deepEqual(parsed, { candidates: [{ name: '林遥' }] });
});

test('rejects invalid JSON and valid JSON values that cannot be generation output', () => {
  for (const output of ['{not json}', 'null', '[]', '{}', '{"candidates":[true,]}']) {
    errorCode(() => parseGenerationOutput(output), 'generation_json_invalid');
  }
  errorCode(() => parseGenerationOutput(`${' '.repeat(2 * 1024 * 1024)}{}`), 'generation_json_invalid');
});

test('recovers only complete candidates before a broken or truncated later candidate', () => {
  const parsed = parseGenerationOutput('{"batch":"b1","candidates":[{"name":"林遥","quote":"她说：\\\"停下\\\"。"},{"name":"截断"');
  assert.deepEqual(parsed, {
    candidates: [{ name: '林遥', quote: '她说："停下"。' }],
    partial_output: true
  });

  const malformed = parseGenerationOutput('{"candidates":[{"name":"完整"},{"name":,}]}');
  assert.deepEqual(malformed, { candidates: [{ name: '完整' }], partial_output: true });
});

test('does not recover an incomplete first candidate or invent a candidate', () => {
  errorCode(() => parseGenerationOutput('{"candidates":[{"name":"还没结束"'), 'generation_json_invalid');
  errorCode(() => parseGenerationOutput('{"candidates":[broken]}'), 'generation_json_invalid');
});

test('splits evidence on sentence and paragraph boundaries and covers every source codepoint', () => {
  const original = `${'甲'.repeat(160)}。${'😀乙'.repeat(180)}\n\nEnglish sentence!\n${'尾'.repeat(375)}`;
  const range = {
    source_id: 'chapter-7', document_id: 'doc-7', start: 12, end: 12 + Array.from(original).length,
    chapter_index: 6, text: original, extra: { retained: true }
  };
  const { promptRanges, catalog } = buildGenerationEvidence([range]);
  assert.equal(promptRanges.length, 1);
  assert.equal(promptRanges[0].source_id, 'chapter-7');
  assert.equal(promptRanges[0].document_id, 'doc-7');
  assert.deepEqual(promptRanges[0].extra, { retained: true });
  assert.match(promptRanges[0].text, /^\[E1\]/);
  assert.ok([...promptRanges[0].text.matchAll(/\[(E\d+)\]/g)].length > 1);
  const quotes = [...catalog.values()].map(({ quote, source_id }) => {
    assert.equal(source_id, 'chapter-7');
    assert.ok(Array.from(quote).length <= 350);
    return quote;
  });
  assert.equal(quotes.join(''), original);
});

test('resolves evidence IDs from the catalog and rejects out-of-scope evidence without fuzzy matching', () => {
  const { catalog } = buildGenerationEvidence([{ source_id: 'S1', text: '原文引用。另一句。' }]);
  const first = catalog.get('E1');
  const source = {
    name: 'candidate',
    citations: [
      'E1',
      { id: 'E1', source_id: 'forged-source', quote: '捏造引用' },
      { id: 'C2', evidence_id: 'E1', source_id: 'forged-source', quote: '也不能覆盖目录' },
      { id: 'C3', source_id: 'legacy-source', quote: '原文引用。' }
    ]
  };
  const resolved = resolveGenerationEvidence(source, catalog);
  assert.deepEqual(resolved.citations[0], { id: 'E1', source_id: first.source_id, quote: first.quote, source_offset: first.source_offset });
  assert.deepEqual(resolved.citations[1], { id: 'E1', source_id: first.source_id, quote: first.quote, source_offset: first.source_offset });
  assert.deepEqual(resolved.citations[2], { id: 'C2', evidence_id: 'E1', source_id: first.source_id, quote: first.quote, source_offset: first.source_offset });
  assert.deepEqual(resolved.citations[3], source.citations[3]);
  assert.deepEqual(source.citations[1], { id: 'E1', source_id: 'forged-source', quote: '捏造引用' });
  errorCode(() => resolveGenerationEvidence({ citations: [{ evidence_id: 'E999', source_id: 'S1', quote: '相似但不匹配' }] }, catalog), 'generation_citation_out_of_scope');
  errorCode(() => resolveGenerationEvidence({ citations: ['E999'] }, catalog), 'generation_citation_out_of_scope');
});

test('ignores prose object examples before a real candidate response', () => {
  assert.deepEqual(parseGenerationOutput('说明 {} 示例。结果 {"candidates":[{"name":"林遥"}]}'), { candidates: [{name:'林遥'}] });
});

test('parses generation output with instances key', () => {
  const result = parseGenerationOutput('{"instances":[{"name":"李雨璇"}]}');
  assert.deepEqual(result.candidates, [{ name: '李雨璇' }]);
});

test('compact JSON recovers missing character closing braces before citations without inventing fields',()=>{
  const card=name=>({character:{fixed:{name},temporary:{},variable:{memories:[{text:'保留标点 } 和 "citations" 字样',citation_ids:['E1']}]}},citations:['E1']});
  const data={candidates:[card('林甲'),card('林乙')]};
  const text=JSON.stringify(data);
  const broken=text.replaceAll('}},"citations"','},"citations"');
  assert.notEqual(broken,text);
  assert.deepEqual(parseGenerationOutput(broken),data);
  assert.deepEqual(parseGenerationOutput(text.replace('}},"citations"','},"citations"')),data);
  assert.throws(()=>parseGenerationOutput(broken.slice(0,broken.indexOf(',"citations"'))));
});
