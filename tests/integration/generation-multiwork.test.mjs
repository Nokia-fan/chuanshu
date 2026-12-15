import test from 'node:test';
import assert from 'node:assert/strict';
import {coverageFixture,autoReply,sourceText} from '../browser/fixtures/coverage-runtime.mjs';

const pin=(book,indices=[])=>({document_id:book.id,document_revision:book.source_revision,selected_chapter_indices:indices});
const textOf=ranges=>ranges.map(row=>row.text).join('');
async function fixture(t) {
  const ctx=await coverageFixture({story:true,text:'第1章 相遇\n阿青在湖边遇见白鹭🐦。\n第2章 出发\n阿青买了雨伞。\n第3章 归来\n阿青拿着红信封。'});
  t.after(ctx.cleanup);
  const {runtime:r,ws,owner}=ctx;
  const add=async (title,text,space=ws)=>(await r.documents.importText(owner,space.id,{title,text})).document;
  const b=await add('海边小记','第1章 相遇\n阿青在海边发现贝壳🪸。\n第2章 出发\n阿青和阿卓出发。\n第3章 归来\n阿青买了蓝信封。');
  const c=await add('空山','第1章 相遇\n一直没有人来。\n第2章 出发\n无人。');
  return {...ctx,a:ctx.document,b,c,add};
}

test('选同章号仍各按书取文，正则只命中一部分时保留空书统计，没勾选回到当前书',async t=>{
  const {api,scope,a,b,c,calls}=await fixture(t);
  const preview=body=>api('source-scopes/preview',{...scope,...body,compact_preview:true});
  const mix=await preview({source_books:[pin(b,[0,2]),pin(a,[0]),pin(c)]});
  assert.deepEqual(mix.source_books.map(x=>[x.title,x.unique_hit_count]),[['海边小记',2],['雨中的白鹭',1],['空山',0]]);
  assert.deepEqual(mix.ranges.map(x=>[x.document_id,x.chapter_index]),[[b.id,0],[b.id,2],[a.id,0]]);
  assert.equal(mix.total_chars,Array.from(textOf(mix.ranges)).length);
  assert.equal(mix.total_chars,mix.source_books.reduce((n,i)=>n+i.total_chars,0));
  assert.deepEqual(mix.selected_chapter_indices,[0]);
  assert.equal(mix.unique_hit_count,3);
  assert.equal(mix.merged_range_count,3);
  const manual=await preview({source_books:[pin(a,[1]),pin(b,[1])],keyword_spec:{patterns:[]}});
  assert.deepEqual(manual.ranges.map(r=>r.text),['阿青买了雨伞。','阿青和阿卓出发。']);
  const clips=await preview({source_books:[pin(a,[0]),pin(b,[0])],keyword_spec:{patterns:['[湖海]边'],left_chars:1,right_chars:2}});
  assert.deepEqual(clips.ranges.map(r=>r.text),['在湖边遇见','在海边发现']);
  const one=await preview({source_books:[]});
  assert.deepEqual(one.ranges.map(r=>r.document_id),[a.id,a.id,a.id]);
  const bOnly=await preview({source_books:[pin(b)]});
  assert.deepEqual(bOnly.ranges.map(r=>r.document_id),[b.id,b.id,b.id]);
  await api('source-scopes/preview',{...scope,source_books:[pin(c)]},422);
  await api('source-scopes/preview',{...scope,source_books:[pin(a),pin(b)],keyword_spec:{patterns:['(']}},422);
  assert.equal(calls.length,0);
});

