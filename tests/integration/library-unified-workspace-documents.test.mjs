import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';

test('Unified Document Library: cross-workspace attachment, deduplication, and owner isolation', async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime, owner = r.ownerId;

  // 1. 创建两个独立工作区 A 与 B
  const wsA = await r.library.createWorkspace(owner, { name: '工作区A' });
  const wsB = await r.library.createWorkspace(owner, { name: '工作区B' });

  // 2. 在工作区 A 导入作品
  const sampleText = '第1章 穿书启程\n天光乍破，云卷云舒。\n\n第2章 遇仙记\n山重水复，柳暗花明。';
  const importedA = await r.documents.importText(owner, wsA.id, {
    title: '穿书统一库演练',
    text: sampleText
  });
  const docId = importedA.document.id;
  assert.ok(docId);

  // 记录此时数据库文档和章节行数
  const docCountBefore = (await r.db.get('SELECT COUNT(*) AS c FROM documents')).c;
  const chapterCountBefore = (await r.db.get('SELECT COUNT(*) AS c FROM chapters WHERE document_id=?', [docId])).c;
  assert.ok(chapterCountBefore >= 2);

  // 3. 验证未关联前：全部作品可见，但工作区 B 列表中不可见
  const allDocsBefore = await r.library.listDocuments(owner, '');
  assert.equal(allDocsBefore.length, 1);
  assert.equal(allDocsBefore[0].id, docId);
  assert.equal(allDocsBefore[0].workspace_count, 1);
  assert.deepEqual(allDocsBefore[0].workspace_ids, [wsA.id]);

  const bDocsBefore = await r.library.listDocuments(owner, wsB.id);
  assert.equal(bDocsBefore.length, 0);

  // 4. 将作品关联到工作区 B
  const attached = await r.library.attachDocument(owner, wsB.id, docId);
  assert.equal(attached.document_id, docId);
  assert.equal(attached.workspace_id, wsB.id);

  // 验证：document_id 相同，documents 和 chapters 行数绝不增加
  const docCountAfter = (await r.db.get('SELECT COUNT(*) AS c FROM documents')).c;
  const chapterCountAfter = (await r.db.get('SELECT COUNT(*) AS c FROM chapters WHERE document_id=?', [docId])).c;
  assert.equal(docCountAfter, docCountBefore);
  assert.equal(chapterCountAfter, chapterCountBefore);

  // 验证：在工作区 B 可见，且全部作品列表中显示关联 2 个工作区
  const bDocsAfter = await r.library.listDocuments(owner, wsB.id);
  assert.equal(bDocsAfter.length, 1);
  assert.equal(bDocsAfter[0].id, docId);

  const allDocsAfter = await r.library.listDocuments(owner, '');
  assert.equal(allDocsAfter.length, 1);
  assert.equal(allDocsAfter[0].workspace_count, 2);
  assert.ok(allDocsAfter[0].workspace_ids.includes(wsA.id));
  assert.ok(allDocsAfter[0].workspace_ids.includes(wsB.id));

  // 5. 在工作区 A 创建故事，在工作区 B 验证章节读取
  const storyA = await r.stories.create(owner, {
    workspace_id: wsA.id,
    document_id: docId,
    start_chapter_index: 0,
    characters: []
  });
  assert.ok(storyA.id);

  const chaptersInB = await r.library.listChapters(owner, docId);
  assert.equal(chaptersInB.items.length, chapterCountAfter);

  // 6. 从工作区 A 移出该作品关联
  await r.library.detachDocument(owner, wsA.id, docId);

  // 验证：工作区 A 中不可见，工作区 B 中依然可见且章节可读
  const aDocsAfterDetach = await r.library.listDocuments(owner, wsA.id);
  assert.equal(aDocsAfterDetach.length, 0);

  const bDocsAfterDetach = await r.library.listDocuments(owner, wsB.id);
  assert.equal(bDocsAfterDetach.length, 1);
  assert.equal(bDocsAfterDetach[0].id, docId);

  // 验证：已有故事不受移出关联影响
  const loadedStoryA = await r.stories.get(owner, storyA.id);
  assert.equal(loadedStoryA.document_id, docId);

  // 7. 跨 owner 隔离保护
  const otherOwner = 'other-user-' + Date.now();
  await assert.rejects(
    async () => r.library.getDocument(otherOwner, docId),
    (err) => err.code === 'document_not_found' || err.statusCode === 404
  );
  await assert.rejects(
    async () => r.library.attachDocument(otherOwner, wsB.id, docId),
    (err) => err.code === 'workspace_not_found' || err.code === 'document_not_found'
  );
  const otherDocs = await r.library.listDocuments(otherOwner, '');
  assert.equal(otherDocs.length, 0);

  // 8. 重复导入相同文件哈希与标题时自动复用，不重复创建作品
  const reimported = await r.documents.importText(owner, wsB.id, {
    title: '穿书统一库演练',
    text: sampleText
  });
  assert.equal(reimported.document.id, docId);
  assert.equal(reimported.reused, true);
  const finalDocCount = (await r.db.get('SELECT COUNT(*) AS c FROM documents')).c;
  assert.equal(finalDocCount, docCountBefore);
});
