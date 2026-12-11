import test from 'node:test';
import assert from 'node:assert/strict';
import { shiftSourcePosition, paragraphOffsets, buildSourceWindow, countSourceParagraphs, DEFAULT_SOURCE_WINDOW_CHARS } from '../../shared/domain/source-window.mjs';
import { codepointLength } from '../../shared/domain/source-text.mjs';
import { buildPrefetchQueue } from '../../server/services/story-prefetch-service.mjs';
import { createHash } from 'node:crypto';

test('relative original text shifts cross chapter boundaries without splitting Unicode or creating blank paragraphs',async()=>{
  const texts=['甲😀\n\n  乙\n丙','丁𠮷\n戊'];
  const chapters=texts.map((text,chapter_index)=>({chapter_index,codepoint_length:Array.from(text).length}));
  const move=(chapter_index,start,unit,delta)=>shiftSourcePosition(chapters,{chapter_index,start},unit,delta,c=>texts[c.chapter_index]);
  assert.deepEqual(paragraphOffsets(texts[0]),[0,6,8]);
  assert.deepEqual(await move(0,0,'paragraphs',2),{chapter_index:0,start:8,limited:false});
  assert.deepEqual(await move(0,0,'paragraphs',3),{chapter_index:1,start:0,limited:false});
  assert.deepEqual(await move(1,0,'paragraphs',-2),{chapter_index:0,start:6,limited:false});
  assert.deepEqual(await move(0,0,'codepoints',10),{chapter_index:1,start:1,limited:false});
  assert.deepEqual(await move(1,1,'codepoints',-9),{chapter_index:0,start:1,limited:false});
  assert.deepEqual(await move(0,0,'codepoints',-1),{chapter_index:0,start:0,limited:true});
  assert.deepEqual(await move(0,0,'paragraphs',90),{chapter_index:1,start:3,limited:true});
});

const sha = (value) => createHash('sha256').update(value).digest('hex');

test('roleplay source windows target about 1,200 codepoints and stop at nearby paragraph boundaries', () => {
  const text = ['甲'.repeat(400), '乙'.repeat(400), '丙'.repeat(400)].join('\n\n');
  const chapter = { id: 'chapter-1', chapter_index: 0, title: '第一章', text, text_hash: sha(text), codepoint_length: codepointLength(text) };
  const document = { id: 'doc-1', source_revision: 'rev-1', normalizer_version: 'v1' };
  const live = buildSourceWindow({ chapter, document, advanceChars: DEFAULT_SOURCE_WINDOW_CHARS });

  assert.equal(live.paragraph_count, 3);
  assert.equal(live.char_count, codepointLength(live.text));
  assert.equal(live.text, text);
  assert.equal(live.consumption_range.end, live.char_count);
  assert.ok(Math.abs(live.char_count - DEFAULT_SOURCE_WINDOW_CHARS) <= 240);
  assert.equal(countSourceParagraphs(live.text), 3);
});

test('live turn and background prefetch build the identical paragraph-aware window', () => {
  const text = ['甲'.repeat(400), '乙'.repeat(400), '丙'.repeat(400), '丁'.repeat(400)].join('\n\n');
  const chapter = { id: 'chapter-1', chapter_index: 0, title: '第一章', text, text_hash: sha(text), codepoint_length: codepointLength(text) };
  const document = { id: 'doc-1', source_revision: 'rev-1', normalizer_version: 'v1' };
  const live = buildSourceWindow({ chapter, document, advanceChars: DEFAULT_SOURCE_WINDOW_CHARS });
  const prefetch = buildPrefetchQueue({
    document,
    chapters: [chapter],
    chapterIndex: 0,
    sourceCursor: 0,
    lookaheadRounds: 0,
    advanceChars: DEFAULT_SOURCE_WINDOW_CHARS
  }).current_window;

  assert.equal(prefetch.window_id, live.window_id);
  assert.deepEqual(prefetch.consumption_range, live.consumption_range);
  assert.equal(prefetch.text, live.text);
  assert.equal(prefetch.paragraph_count, live.paragraph_count);
});

test('sentence fallback preserves emoji and uses Unicode codepoint offsets', () => {
  const text = '甲'.repeat(1198) + '😀。' + '乙'.repeat(1800);
  const chapter = { id: 'chapter-emoji', chapter_index: 0, title: '长段', text, text_hash: sha(text) };
  const document = { id: 'doc-1', source_revision: 'rev-1', normalizer_version: 'v1' };
  const window = buildSourceWindow({ chapter, document, advanceChars: DEFAULT_SOURCE_WINDOW_CHARS });

  assert.equal(window.char_count, 1200);
  assert.equal(window.consumption_range.end, 1200);
  assert.equal(codepointLength(window.text), 1200);
  assert.ok(window.text.endsWith('😀。'));
});

test('paragraph step mode advances exactly the requested number of paragraphs', () => {
  const paragraphs = [
    '第一段：林遥推开客栈的木门，风雪立刻呼啸着卷了进来。',
    '第二段：店小二缩在柜台后打着瞌睡，被冷风一激猛地惊醒。',
    '第三段：角落里的黑衣剑客缓缓抬起头，目光落在林遥腰间的玉佩上。'
  ];
  const text = paragraphs.join('\n\n');
  const chapter = { id: 'chapter-p', chapter_index: 0, title: '客栈风雪', text, text_hash: sha(text), codepoint_length: codepointLength(text) };
  const document = { id: 'doc-1', source_revision: 'rev-1', normalizer_version: 'v1' };

  // Step 1: 1 paragraph
  const win1 = buildSourceWindow({ chapter, document, start: 0, stepMode: 'paragraphs', advanceParagraphs: 1 });
  assert.ok(win1);
  assert.equal(win1.step_mode, 'paragraphs');
  assert.ok(win1.text.startsWith(paragraphs[0]));
  assert.ok(win1.text.includes('\n'));

  // Step 2: next paragraph from win1.consumption_range.end
  const win2 = buildSourceWindow({ chapter, document, start: win1.consumption_range.end, stepMode: 'paragraphs', advanceParagraphs: 1 });
  assert.ok(win2);
  assert.ok(win2.text.startsWith(paragraphs[1]));

  // Step 3: next paragraph
  const win3 = buildSourceWindow({ chapter, document, start: win2.consumption_range.end, stepMode: 'paragraphs', advanceParagraphs: 1 });
  assert.ok(win3);
  assert.ok(win3.text.startsWith(paragraphs[2]));
  assert.equal(win3.consumption_range.end, codepointLength(text));

  // Multi-paragraph step: 2 paragraphs at once
  const winMulti = buildSourceWindow({ chapter, document, start: 0, stepMode: 'paragraphs', advanceParagraphs: 2 });
  assert.ok(winMulti);
  assert.equal(winMulti.consumption_range.end, win2.consumption_range.end);
});

test('custom char step size advances by code points with sentence/paragraph snapping', () => {
  const p1 = '甲'.repeat(400) + '。';
  const p2 = '乙'.repeat(400) + '！';
  const text = `${p1}\n\n${p2}`;
  const chapter = { id: 'chapter-c', chapter_index: 0, title: '字数步长', text, text_hash: sha(text), codepoint_length: codepointLength(text) };
  const document = { id: 'doc-1', source_revision: 'rev-1', normalizer_version: 'v1' };

  // Custom step size 400
  const win = buildSourceWindow({ chapter, document, start: 0, stepMode: 'chars', advanceChars: 400 });
  assert.ok(win);
  assert.equal(win.step_mode, 'chars');
  assert.ok(win.char_count >= 400);
});

