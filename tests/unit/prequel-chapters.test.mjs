import test from 'node:test';
import assert from 'node:assert/strict';
import { isChapterHeading, sliceDocumentChapters as split } from '../../server/services/document-chapter-migration.mjs';
import { readingPositionMap } from '../../server/services/document-chapter-reindex.mjs';

test('命名的前传、部号和卷题保留题记，每部可重新编号，末部独立标头',()=>{
  const rows=split(['书名与说明。','前传：旧钟 前言','甲','前传：旧钟 【第一卷 钟楼】','题记。','前传：旧钟 第一章 敲钟','乙',
    '前传：旧钟 第二章听雨','丙','第一部 前言','丁','第一部 第一章 寻人','戊','第二部 第1章 市集','己',
    '第三部 引子','庚','第三部 【第十卷 书店】','第三部 第一章 暮色','辛','第四部','','第一章 秋日','壬','第二章 深夜','癸'].join('\r\n'));
  assert.deepEqual(rows.map(c=>c.title),['卷首说明','前传：旧钟 前言','前传：旧钟 第一章 敲钟 【第一卷 钟楼】','前传：旧钟 第二章听雨',
    '第一部 前言','第一部 第一章 寻人','第二部 第1章 市集','第三部 引子','第三部 第一章 暮色 【第十卷 书店】','第四部 第一章 秋日','第四部 第二章 深夜']);
  assert.equal(rows.map(c=>c.text).join('').replace(/\s/gu,''),'书名与说明。甲题记。乙丙丁戊己庚辛壬癸');
  assert.ok(rows.every(c=>c.text.length>0));
  assert.deepEqual(split('前传:《西沉》 第1回 车站\n等车。\n第2部：第一章 雨\n候车。').map(c=>c.title),['前传:《西沉》 第1回 车站','第2部：第一章 雨']);
});
test('部号、卷名和正文中的章节引用不单独分章；原先无空格连续章名仍可识别',()=>{
  for(const line of ['前传：这里是一个简介。','第四部','第一部分','前传：归途 第三章讲的是走路','第一部 第八章说到这里。','第一部 【第六卷 列车】'])assert.equal(isChapterHeading(line),false,line);
  const rows=split('第一部分是提问。\n前传：书名 第二章讲的是湖水\n第一部\n这几个字写在封面上。\n第四十八章山谷\n水声。\n第四十九章新家\n灯亮。');
  assert.deepEqual(rows.map(c=>c.title),['全文','第四十八章山谷','第四十九章新家']);
  assert.match(rows[0].text,/第一部/);
});
test('阅读位置以原始行序映射重句、卷题、表情和章末，不猜测缺失文本',()=>{
  const raw='版权\n前传：海 前言\n归来。\n前传：海 【第一卷 山】\n题记。\n前传：海 第一章 看海\n归来。🪶山前有雾。\n第二部 第1章 归来\n归来。';
  const before=raw.replaceAll('\n',' '), next=split(raw);
  const locate=readingPositionMap(raw,[{text:before}],next);
  const pos=word=>Array.from(before.slice(0,before.indexOf(word))).length;
  assert.deepEqual(locate(0,pos('山前')),{chapter_index:2,offset:Array.from('题记。\n归来。🪶').length});
  assert.deepEqual(locate(0,pos('看海')),{chapter_index:2,offset:Array.from('题记。\n').length});
  assert.deepEqual(locate(0,Array.from(before).length),{chapter_index:3,offset:3});
  assert.deepEqual(locate(0,Array.from(before).length-3),{chapter_index:3,offset:0});
  assert.throws(()=>readingPositionMap(raw,[{text:'不在原文里的句子。'}],next),{code:'reslice_position_conflict'});
});
