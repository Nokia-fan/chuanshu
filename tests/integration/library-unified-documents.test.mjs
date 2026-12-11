import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('unified document library: cross-workspace attachment, deduplication, detach without deletion, owner isolation', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-unified-docs-'));
  const runtimeConfig = {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'chuanshu.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 1024 * 1024, maxUrlRedirects: 2, urlTimeoutMs: 3000,
  };
  const runtime = await createRuntime(runtimeConfig);
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
    await runtime.db.checkpoint().catch(() => {});
    await runtime.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call(route, { method = 'GET', body, origin = base } = {}) {
    const headers = { origin };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    return { response, payload };
  }

  // 1. Create Workspaces A and B for owner
  const resWsA = await call('/api/v1/workspaces', { method: 'POST', body: { name: '工作区A' } });
  assert.equal(resWsA.response.status, 201);
  const wsA = resWsA.payload;

  const resWsB = await call('/api/v1/workspaces', { method: 'POST', body: { name: '工作区B' } });
  assert.equal(resWsB.response.status, 201);
  const wsB = resWsB.payload;

  // 2. Import document into Workspace A
  const textContent = '第1章 初入书境\n风吹竹林，落叶萧萧。\n\n第2章 奇门遁甲\n残棋未尽，石阶有声。';
  const importRes = await call('/api/v1/documents/imports', {
    method: 'POST',
    body: {
      workspace_id: wsA.id,
      title: '奇门穿书录',
      source: 'test-fixture',
      text: textContent
    }
  });
  assert.equal(importRes.response.status, 201);
  const doc = importRes.payload.document;
  assert.ok(doc?.id);

  // 3. Verify visibility: Visible in Workspace A, NOT in Workspace B, Visible in All Documents
  const listWsA = await call(`/api/v1/documents?workspace_id=${encodeURIComponent(wsA.id)}`);
  assert.equal(listWsA.response.status, 200);
  assert.equal(listWsA.payload.length, 1);
  assert.equal(listWsA.payload[0].id, doc.id);
  assert.equal(listWsA.payload[0].workspace_count, 1);
  assert.deepEqual(listWsA.payload[0].workspace_ids, [wsA.id]);

  const listWsBBefore = await call(`/api/v1/documents?workspace_id=${encodeURIComponent(wsB.id)}`);
  assert.equal(listWsBBefore.response.status, 200);
  assert.equal(listWsBBefore.payload.length, 0);

  const listAllBefore = await call('/api/v1/documents');
  assert.equal(listAllBefore.response.status, 200);
  assert.equal(listAllBefore.payload.length, 1);
  assert.equal(listAllBefore.payload[0].id, doc.id);
  assert.equal(listAllBefore.payload[0].workspace_count, 1);
  assert.deepEqual(listAllBefore.payload[0].workspace_ids, [wsA.id]);

  // 4. Attach document to Workspace B
  const docCountBefore = (await runtime.db.get('SELECT COUNT(*) AS count FROM documents')).count;
  const chapterCountBefore = (await runtime.db.get('SELECT COUNT(*) AS count FROM chapters')).count;

  const attachRes = await call(`/api/v1/workspaces/${encodeURIComponent(wsB.id)}/documents`, {
    method: 'POST',
    body: { document_id: doc.id }
  });
  assert.equal(attachRes.response.status, 201);
  assert.equal(attachRes.payload.document_id, doc.id);
  assert.equal(attachRes.payload.workspace_id, wsB.id);

  // Check that documents and chapters row counts did not increase (no duplication)
  const docCountAfter = (await runtime.db.get('SELECT COUNT(*) AS count FROM documents')).count;
  const chapterCountAfter = (await runtime.db.get('SELECT COUNT(*) AS count FROM chapters')).count;
  assert.equal(docCountAfter, docCountBefore, 'Documents count must not increase on attachment');
  assert.equal(chapterCountAfter, chapterCountBefore, 'Chapters count must not increase on attachment');

  // Verify attachment in Workspace B and Workspace A
  const listWsBAfter = await call(`/api/v1/documents?workspace_id=${encodeURIComponent(wsB.id)}`);
  assert.equal(listWsBAfter.response.status, 200);
  assert.equal(listWsBAfter.payload.length, 1);
  assert.equal(listWsBAfter.payload[0].id, doc.id);
  assert.equal(listWsBAfter.payload[0].workspace_count, 2);
  assert.ok(listWsBAfter.payload[0].workspace_ids.includes(wsA.id));
  assert.ok(listWsBAfter.payload[0].workspace_ids.includes(wsB.id));

  // Verify chapters can be read from Workspace B
  const chaptersRes = await call(`/api/v1/documents/${encodeURIComponent(doc.id)}/chapters?offset=0&limit=10`);
  assert.equal(chaptersRes.response.status, 200);
  assert.equal(chaptersRes.payload.items.length, 2);

  // 5. Create a story in Workspace A
  const createStoryRes = await call('/api/v1/stories', {
    method: 'POST',
    body: {
      workspace_id: wsA.id,
      document_id: doc.id,
      start_chapter_index: 0,
      characters: [{ id: 'hero', fixed: { name: '主角', role: '行者' } }]
    }
  });
  assert.equal(createStoryRes.response.status, 201);
  const story = createStoryRes.payload;
  assert.ok(story?.id);

  // 6. Detach document from Workspace A via DELETE /api/v1/workspaces/:wsA/documents/:docId
  const detachRes = await call(`/api/v1/workspaces/${encodeURIComponent(wsA.id)}/documents/${encodeURIComponent(doc.id)}`, {
    method: 'DELETE'
  });
  assert.equal(detachRes.response.status, 204);

  // Verify doc is detached from Workspace A, but remains in Workspace B and All Documents
  const listWsAAfterDetach = await call(`/api/v1/documents?workspace_id=${encodeURIComponent(wsA.id)}`);
  assert.equal(listWsAAfterDetach.payload.length, 0);

  const listWsBAfterDetach = await call(`/api/v1/documents?workspace_id=${encodeURIComponent(wsB.id)}`);
  assert.equal(listWsBAfterDetach.payload.length, 1);
  assert.equal(listWsBAfterDetach.payload[0].id, doc.id);
  assert.equal(listWsBAfterDetach.payload[0].workspace_count, 1);
  assert.deepEqual(listWsBAfterDetach.payload[0].workspace_ids, [wsB.id]);

  const listAllAfterDetach = await call('/api/v1/documents');
  assert.equal(listAllAfterDetach.payload.length, 1);
  assert.equal(listAllAfterDetach.payload[0].id, doc.id);
  assert.equal(listAllAfterDetach.payload[0].workspace_count, 1);

  // Verify story in Workspace A is intact and accessible
  const storyRes = await call(`/api/v1/stories/${encodeURIComponent(story.id)}`);
  assert.equal(storyRes.response.status, 200);
  assert.equal(storyRes.payload.id, story.id);
  assert.equal(storyRes.payload.workspace_id, wsA.id);
  assert.equal(storyRes.payload.document_id, doc.id);

  // 7. Verify cross-owner isolation
  const otherOwnerId = 'intruder-owner-999';
  await runtime.db.run('INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)', [
    otherOwnerId, 'salt', 'hash', new Date().toISOString()
  ]);
  const otherWs = await runtime.library.createWorkspace(otherOwnerId, { name: '黑客工作区' });

  // Other owner listing all documents should not see owner's doc
  const otherDocs = await runtime.library.listDocuments(otherOwnerId, '');
  assert.equal(otherDocs.length, 0);

  // Other owner trying to get owner's document should 404
  await assert.rejects(
    () => runtime.library.getDocument(otherOwnerId, doc.id),
    (err) => err.status === 404 && err.code === 'document_not_found'
  );

  // Other owner trying to attach owner's document to their workspace should 404
  await assert.rejects(
    () => runtime.library.attachDocument(otherOwnerId, otherWs.id, doc.id),
    (err) => err.status === 404 && err.code === 'document_not_found'
  );

  // Other owner trying to detach owner's document from wsB should 404
  await assert.rejects(
    () => runtime.library.detachDocument(otherOwnerId, wsB.id, doc.id),
    (err) => err.status === 404 && (err.code === 'workspace_not_found' || err.code === 'document_not_found')
  );

  // 8. Delete document attachment via body DELETE /api/v1/workspaces/:wsB/documents
  const detachRes2 = await call(`/api/v1/workspaces/${encodeURIComponent(wsB.id)}/documents`, {
    method: 'DELETE',
    body: { document_id: doc.id }
  });
  assert.equal(detachRes2.response.status, 204);

  const listWsBFinal = await call(`/api/v1/documents?workspace_id=${encodeURIComponent(wsB.id)}`);
  assert.equal(listWsBFinal.payload.length, 0);

  // Document still exists in all documents (0 workspaces linked)
  const listAllFinal = await call('/api/v1/documents');
  assert.equal(listAllFinal.payload.length, 1);
  assert.equal(listAllFinal.payload[0].workspace_count, 0);
  assert.deepEqual(listAllFinal.payload[0].workspace_ids, []);
});
