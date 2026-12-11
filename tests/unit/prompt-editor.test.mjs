import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTextDiff, decodePromptDocument, encodePromptDocument } from '../../public/prompt-editor.mjs';

test('prompt import/export documents preserve scope and key and reject mismatches', () => {
  const exported=encodePromptDocument('story_assistant','archive_assistant_local','局部规则');
  assert.equal(decodePromptDocument(exported,{scope:'story_assistant',key:'archive_assistant_local',maxLength:12000}),'局部规则');
  assert.throws(()=>decodePromptDocument(exported,{scope:'global',key:'archive_assistant_local'}),/作用范围不匹配/u);
  assert.throws(()=>decodePromptDocument(exported,{scope:'story_assistant',key:'different'}),/类型或作用范围不匹配/u);
  assert.throws(()=>decodePromptDocument(encodePromptDocument('global','story','x'.repeat(6)),{scope:'global',key:'story',maxLength:5}),/1–5 字符/u);
  assert.throws(()=>decodePromptDocument('{bad json',{scope:'global',key:'story'}),/有效 JSON/u);
});

test('computeTextDiff compares default and custom overrides and formats diff lines', () => {
  const identical = computeTextDiff('行一\n行二', '行一\n行二');
  assert.match(identical, /无差异/u);

  const diff = computeTextDiff('第一行\n默认第二行\n第三行', '第一行\n覆盖第二行\n第三行');
  assert.match(diff, /---\s*系统默认值/u);
  assert.match(diff, /\+\+\+\s*当前自定义覆盖/u);
  assert.ok(diff.includes('- 默认第二行'));
  assert.ok(diff.includes('+ 覆盖第二行'));
});
