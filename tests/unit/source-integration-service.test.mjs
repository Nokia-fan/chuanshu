import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteClient } from '../../server/storage/sqlite-client.mjs';
import { BlobStore } from '../../server/storage/blob-store.mjs';
import { DocumentService } from '../../server/services/document-service.mjs';
import { SourceIntegrationService } from '../../server/services/source-integration-service.mjs';

async function fixture(context) {
  const scratch = tmpdir();
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, 'source-integration-'));
  const db = new SqliteClient(path.join(root, 'db.sqlite'));
  context.after(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const blobs = new BlobStore(path.join(root, 'blobs'), root);
  const documents = new DocumentService({ db, blobs, tempDir: root });
  await db.run("INSERT INTO owners VALUES ('owner','','','now')");
  await db.run("INSERT INTO workspaces(id,owner_id,name,created_at,updated_at) VALUES ('work','owner','模拟','now','now')");
  const { document } = await documents.importText('owner', 'work', {
    title: '模拟原书', text: '第一章 春\n🌱风起风落\n\n未选段落\n\n再起风\n第二章 夏\n雨落\n第三章 秋\n风停'
  });
  const payload = { workspace_id: 'work', document_id: document.id, source_revision: document.source_revision };
  const service = new SourceIntegrationService({ db, documents });
  const read = async id => {
    const rows = await db.all('SELECT id FROM chapters WHERE document_id=? ORDER BY chapter_index', [id]);
    return Promise.all(rows.map(async row => (await documents.getChapterText('owner', row.id)).text));
  };
  return { db, payload, service, read };
}

test('整合按原书顺序去重，确认后独立导入，重试复用且原书保持不变', async context => {
  const { db, payload, service, read } = await fixture(context);
  const input = { ...payload, chapter_indices: [2, 0, 0] };
  const preview = await service.preview('owner', input);
  assert.equal(preview.chapter_count, 2);
  assert.equal(preview.segment_count, 4);
  assert.equal((await db.all('SELECT id FROM documents')).length, 1);
  const confirmed = { ...input, preview_id: preview.preview_id };
  const result = await service.apply('owner', confirmed);
  assert.notEqual(result.document.id, input.document_id);
  assert.equal((await service.apply('owner', confirmed)).document.id, result.document.id);
  assert.deepEqual(await read(result.document.id), ['🌱风起风落\n未选段落\n再起风', '风停']);
  assert.deepEqual(await read(input.document_id), ['🌱风起风落\n未选段落\n再起风', '雨落', '风停']);
});

test('正则取整段并限于所选章节，持久化码点区间，不夹带近邻段落', async context => {
  const { db, payload, service, read } = await fixture(context);
  const input = { ...payload, pattern: '风' };
  assert.equal((await service.preview('owner', input)).chapter_count, 2);
  input.chapter_indices = [0, 1];
  const preview = await service.preview('owner', input);
  assert.deepEqual(preview.samples.map(sample => sample.text), ['🌱风起风落', '再起风']);
  const { document } = await service.apply('owner', { ...input, preview_id: preview.preview_id });
  assert.deepEqual(await read(document.id), ['🌱风起风落\n再起风']);
  const stored = await db.get('SELECT metadata_json FROM documents WHERE id=?', [document.id]);
  const provenance = JSON.parse(stored.metadata_json).source_integration;
  assert.equal(provenance.document_id, input.document_id);
  assert.equal(provenance.source_revision, input.source_revision);
  assert.deepEqual(provenance.segments.map(({ start, end }) => [start, end]), [[0, 5], [11, 14]]);
  assert.doesNotMatch(stored.metadata_json, /未选段落/);
});

