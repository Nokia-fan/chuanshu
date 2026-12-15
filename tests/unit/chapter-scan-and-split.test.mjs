import test from 'node:test';
import assert from 'node:assert/strict';
import {findRegexRanges,findKeywordRanges,textView} from '../../shared/domain/source-text.mjs';
import {sliceDocumentChapters} from '../../server/services/document-chapter-migration.mjs';
import { LibraryService } from '../../server/services/library-service.mjs';
import {createHash} from 'node:crypto';

test('zero-width regex advances across surrogate pairs and range offsets stay in codepoints',()=>{
  const s='𠮷😀甲。乙𠮷甲！';
  const view=textView(s);
  for (let i=0;i<=8;i++) {
    assert.equal(view.point(view.unit(i)),i);
    assert.equal(view.slice(0,i),Array.from(s).slice(0,i).join(''));
  }
  const options={left_chars:0,right_chars:0,align_mode:'sentence'};
  const a=findRegexRanges(s,['甲|x*'],options);
  assert.deepEqual(a.hits.map(h=>h.hit_start),[2,6]);
  assert.equal(a.merged_ranges[0].text,s);
  assert.equal(findKeywordRanges('😀甲'.repeat(5000),['甲']).merged_ranges[0].hits_count,5000);
});

test('publisher separators, volume prefixes, joined names and nested chapters',()=>{
  const chapters=sliceDocumentChapters('------------\n正文\n------------\n第一章，开篇\n甲\n------------\n第二章连写\n乙\n------------\n第三张，误印\n丙\n第二卷 成长 第1196章 初遇\n丁\n第5章 暗手\n文中故事\n第1197章相见\n戊');
  assert.equal(chapters.length,5);
  assert.equal(chapters[0].text,'甲');
  assert.match(chapters[3].text,/第5章 暗手/);
  assert.equal(chapters.at(-1).text,'戊');
  assert.equal(sliceDocumentChapters('第一章，开端\n正文\n第三章讲的是另一回事。\n尾句').length,1);
});

test('scoped preview only strips duplicate payload on explicit request and falls back on corrupt chunks',async()=>{
  const text='😀甲，甲。';
  const row={id:'c',chapter_index:0,source_revision:'r',title:'第一章',codepoint_length:5,text_hash:createHash('sha256').update(text).digest('hex')};
  const library=new LibraryService({db:{all:async sql=>sql.includes('group_concat')?[{chapter_index:0,body:'stale'}]:[row]},blobs:{get:async()=>Buffer.from(text)}});
  library.getDocument=async()=>({id:'d',source_revision:'r'});
  const req={document_id:'d',keyword_spec:{patterns:['甲']}};
  const full=await library.previewSourceScope('u',req);
  const compact=await library.previewSourceScope('u',{...req,compact_preview:true});
  assert.equal(full.hits.length,2);
  assert.equal(full.ranges[0].text,text);
  assert.equal(compact.raw_hit_count,2);
  assert.equal(compact.unique_hit_count,2);
  assert.equal(compact.ranges[0].text,text);
  assert.equal(compact.batches[0].ranges,undefined);
  assert.equal(compact.ranges[0].hits,undefined);
  const search=await library.searchDocument('u','d','甲');
  assert.deepEqual(search.hits.map(x=>x.start),[1,3]);
  assert.equal(search.hits[0].document_revision,'r');
});
import {createRuntime} from '../../server.mjs';
import {mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {config} from '../../server/config.mjs';

test('same workspace accepts a replacement and preserves old chapter IDs and original bytes on reindex',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'reindex-'));
  const runtime=await createRuntime({...config,dataDir,port:0,databasePath:path.join(dataDir,'test.sqlite'),blobDir:path.join(dataDir,'blobs'),tempDir:path.join(dataDir,'tmp'),secretKeyPath:path.join(dataDir,'secret.key')});
  t.after(async()=>{await runtime.db.close();});
  const {library,documents,ownerId,db}=runtime;
  const w=await library.createWorkspace(ownerId,{name:'补录'});
  const first=await documents.importText(ownerId,w.id,{title:'测试',text:'第一章，初始\n首段'});
  const second=await documents.importText(ownerId,w.id,{title:'测试',text:'第一章，初始\n首段\n第二章，补录\n新段'});
  assert.equal(second.document.id,first.document.id);
  assert.equal(second.chapter_count,2);
  const revised=await documents.reindexChapters(ownerId,w.id,second.document.id,second.document.source_revision);
  assert.equal(revised.document.byte_hash,second.document.byte_hash);
  assert.notEqual(revised.document.source_revision,second.document.source_revision);
  const again=await documents.reindexChapters(ownerId,w.id,second.document.id,revised.document.source_revision);
  assert.ok(again.reused);
  assert.equal((await library.listDocuments(ownerId,w.id)).length,1);
  assert.equal((await db.get('SELECT count(*) n FROM chapters WHERE document_id=?',[second.document.id])).n,5);
  assert.equal((await runtime.queries.retrieve(ownerId,w.id,'首段')).length,1);
  const pinned=await runtime.queries.retrieve(ownerId,w.id,'首段',first.document.id,8,first.document.source_revision);
  assert.equal(pinned.length,1);
  assert.equal(pinned[0].document_revision,first.document.source_revision);
});test('多卷下载序号与连续正文章号分离，提要保留，断号不猜',()=>{
 const text='《测试》\n作者：测试\nhttps://www.biliwenku.com\n=====\n第一卷\n=====\n第2章 1 出发\n甲\n第3章 2 归家\n乙\n=====\n第二卷\n=====\n第8章 ～前情提要～\n提要内容\n第9章 3 重逢\n丙';
 const list=sliceDocumentChapters(text);
 assert.deepEqual(list.map(c=>c.title),['第一卷 第1章 出发','第一卷 第2章 归家','第二卷 前情提要','第二卷 第3章 重逢']);
 assert.deepEqual(list.map(c=>c.text),['甲','乙','提要内容','丙']);
 assert.equal(sliceDocumentChapters(text.replace('3 重逢','5 重逢')).at(-1).title,'第9章 5 重逢');
});
