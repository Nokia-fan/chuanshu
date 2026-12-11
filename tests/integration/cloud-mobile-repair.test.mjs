import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';

test('cloud mobile repair integration test suite: upload headers, turn undo navigation, character card gating', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-mobile-repair-test-'));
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

  async function call(route, { method = 'GET', body, headers = {}, origin = base } = {}) {
    const finalHeaders = { origin, ...headers };
    if (body !== undefined && !finalHeaders['content-type'] && !(body instanceof Buffer || typeof body === 'string')) {
      finalHeaders['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await fetch(`${base}${route}`, {
      method, headers: finalHeaders, body,
    });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    return { response, payload };
  }

  // 1. Create a workspace
  const workspaceRes = await call('/api/v1/workspaces', { method: 'POST', body: { name: '测试工作区' } });
  assert.equal(workspaceRes.response.status, 201);
  const workspace = workspaceRes.payload;

  // 2. Test ASCII-safe encoded upload headers with Chinese filename and title (F02 / S2)
  const chineseText = '# 第一章 初入仙门\n\n这是一段测试原文，窗外清风徐徐。\n\n林轩站在庭院中，望着远方的青山。\n';
  const uploadRes = await fetch(`${base}/api/v1/documents/imports`, {
    method: 'POST',
    headers: {
      origin: base,
      'content-type': 'text/markdown; charset=utf-8',
      'x-workspace-id': workspace.id,
      'x-upload-meta-version': '1',
      'x-file-name-encoded': encodeURIComponent('修真世界_第一部.md'),
      'x-title-encoded': encodeURIComponent('修真世界（测试版）'),
      'x-content-sha256': 'skip',
    },
    body: Buffer.from(chineseText, 'utf8'),
  });
  assert.equal(uploadRes.status, 201);
  const importResult = await uploadRes.json();
  const doc = importResult.document || importResult;
  assert.equal(doc.title, '修真世界（测试版）');

  // Verify document was stored and has chapters
  const docId = doc.id;
  const chaptersDetail = await call(`/api/v1/documents/${encodeURIComponent(docId)}/chapters`);
  assert.equal(chaptersDetail.response.status, 200);
  assert.equal(chaptersDetail.payload.items.length, 1);

  // 3. Test Story Creation rejecting non-character artifacts (F06 / S6)
  const storyCreateInvalid = await call('/api/v1/stories', {
    method: 'POST',
    body: {
      workspace_id: workspace.id,
      document_id: docId,
      start_chapter_index: 0,
      characters: [
        {
          id: 'invalid-card',
          name: '伪装角色',
          // missing fixed, variable, temporary
        }
      ]
    }
  });
  assert.equal(storyCreateInvalid.response.status, 422);

  // 4. Test Story Creation rejecting chapter: artifact pins in characters object or artifact_ids
  const storyCreateChapterPin = await call('/api/v1/stories', {
    method: 'POST',
    body: {
      workspace_id: workspace.id,
      document_id: docId,
      start_chapter_index: 0,
      characters: [{ id: 'chapter:0:summary', name: '第一章梗概' }]
    }
  });
  assert.equal(storyCreateChapterPin.response.status, 422);

  // 5. Test Valid Story Creation
  const validChar = {
    id: 'char-lin-xuan',
    name: '林轩',
    fixed: { name: '林轩', gender: 'male', age: '18', appearance: '青衣少年', description: '主角' },
    variable: {
      clothing: { top: '青色长袍', bottom: '布裤', shoes: '布鞋' },
      attitude: '坚定',
      relationship: { affection: 0, trust: 0, familiarity: 0 },
      memories: []
    },
    temporary: { behavior: '静立庭院', expression: '平静', psychology: '思索前路' }
  };
  const storyCreateRes = await call('/api/v1/stories', {
    method: 'POST',
    body: {
      workspace_id: workspace.id,
      document_id: docId,
      start_chapter_index: 0,
      characters: [validChar]
    }
  });
  assert.equal(storyCreateRes.response.status, 201);
  const story = storyCreateRes.payload;
  assert.equal(story.revision, 0);

  // 5. Test Logical Undo when no turns have occurred (should reject with 400 no_parent_turn)
  const undoInitRes = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/undo`, {
    method: 'POST',
    body: { request_id: 'test-undo-0', base_revision: 0 }
  });
  assert.equal(undoInitRes.response.status, 400);
  assert.equal(undoInitRes.payload.error.code, 'no_parent_turn');

  // 6. Test Appending Assistant Messages directly via service and verify undo behavior
  const storyWithAssistant = await runtime.stories.appendAssistantMessages(runtime.ownerId, story.id, {
    base_revision: 0,
    messages: [
      {
        id: 'user-ask-1',
        role: 'user',
        type: 'assistant_prompt',
        content: '请问主角林轩现在在哪里？'
      },
      {
        id: 'asst-reply-1',
        role: 'assistant',
        type: 'assistant_response',
        content: '林轩目前在庭院中，正望着远方的青山。'
      }
    ]
  });
  assert.equal(storyWithAssistant.revision, 1);

  // 7. Assistant messages are not plot turns and must not be undone as one
  const undoAfterAssistant = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/undo`, {
    method: 'POST',
    body: { request_id: 'test-undo-after-asst', base_revision: 1 }
  });
  assert.equal(undoAfterAssistant.response.status, 400);
  assert.equal(undoAfterAssistant.payload.error.code, 'no_parent_turn');
  assert.equal((await runtime.stories.get(runtime.ownerId, story.id)).revision, 1);

  // 8. Repeating an assistant-only undo leaves the state untouched
  const undoAtBase = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/undo`, {
    method: 'POST',
    body: { request_id: 'test-undo-at-base', base_revision: 1 }
  });
  assert.equal(undoAtBase.response.status, 400);
  assert.equal(undoAtBase.payload.error.code, 'no_parent_turn');
});