test('失效版本、越权、无效选择、危险正则、篡改及未预览请求均拒绝', async context => {
  const { db, payload, service } = await fixture(context);
  const input = { ...payload, chapter_indices: [0] };
  await assert.rejects(service.preview('other', input), { status: 404 });
  await assert.rejects(service.preview('owner', { ...input, workspace_id: 'other' }), { status: 404 });
  await assert.rejects(service.preview('owner', payload), { status: 400 });
  await assert.rejects(service.preview('owner', { ...input, chapter_indices: [7] }), { status: 400 });
  await assert.rejects(service.preview('owner', { ...input, pattern: '(a+)+' }), { code: 'source_regex_invalid' });
  await assert.rejects(service.preview('owner', { ...input, pattern: '无匹配' }), { status: 422 });
  await assert.rejects(service.apply('owner', input), { status: 400 });
  const { preview_id } = await service.preview('owner', input);
  await assert.rejects(service.apply('owner', { ...input, preview_id, title: '篡改' }), { code: 'preview_changed' });
  await db.run("UPDATE documents SET source_revision='changed' WHERE id=?", [input.document_id]);
  await assert.rejects(service.apply('owner', { ...input, preview_id }), { code: 'source_revision_changed' });
  assert.equal((await db.all('SELECT id FROM documents')).length, 1);
});

test('导入事务再次校验源版本，同名同内容的其它作品不会被复用或改写', async context => {
  const { db, payload, service } = await fixture(context);
  const input = { ...payload, chapter_indices: [2], title: '模拟整合' };
  const { preview_id } = await service.preview('owner', input);
  const existing = await service.documents.importText('owner', 'work', { text: '第三章 秋\n\n风停', title: input.title });
  await assert.rejects(service.apply('owner', { ...input, preview_id }), { code: 'integration_title_conflict' });
  const stored = await db.get('SELECT metadata_json FROM documents WHERE id=?', [existing.document.id]);
  assert.equal(stored.metadata_json, existing.document.metadata_json);
  const changed = { ...input, title: '新标题' };
  const preview = await service.preview('owner', changed);
  const commit = db.atomicBatch.bind(db);
  db.atomicBatch = async request => {
    await db.run("UPDATE documents SET source_revision='changed' WHERE id=?", [input.document_id]);
    return commit(request);
  };
  await assert.rejects(service.apply('owner', { ...changed, preview_id: preview.preview_id }), { code: 'source_revision_changed' });
  assert.equal((await db.all('SELECT id FROM documents')).length, 2);
});

test('正则前后码点独立扩展、完整段落去重、限制章节并冻结预览', async context => {
  const {payload,service,read} = await fixture(context);
  const input = {...payload,pattern:'未选',chapter_indices:[0]};
  const preview = async (left_chars,right_chars) => service.preview('owner',{...input,left_chars,right_chars});
  assert.deepEqual((await preview(10,0)).samples.map(s=>s.text),['🌱风起风落','未选段落']);
  assert.deepEqual((await preview(0,10)).samples.map(s=>s.text),['未选段落','再起风']);
  const plan = await service.preview('owner',{...input,pattern:'风',left_chars:50,right_chars:50});
  assert.equal(plan.segment_count,3);
  await assert.rejects(service.apply('owner',{...input,pattern:'风',left_chars:49,right_chars:50,preview_id:plan.preview_id}),{code:'preview_changed'});
  const result = await service.apply('owner',{...input,pattern:'风',left_chars:50,right_chars:50,preview_id:plan.preview_id});
  assert.deepEqual(await read(result.document.id),['🌱风起风落\n未选段落\n再起风']);
});
test('精确模式按 Unicode 码点裁剪，命中居中，重叠结果只导入一次',async t=>{
 const {payload,service,read}=await fixture(t);
 const input={...payload,context_mode:'exact',chapter_indices:[0],pattern:'风',left_chars:1,right_chars:1};
 const plan=await service.preview('owner',input);
 assert.equal(plan.hit_count,3);
 assert.deepEqual(plan.samples.map(s=>s.text),['🌱风起','起风落','起风']);
 assert.equal(plan.samples[0].match,'风');
 const zero=await service.preview('owner',{...input,left_chars:0,right_chars:0});
 assert.deepEqual(zero.samples.map(s=>s.text),['风','风','风']);
 const x=await service.apply('owner',{...input,preview_id:plan.preview_id});
 assert.deepEqual(await read(x.document.id),['🌱风起风落\n起风']);
});