test('跨书合成一个 HTTP 提示，只送原文，全覆盖，重生成沿用固定范围且不移动当前存档',async t=>{
  const {generate,api,scope,a,b,c,session,calls,owner,runtime:r}=await fixture(t);
  const source_books=[pin(a,[0]),pin(b,[0]),pin(c)];
  const p=await api('source-scopes/preview',{...scope,source_books});
  const job=await generate({source_books,story_id:session.id});
  assert.equal(job.status,'ready',JSON.stringify(job.error));
  assert.equal(calls.length,1);
  assert.equal(job.result.candidate_ids.length,1);
  assert.equal(job.result.source_coverage.coverage_ratio,1);
  assert.equal(job.result.source_coverage.covered_chars,p.total_chars);
  const input=p.ranges.map(({text})=>({text}));
  assert.deepEqual(calls[0].payload.source_ranges,input);
  assert.doesNotMatch(JSON.stringify(calls[0].payload),/document_id|source_books|chapter_|海边小记|空山|雨伞|红信封/);
  const card=await api('candidates/'+job.result.candidate_ids[0]);
  assert.equal(card.document_id,a.id);
  assert.deepEqual(card.data.source.source_books,p.source_books);
  assert.deepEqual(card.data.source.ranges.map(r=>r.document_id),[a.id,b.id]);
  const again=await generate({profile_policy:'refresh_existing',regenerate_candidate_id:card.id,base_data_hash:card.data_hash,
    story_id:session.id,source_books:[pin(a,[2])],keyword_spec:{patterns:['红信封']}});
  assert.equal(again.status,'ready',JSON.stringify(again.error));
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1].payload.source_ranges,input);
  const after=await r.stories.get(owner,session.id);
  assert.equal(after.revision,session.revision);
  assert.equal(after.document_id,a.id);
  assert.deepEqual(after.state.cursor,session.state.cursor);
  const single=await generate({source_books:[pin(b,[1])],story_id:session.id});
  assert.equal(single.status,'ready');
  assert.deepEqual(calls[2].payload.source_ranges,[{text:'阿青和阿卓出发。'}]);
});

test('拒绝跨工作区、错版本、越界、重复，队列执行前再次核对其他书版本',async t=>{
  const {api,scope,a,b,c,calls,add,owner,runtime:r}=await fixture(t);
  const other=await r.library.createWorkspace(owner,{name:'隔离域'});
  const d=await add('另一本','第1章 陌路\n阿青另有所指。\n第2章 再见\n往事。',other);
  for(const [source_books,status] of [
    [[pin(a),pin(d)],409], [[pin(a),pin(b),pin(b)],400], [[pin(a),pin(c,[50])],404],
    [[pin(b,[-1])],400], [[pin(a),{...pin(b),document_revision:'old'}],409]
  ]) {
    await api('source-scopes/preview',{...scope,source_books},status);
    await api('generation-jobs',{...scope,source_books,profile_policy:'complete'},status);
  }
  const base=r.generation || r.generations;
  assert.ok(base);
  const saved=r.jobs.enqueue.bind(r.jobs);
  let frozen;
  r.jobs.enqueue=async(owner,kind,lane,nonce,request)=>{frozen=request;return {id:'isolated-record',status:'queued'};};
  try {
    await base.enqueue(owner,{...scope,source_books:[{document_id:b.id}],profile_policy:'complete',target_names:['阿青']});
  } finally {r.jobs.enqueue=saved;}
  assert.equal(frozen.scope.source_books[0].document_revision,b.source_revision);
  await r.db.run('UPDATE documents SET source_revision=? WHERE id=?',['changed',b.id]);
  await assert.rejects(()=>r.library.previewSourceScope(owner,frozen.scope),{code:'source_revision_changed'});
  assert.equal(calls.length,0);
});

test('跨作品超出上下文时分批提取合并，覆盖末本最后一行',async t=>{
  const ctx=await coverageFixture({respond:autoReply});
  t.after(ctx.cleanup);
  const {runtime:r,document:a,ws,owner,calls}=ctx;
  const {document:b}=await r.documents.importText(owner,ws.id,{title:'第二部',text:sourceText([4200,4250,4310])+'阿青终于到达北海。'});
  const source_books=[pin(a),pin(b)];
  const preview=await ctx.api('source-scopes/preview',{...ctx.scope,source_books,compact_preview:true});
  const job=await ctx.generate({source_books,context_window:8192});
  assert.equal(job.status,'ready',JSON.stringify(job.error));
  assert.equal(job.result.source_coverage.covered_chars,preview.total_chars);
  const reads=calls.filter(c=>c.payload.task==='extract_character_evidence');
  assert.ok(reads.length>1);
  const text=reads.map(({payload})=>textOf(payload.source_ranges)).join('');
  assert.equal(text,textOf(preview.ranges));
  assert.ok(text.endsWith('阿青终于到达北海。'));
  assert.equal(calls.filter(c=>c.payload.task==='complete_character_instances').length,1);
});