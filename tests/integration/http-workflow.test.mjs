import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';
import { ROLEPLAY_PROMPT_VERSION } from '../../shared/schema/versions.mjs';

test('local HTTP workflow needs no login, imports a source, stores cards, and commits one idempotent story turn', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-web-http-'));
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
  for(const path of ['/assets/story-hidden.txt','/server/story-hidden.txt','/assets/server/story-hidden.txt']) assert.equal((await fetch(base+path)).status,404);

  async function waitForJob(jobId) {
    runtime.queue.wake();
    let job;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = (await call(`/api/v1/jobs/${encodeURIComponent(jobId)}`)).payload;
      if (['ready', 'partial', 'failed', 'cancelled'].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`job did not reach a terminal state: ${jobId}`);
  }

  const appModule = await fetch(`${base}/assets/app.mjs`);
  assert.equal(appModule.status, 200);
  const appSource=await appModule.text();
  assert.doesNotMatch(appSource, /\.\/domain\/preparation-schema\.mjs/u);

  const storyTurnSubmissionModule = await fetch(`${base}/assets/story-turn-submission.mjs`);
  assert.equal(storyTurnSubmissionModule.status, 200);
  const storyTurnSubmissionSource = await storyTurnSubmissionModule.text();
  assert.ok(storyTurnSubmissionSource.includes('handleStoryTurnSubmission'));
  assert.doesNotMatch(appSource, /\.\/domain\/preparation-application-contract\.mjs/u);
  assert.match(appSource, /\.\/archive-editor\.mjs/u);
  assert.ok(appSource.includes("$$('button[data-view]').forEach"));
  assert.ok(!appSource.includes("$$('[data-view]').forEach"));
  const archiveEditorModule = await fetch(`${base}/assets/archive-editor.mjs`);
  assert.equal(archiveEditorModule.status, 200);
  assert.match(await archiveEditorModule.text(), /buildAuthoringCommands/u);
  const preparationSchemaModule = await fetch(`${base}/assets/domain/preparation-schema.mjs`);
  assert.equal(preparationSchemaModule.status,404);
  const preparationApplicationModule = await fetch(`${base}/assets/domain/preparation-application-contract.mjs`);
  assert.equal(preparationApplicationModule.status,404);
  const faviconAsset = await fetch(`${base}/assets/favicon.svg`);
  assert.equal(faviconAsset.status, 200);
  assert.match(faviconAsset.headers.get('content-type') || '', /^image\/svg\+xml/u);
  assert.match(await faviconAsset.text(), /<svg/u);

  const capabilities = await call('/api/v1/capabilities');
  assert.equal(capabilities.response.status, 200);
  assert.equal(capabilities.payload.authentication, false);
  assert.equal(capabilities.payload.local_mode, true);
  assert.equal(capabilities.payload.setup_required, false);
  assert.equal((await call('/api/v1/auth/session')).response.status, 404);
  assert.equal((await call('/api/v1/auth/bootstrap', { method: 'POST', body: {} })).response.status, 404);
  assert.equal((await call('/api/v1/workspaces', { method: 'POST', body: { name: '跨站拒绝' }, origin: 'https://attacker.invalid' })).response.status, 403);
  assert.equal((await call('/api/v1/media')).response.status, 404);
  assert.equal(Object.hasOwn(capabilities.payload.features, 'media_library'), false);

  const promptDefaults = await call('/api/v1/prompts');
  assert.equal(promptDefaults.response.status, 200);
  assert.equal(promptDefaults.payload.mode, 'basic');
  const promptSaved = await call('/api/v1/prompts', {method:'PUT',body:{base_revision:0,templates:{story:'用户自定义 {{targetName}}'}}});
  assert.equal(promptSaved.response.status, 200);
  assert.equal((await call('/api/v1/prompts')).payload.templates.story.value, '用户自定义 {{targetName}}');
  assert.equal((await call('/api/v1/prompts', {method:'PUT',body:{base_revision:0,templates:{story:'旧版本'}}})).response.status, 409);
  const promptRestored = await call('/api/v1/prompts', {method:'PUT',body:{base_revision:1,templates:{story:null}}});
  assert.equal(promptRestored.payload.templates.story.customized, false);

  const createdWorkspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: '合成验收旧名' } });
  assert.equal(createdWorkspace.response.status, 201);
  const renamedWorkspace = await call(`/api/v1/workspaces/${encodeURIComponent(createdWorkspace.payload.id)}`, { method: 'PATCH', body: { name: '合成验收', description: '', base_revision: 1 } });
  assert.equal(renamedWorkspace.response.status, 200);
  const workspace = renamedWorkspace.payload;
  const importedSource = '第1章\n二十二岁的阿青站在窗边，手里握着一张旧车票。😀\n\n第2章\n车票背面写着返回地址。';
  const imported = await call('/api/v1/documents/imports', {
    method: 'POST', body: { workspace_id: workspace.id, title: '合成原文', source: 'test-fixture', text: importedSource },
  });
  assert.equal(imported.response.status, 201);
  const document = imported.payload.document;
  const secondWorkspace = await call('/api/v1/workspaces', { method: 'POST', body: { name: '共享引用工作区' } });
  const attachedDocument = await call(`/api/v1/workspaces/${encodeURIComponent(secondWorkspace.payload.id)}/documents`, { method: 'POST', body: { document_id: document.id } });
  assert.equal(attachedDocument.response.status, 201);
  const secondaryImpact = await call(`/api/v1/workspaces/${encodeURIComponent(secondWorkspace.payload.id)}?confirm=0`, { method: 'DELETE' });
  assert.equal(secondaryImpact.payload.impact.document_links, 1);
  const removeSecondaryWorkspace = await call(`/api/v1/workspaces/${encodeURIComponent(secondWorkspace.payload.id)}?confirm=1`, { method: 'DELETE' });
  assert.equal(removeSecondaryWorkspace.payload.deleted, true);
  assert.equal((await call(`/api/v1/documents/${encodeURIComponent(document.id)}`)).response.status, 200);

  const chapters = await call(`/api/v1/documents/${encodeURIComponent(document.id)}/chapters?offset=0&limit=50`);
  assert.equal(chapters.response.status, 200);
  assert.equal(chapters.payload.items.length, 2, JSON.stringify(chapters.payload.items.map((item) => item.title)));
  const readerSearch = await call(`/api/v1/documents/${encodeURIComponent(document.id)}/search?q=${encodeURIComponent('车票')}&limit=10`);
  assert.equal(readerSearch.response.status, 200);
  assert.equal(readerSearch.payload.hits.length, 2);
  assert.deepEqual(readerSearch.payload.hits.map((item) => item.chapter_index), [0, 1]);
  assert.ok(readerSearch.payload.hits.every((item) => item.snippet.includes('车票')));

  const thousandChapters = Array.from({ length: 1000 }, (_, index) => `第${index + 1}章\n章节正文${index + 1}`).join('\n\n');
  const longBook = await call('/api/v1/documents/imports', {
    method: 'POST', body: { workspace_id: workspace.id, title: '千章分页合成书', source: 'test-fixture', text: thousandChapters },
  });
  assert.equal(longBook.response.status, 201);
  const pageOne = await call(`/api/v1/documents/${encodeURIComponent(longBook.payload.document.id)}/chapters?offset=0&limit=500`);
  const pageTwo = await call(`/api/v1/documents/${encodeURIComponent(longBook.payload.document.id)}/chapters?offset=500&limit=500`);
  assert.equal(pageOne.payload.total, 1000);
  assert.equal(pageOne.payload.items.length, 500);
  assert.equal(pageTwo.payload.items.length, 500);
  assert.equal(pageTwo.payload.items.at(-1).chapter_index, 999);
  const range = await call('/api/v1/source-scopes/preview', {
    method: 'POST', body: { document_id: document.id, mode: 'keyword', selected_chapter_indices: [0, 1], keyword_spec: { terms: ['阿青', '车票'], left_chars: 2, right_chars: 3 } },
  });
  assert.equal(range.response.status, 200);
  assert.equal(range.payload.raw_hit_count, 3);
  assert.equal(range.payload.document_revision, document.source_revision);
  const combinedRange = await call('/api/v1/source-scopes/preview', {
    method: 'POST', body: { document_id: document.id, mode: 'combined', selected_chapter_indices: [1], keyword_spec: { patterns: ['车票|地址'], left_chars: 2, right_chars: 3 } },
  });
  assert.equal(combinedRange.response.status, 200);
  assert.deepEqual(combinedRange.payload.selected_chapter_indices, [1]);
  assert.equal(combinedRange.payload.raw_hit_count, 2);
  assert.ok(combinedRange.payload.ranges.every((item) => item.chapter_index === 1));
  assert.ok(combinedRange.payload.ranges.some((item) => item.text.includes('返回地址')));
  const invalidRegexRange = await call('/api/v1/source-scopes/preview', {
    method: 'POST', body: { document_id: document.id, mode: 'combined', keyword_spec: { patterns: ['('] } },
  });
  assert.equal(invalidRegexRange.response.status, 422);
  assert.equal(invalidRegexRange.payload.error.code, 'source_regex_invalid');

  const progress = await call('/api/v1/reader-progress', {
    method: 'PUT', body: { workspace_id: workspace.id, document_id: document.id, device_id: 'integration', chapter_index: 0, offset: 8 },
  });
  assert.equal(progress.response.status, 200);
  const bookmark = await call('/api/v1/bookmarks', {
    method: 'POST', body: { workspace_id: workspace.id, document_id: document.id, chapter_index: 0, title: '原文命中' },
  });
  assert.equal(bookmark.response.status, 201);
  const savedBookmarks = await call(`/api/v1/bookmarks?workspace_id=${encodeURIComponent(workspace.id)}&document_id=${encodeURIComponent(document.id)}`);
  assert.equal(savedBookmarks.payload.length, 1);
  const removedBookmark = await call(`/api/v1/bookmarks?id=${encodeURIComponent(bookmark.payload.id)}`, { method: 'DELETE' });
  assert.equal(removedBookmark.response.status, 204);

  const card = await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts`, {
    method: 'POST', body: { logical_key: 'character:aqing', data: { id: 'aqing', fixed: { name: '阿青', gender: '女' }, temporary: {}, variable: { relationship: { affection: 0, trust: 0, familiarity: 0, customMetric: 9 } }, extra: { evidence: ['合成原文'] } } },
  });
  assert.equal(card.response.status, 201, JSON.stringify(card.payload));
  const initialAlias = (await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts`)).payload.find((item) => item.logical_key === card.payload.logical_key);
  const deletedAlias = await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts/${encodeURIComponent(card.payload.logical_key)}`, { method: 'DELETE', body: { request_id: 'alias-delete-1', base_metadata_revision: initialAlias.metadata_revision } });
  assert.equal(deletedAlias.response.status, 200, JSON.stringify(deletedAlias.payload));
  assert.equal(deletedAlias.payload.deleted, true);
  assert.ok(Array.isArray(deletedAlias.payload.impact));
  assert.equal((await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts`)).payload.some((item) => item.logical_key === card.payload.logical_key), false);
  assert.equal((await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts?deleted=1`)).payload.some((item) => item.logical_key === card.payload.logical_key), true);
  const silentAliasSave = await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts`, { method: 'POST', body: { logical_key: card.payload.logical_key, base_revision: card.payload.revision, data: card.payload.data } });
  assert.equal(silentAliasSave.response.status, 409);
  assert.equal(silentAliasSave.payload.error.code, 'artifact_deleted');
  const restoredAlias = await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts/${encodeURIComponent(card.payload.logical_key)}/restore`, { method: 'POST', body: { request_id: 'alias-restore-1', base_metadata_revision: deletedAlias.payload.metadata_revision } });
  assert.equal(restoredAlias.response.status, 200, JSON.stringify(restoredAlias.payload));
  assert.equal(restoredAlias.payload.artifact.id, card.payload.id);
  assert.equal(restoredAlias.payload.artifact.revision, card.payload.revision, 'alias restore preserves immutable artifact content revision');
  assert.equal(restoredAlias.payload.metadata_revision, deletedAlias.payload.metadata_revision + 1);
  const retriedAliasRestore = await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts/${encodeURIComponent(card.payload.logical_key)}/restore`, { method: 'POST', body: { request_id: 'alias-restore-1', base_metadata_revision: deletedAlias.payload.metadata_revision } });
  assert.equal(retriedAliasRestore.response.status, 200);
  assert.equal(retriedAliasRestore.payload.already_applied, true);
  const template = await call('/api/v1/character-templates', {
    method: 'POST', body: { name: '阿青模板', kind: 'character', data: card.payload.data },
  });
  assert.equal(template.response.status, 201);
  const instance = await call(`/api/v1/character-templates/${encodeURIComponent(template.payload.id)}/instantiate`, {
    method: 'POST', body: { document_id: document.id },
  });
  assert.equal(instance.response.status, 201);
  assert.notEqual(instance.payload.data.id, template.payload.data.id);
  assert.equal(instance.payload.status,'draft','a structurally valid but incomplete character template instance cannot be marked ready');
  const incompleteTemplateData=structuredClone(card.payload.data);
  incompleteTemplateData.fixed.age='待补充';
  const incompleteTemplate=await call('/api/v1/character-templates',{method:'POST',body:{name:'不完整角色模板',kind:'character',data:incompleteTemplateData}});
  assert.equal(incompleteTemplate.response.status,201);
  const incompleteInstance=await call(`/api/v1/character-templates/${encodeURIComponent(incompleteTemplate.payload.id)}/instantiate`,{method:'POST',body:{document_id:document.id}});
  assert.equal(incompleteInstance.response.status,201,JSON.stringify(incompleteInstance.payload));
  assert.equal(incompleteInstance.payload.status,'draft','structurally valid but incomplete template instances remain drafts');
  const draftRoster=await call('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.id,document_id:document.id,start_chapter_index:0,artifact_ids:[incompleteInstance.payload.id]}});
  assert.equal(draftRoster.response.status,422);
  assert.equal(draftRoster.payload.error.code,'artifact_profile_incomplete');
  const forcedReadyDraft=await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts`,{method:'POST',body:{logical_key:incompleteInstance.payload.logical_key,data:incompleteInstance.payload.data,status:'ready',base_revision:incompleteInstance.payload.revision}});
  assert.equal(forcedReadyDraft.response.status,201);
  assert.equal(forcedReadyDraft.payload.status,'draft','the template origin keeps incomplete profile status authoritative');
  assert.ok(forcedReadyDraft.payload.data.extra.web_origin_template.id);
  const completedTemplateData=structuredClone(forcedReadyDraft.payload.data);
  completedTemplateData.fixed.name='模板完成后角色';
  Object.assign(completedTemplateData.fixed,{role:'持票人',description:'细心观察线索，交流时温和直接。',background:'来到窗边查看旧车票。',age:'26岁',mbti:'ISFJ',personalityKeywords:['细心'],identityKeywords:['持票人'],hairColor:'黑色',appearance:'眉眼清秀。',body:'身形匀称。'});
  Object.assign(completedTemplateData.temporary,{location:{path:['旧城','窗边']},present:false,behavior:'查看旧车票',expression:'专注',expressionKey:'neutral',psychology:'寻找线索',pose:{upper:'手持车票',lower:'站立'},holdingItem:'旧车票'});
  Object.assign(completedTemplateData.variable,{hairStyle:'齐肩直发',clothing:{underwear:'未穿戴',underpants:'未穿戴',top:'素色上衣',bottom:'深色长裤',outerwear:'未穿戴',socks:'未穿戴',shoes:'布鞋',other:'未佩戴'},attitude:'愿意交流',relationship:{affection:0,trust:0,familiarity:0},intimacy:{sexualStatus:'尚未建立相关记录',totalCount:0,partnerCounts:[]},socialIdentity:'旅人',residentLocation:{path:['旧城','旅店']}});
  completedTemplateData.location={path:['旧城','窗边']};
  const completedInstance=await call(`/api/v1/documents/${encodeURIComponent(document.id)}/artifacts`,{method:'POST',body:{logical_key:incompleteInstance.payload.logical_key,data:completedTemplateData,base_revision:forcedReadyDraft.payload.revision}});
  assert.equal(completedInstance.response.status,201,JSON.stringify(completedInstance.payload));
  assert.equal(completedInstance.payload.status,'ready','a completed template instance may leave draft state');
  assert.equal(completedInstance.payload.data.extra.web_origin_template.id,incompleteTemplate.payload.id);
  const completedRoster=await call('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.id,document_id:document.id,start_chapter_index:0,artifact_ids:[completedInstance.payload.id]}});
  assert.equal(completedRoster.response.status,201,JSON.stringify(completedRoster.payload));
  const templateDeleteRequest = { request_id: 'template-delete-1', base_metadata_revision: template.payload.metadata_revision };
  const deletedTemplate = await call(`/api/v1/character-templates/${encodeURIComponent(template.payload.id)}`, { method: 'DELETE', body: templateDeleteRequest });
  assert.equal(deletedTemplate.response.status, 200, JSON.stringify(deletedTemplate.payload));
  assert.equal((await call(`/api/v1/character-templates/${encodeURIComponent(template.payload.id)}`)).response.status, 404);
  assert.equal((await call('/api/v1/character-templates')).payload.some((item) => item.id === template.payload.id), false);
  assert.equal((await call('/api/v1/character-templates/trash')).payload.some((item) => item.id === template.payload.id), true);
  const silentTemplateSave = await call(`/api/v1/character-templates/${encodeURIComponent(template.payload.id)}`, { method: 'PATCH', body: { name: '不应静默恢复', kind: 'character', base_revision: template.payload.current_revision, data: template.payload.data } });
  assert.equal(silentTemplateSave.response.status, 409);
  assert.equal(silentTemplateSave.payload.error.code, 'template_deleted');
  const restoredTemplate = await call(`/api/v1/character-templates/${encodeURIComponent(template.payload.id)}/restore`, { method: 'POST', body: { request_id: 'template-restore-1', base_metadata_revision: deletedTemplate.payload.metadata_revision } });
  assert.equal(restoredTemplate.response.status, 200, JSON.stringify(restoredTemplate.payload));
  assert.equal(restoredTemplate.payload.current_revision, template.payload.current_revision);
  assert.equal(restoredTemplate.payload.metadata_revision, deletedTemplate.payload.metadata_revision + 1);
  const repeatedTemplateRestore = await call(`/api/v1/character-templates/${encodeURIComponent(template.payload.id)}/restore`, { method: 'POST', body: { request_id: 'template-restore-1', base_metadata_revision: deletedTemplate.payload.metadata_revision } });
  assert.equal(repeatedTemplateRestore.response.status, 200);
  const preservedInstance = await call(`/api/v1/artifacts/${encodeURIComponent(instance.payload.id)}`);
  assert.equal(preservedInstance.response.status, 200);
  assert.equal(preservedInstance.payload.data.extra.web_origin_template.id, template.payload.id);
  const shellTemplate = await call('/api/v1/character-templates', {
    method: 'POST', body: { name: '嵌套角色模板', kind: 'character', data: { id: 'template-shell', kind: 'character', character: card.payload.data } },
  });
  const shellInstance = await call(`/api/v1/character-templates/${encodeURIComponent(shellTemplate.payload.id)}/instantiate`, {
    method: 'POST', body: { document_id: document.id },
  });
  assert.equal(shellInstance.response.status, 201, JSON.stringify(shellInstance.payload));
  assert.notEqual(shellInstance.payload.data.id, card.payload.data.id);
  assert.equal(shellInstance.payload.data.extra.web_origin_template.id, shellTemplate.payload.id);

  const connection = await runtime.connections.save(runtime.ownerId, {
    name: 'synthetic-stub', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(runtime.ownerId, connection.id);
  let storyTurnSystemPrompt = '';
  const storyTurnUserInputs=[];
  let storyAssistantToolContents=[];
  let storyAssistantReadOnlyToolContents=[];
  let storyAssistantReadOnlyToolChoice='';
  let storyAssistantSystemPrompt='';
  let storyAssistantProviderCallCount=0;
  let characterGenerationRequestCount=0;
  const characterGenerationRequestMessages=[];
  let assistantRefreshTargetId='';
  const storyAssistantStructuredOutputs=[];
  runtime.provider.request = async ({ purpose, messages = [], toolChoice, jsonOutput }) => {
    if (purpose === 'chapter_preparation') return {
      content: JSON.stringify({ synopsis: { text: '阿青站在窗边，手里握着一张旧车票，等待着接下来的变化。', citations: [{ source_id: 'S1', quote: '阿青站在窗边，手里握着一张旧车票。' }] }, route_beats: [{ phase: '推进', summary: '阿青在窗边发现旧车票', citations: [{ source_id: 'S1', quote: '阿青站在窗边' }] }], people: [], scenes: [], events: [], facts: [], sentence_cards: [] }),
      model: 'synthetic-preparation', finish_reason: 'stop', usage: { input_tokens: 9, output_tokens: 6, total_tokens: 15 }, attempt_id: 'local-preparation-stub',
    };
    if (purpose === 'character_inference') return {
      content: JSON.stringify({ field: 'temporary.pose.upper', value: '握着旧车票', rationale: '当前原文直接说明阿青手里握着旧车票，可将其记录为上身动作。', citations: [{ id: 'C1', source_id: 'S1', quote: '阿青站在窗边，手里握着一张旧车票。' }] }),
      model: 'synthetic-inference', finish_reason: 'stop', usage: { input_tokens: 15, output_tokens: 9, total_tokens: 24 }, attempt_id: 'local-inference-stub',
    };
    if (purpose === 'character_generation') {
      characterGenerationRequestCount+=1;
      characterGenerationRequestMessages.push(structuredClone(messages));
      const generatedOutput = { candidates: [{
        logical_key: 'character:generated-aqing',
        character: {
          cardVersion: 2, schemaVersion: 'rumu-parity-v1',
          fixed: { name: '阿青', gender: '女', role: '旅人', description: '待人温和，乐于与人合作。', background: '来自旧城的旅人。', firstMessage: '', age: '22岁', mbti: 'ISFJ', personalityKeywords: ['细心'], identityKeywords: ['持票人'], hairColor: '黑色', appearance: '眉眼清秀，神情专注。', body: '身形匀称，站姿端正。' },
          temporary: { location: { path: ['旧城', '窗边'] }, present: true, behavior: '查看旧车票', expression: '专注', expressionKey: 'neutral', psychology: '寻找线索', pose: { upper: '手持车票', lower: '站立' }, holdingItem: '旧车票', effects: [], scheduleExceptions: [] },
          variable: { hairStyle: '齐肩直发', clothing: { underwear: '未穿戴', underpants: '未穿戴', top: '素色上衣', bottom: '深色长裤', outerwear: '未穿戴', socks: '未穿戴', shoes: '布鞋', other: '未佩戴' }, attitude: '愿意交流', relationship: { affection: 0, trust: 0, familiarity: 0 }, intimacy: { sexualStatus: '尚未建立相关记录', totalCount: 0, partnerCounts: [] }, memories: [], socialIdentity: '旅人', residentLocation: { path: ['旧城', '旅店'] }, effects: [], sceneActivity: '', development: [] },
          extra: {}
        },
        citations: [
          { id: 'C1', source_id: 'S1', quote: '阿青站在窗边' },
          { id: 'C2', source_id: 'S1', quote: '阿青站在窗边，手里握着一张旧车票。' },
          { id: 'C3', source_id: 'S1', quote: '二十二岁的阿青' }
        ],
        field_evidence: [
          { field: 'fixed.name', citation_ids: ['C1'] },
          { field: 'fixed.role', citation_ids: ['C2'] },
          { field: 'fixed.age', citation_ids: ['C3'] }
        ],
        initial_fields: [
          { field: 'variable.intimacy.sexualStatus', rationale: '新实例初始值，不代表原作经历。' },
          { field: 'variable.intimacy.totalCount', rationale: '新实例从零次开始记录；这是初始计数，不代表原作经历。' },
          { field: 'variable.intimacy.partnerCounts', rationale: '新实例从空的关系计数开始记录；这是初始状态，不代表原作经历。' }
        ],
        inferred_fields: [
          { field: 'temporary.location', rationale: '根据当前原文场景补充实例地点。', citation_ids: ['C1'] },
          { field: 'variable.residentLocation', rationale: '为新实例设置可信常住地点。', citation_ids: ['C1'] }
        ], conflicts: []
      }] };
      if (assistantRefreshTargetId) {
        delete generatedOutput.candidates[0].initial_fields;
        generatedOutput.candidates[0].character.fixed.background='来自北方小城的旅人。';
        generatedOutput.candidates[0].character.fixed.description='性格沉稳，重视同行伙伴。';
      }
      return {
      content: JSON.stringify(generatedOutput),
      model: 'synthetic', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 12, total_tokens: 22 }, attempt_id: 'local-generation-stub',
      };
    }
    if (purpose === 'character_runtime') {
      const payload = JSON.parse(messages.at(-1).content);
      const character = structuredClone(payload.characters[0]);
      Object.assign(character.fixed, {
        gender: '女', role: '旅人', description: '模型试图覆盖的动态补全简介。', background: '正在寻找约好会合的朋友。',
        age: '22岁', mbti: 'ISTJ', personalityKeywords: ['耐心'], identityKeywords: ['旅人'], hairColor: '黑色',
        appearance: '眉眼清秀。', body: '身形修长。',
      });
      const location = { path: ['旧城', '城门'] };
      Object.assign(character.temporary, {
        location, behavior: '在城门口等候', expression: '平静', expressionKey: 'neutral', psychology: '耐心',
        pose: { upper: '双臂自然放松', lower: '站在城门旁' }, holdingItem: '空手',
      });
      character.location = location;
      Object.assign(character.variable, {
        hairStyle: '齐肩直发', socialIdentity: '旅人', attitude: '愿意交谈', residentLocation: { path: ['旧城', '旅店'] },
        clothing: { underwear: '中性内搭', underpants: '中性短裤', top: '浅色衬衫', bottom: '深色长裤', outerwear: '未穿戴', socks: '灰色短袜', shoes: '黑色布鞋', other: '未佩戴' },
      });
      return {
        content: JSON.stringify({ candidates: [{ character }] }),
        model: 'synthetic-character-runtime', finish_reason: 'stop', usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 }, attempt_id: 'local-character-runtime-stub',
      };
    }
    if (purpose === 'chat') {
      if (messages[0]?.content?.startsWith('你是穿书中的故事档案助手')) {
        storyAssistantProviderCallCount+=1;
        storyAssistantSystemPrompt=messages.filter((message)=>message.role==='system').map((message)=>message.content||'').join('\n');
        storyAssistantStructuredOutputs.push(jsonOutput);
        const prompt=messages.filter((message)=>message.role==='user').at(-1)?.content||'';
        if(prompt.includes('坏结构化回答测试'))return {content:'{"reply":"PRIVATE_RESPONSE_CANARY","actions":[',model:'synthetic-story-assistant',finish_reason:'stop',usage:{input_tokens:8,output_tokens:5,total_tokens:13},attempt_id:'local-invalid-structured-answer'};
        if(prompt.includes('坏动作计划测试'))return {content:JSON.stringify({reply:'PRIVATE_ACTION_CANARY',actions:[
          {type:'edit_player',summary:'先改玩家行为',patch:{behavior:'观察'}},
          {type:'unknown_action',summary:'格式错误的第二项'}
        ]}),model:'synthetic-story-assistant',finish_reason:'stop',usage:{input_tokens:8,output_tokens:5,total_tokens:13},attempt_id:'local-invalid-action-plan'};
        if(prompt.includes('格式错误工具参数测试'))return {content:'',tool_calls:[{id:'test-malformed-tool-arguments',type:'function',function:{name:'search_source',arguments:'{"query":"PRIVATE_TOOL_CANARY"'}}],model:'synthetic-story-assistant',finish_reason:'tool_calls',usage:{input_tokens:8,output_tokens:5,total_tokens:13},attempt_id:'local-invalid-tool-arguments'};
        if(prompt.includes('只读来源测试')&&!messages.some((message)=>message.role==='tool')){
          storyAssistantReadOnlyToolChoice=toolChoice;
          return {content:'',tool_calls:[{id:'test-readonly-source',type:'function',function:{name:'search_source',arguments:JSON.stringify({query:'阿青站在窗边',max_results:2})}}],model:'synthetic-story-assistant',finish_reason:'tool_calls',usage:{input_tokens:9,output_tokens:4,total_tokens:13},attempt_id:'local-readonly-tool-call'};
        }
        if(prompt.includes('只读来源测试')&&messages.some((message)=>message.role==='tool')){
          storyAssistantReadOnlyToolContents=messages.filter((message)=>message.role==='tool').map((message)=>message.content);
          return {content:JSON.stringify({reply:'原文：“阿青站在窗边，手里握着一张旧车票。”[T1]（第一章，码点 12–999）。',actions:[]}),model:'synthetic-story-assistant',finish_reason:'stop',usage:{input_tokens:14,output_tokens:11,total_tokens:25},attempt_id:'local-readonly-answer'};
        }
        if(prompt.includes('设置玩家行为为观察')&&!messages.some((message)=>message.role==='tool'))return {
          content:'',tool_calls:[
            {id:'test-search-source',type:'function',function:{name:'search_source',arguments:JSON.stringify({query:'阿青站在窗边',max_results:3})}},
            {id:'test-locate-emoji',type:'function',function:{name:'locate_source_text',arguments:JSON.stringify({text:'😀',context_chars:8})}}
          ],model:'synthetic-story-assistant',finish_reason:'tool_calls',usage:{input_tokens:12,output_tokens:5,total_tokens:17},attempt_id:'local-story-assistant-tool-call',
        };
        if(prompt.includes('设置玩家行为为观察')&&messages.some((message)=>message.role==='tool'))storyAssistantToolContents=messages.filter((message)=>message.role==='tool').map((message)=>message.content);
        const content=prompt.includes('助手角色生成测试')
          ? JSON.stringify({reply:'我会先预览原文范围，再根据固定来源生成完整角色卡。',actions:[{type:'generate_character_cards',summary:'根据第一章原文生成阿青的完整角色卡',intent:'add',target_names:['阿青'],selected_chapter_indices:[0]}]})
          : prompt.includes('助手角色刷新测试')
            ? JSON.stringify({reply:'我会按存档中指定的稳定角色 ID 刷新完整角色卡。',actions:[{type:'generate_character_cards',summary:'根据第一章原文刷新指定阿青角色卡',intent:'refresh',target_names:['阿青'],target_character_id:assistantRefreshTargetId,selected_chapter_indices:[0]}]})
          : prompt.includes('创建规则卡测试')
          ? JSON.stringify({reply:'建议新增一条经核实后再行动的规则。',actions:[{type:'append_world_item',summary:'新增核实规则',bucket:'decisionCards',item:{name:'核实后再行动',instructions:'先检查已确认线索，再提出行动。',state:{checked:false},enabled:true}}]})
          : prompt.includes('设置玩家行为为观察')
          ? JSON.stringify({reply:'我建议把玩家行为设为观察并记录背景。',actions:[{type:'edit_player',summary:'将玩家行为设为观察',patch:{behavior:'观察'}},{type:'edit_player',summary:'将助手任务写入玩家背景',patch:{background:'助手任务已记录'}}]})
          : JSON.stringify({reply:'正在读取当前故事记录。',actions:[]});
        return {content,model:'synthetic-story-assistant',finish_reason:'stop',usage:{input_tokens:10,output_tokens:8,total_tokens:18},attempt_id:'local-story-assistant-stub'};
      }
      return {
        content: '阿青在窗边，手里拿着旧车票。', model: 'synthetic-chat', finish_reason: 'stop',
        usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 }, attempt_id: 'local-chat-stub',
      };
    }
    storyTurnSystemPrompt = messages.filter((message) => message.role === 'system').map((message) => message.content || '').join('\n');
    const actionText=messages.find((message)=>message.role==='user')?.content||'';
    storyTurnUserInputs.push(actionText);
    if(actionText.includes('看完眼前这一段')||actionText.includes('继续停留在现在这段'))return {
      content:JSON.stringify({narrative:'旁白沿着当前原文继续展开。',elapsedMinutes:0,sceneProgression:{action:'continue'},world:{},player:{behavior:'阅读',pose:{upper:'翻阅',lower:'站立'}},characterChanges:[],replies:[],spatialChanges:[],eventChanges:[]}),
      model:'synthetic',finish_reason:'stop',usage:{input_tokens:10,output_tokens:12,total_tokens:22},attempt_id:'local-window-stub',
    };
    if(actionText.includes('请店员过来帮忙'))return {
      content:JSON.stringify({
        narrative:'一名店员从柜台后走近，低头查看车票。',elapsedMinutes:1,
        sceneProgression:{action:'continue',title:'柜台前',summary:'店员加入对话',goal:'辨认旧车票',tension:'来历未知'},
        world:{},player:{behavior:'递出票据',pose:{upper:'伸手递出',lower:'站立'}},npcChanges:[{op:'create',alias:'npc_clerk',name:'林店员',role:'书店店员',description:'在柜台工作，熟悉旧票据',evidence:{action_quote:'请店员过来'}}],
        characterChanges:[],replies:[{id:'npc_clerk',text:'这张票我好像见过。'}],spatialChanges:[{character_id:'aqing',action:'stay'},{character_id:'npc_clerk',action:'stay'}],eventChanges:[],
      }),model:'synthetic',finish_reason:'stop',usage:{input_tokens:10,output_tokens:12,total_tokens:22},attempt_id:'local-npc-stub',
    };
    return {
      content: JSON.stringify({
      narrative: '阿青点头，决定一起前往车站。', elapsedMinutes: 1,
      sceneProgression: { action: 'continue', title: '窗边交谈', summary: '阿青同意查看旧车票。', goal: '确认车票线索', tension: '线索尚不完整' },
      player: { behavior: '同行', pose: { upper: '放松', lower: '行走' } },
      world: {}, characterChanges: [{ id:'aqing',relationshipDelta:{affection:1} },{id:'aqing',relationshipDelta:{affection:1},temporary:{expression:'点头'}}],
      replies: [{ id: 'aqing', name: '阿青', text: '走吧。' },{id:'aqing',text:'我带路。'},{id:'aqing',text:'我带路。'}],
      spatialChanges: [{ character_id: 'aqing', action: 'stay' },{character_id:'aqing',action:'stay'}], eventChanges: storyTurnSystemPrompt.includes('event-car') ? [{ id: 'event-car', status: 'active', progress: 0.4 }] : [],
    }),
    model: 'synthetic', finish_reason: 'stop', usage: { input_tokens: 10, output_tokens: 12, total_tokens: 22 }, attempt_id: 'local-stub',
    };
  };

  const conversation = await call('/api/v1/conversations', {
    method: 'POST', body: { workspace_id: workspace.id, title: '合成问答旧标题' },
  });
  assert.equal(conversation.response.status, 201);
  const renamedConversation = await call(`/api/v1/conversations/${encodeURIComponent(conversation.payload.id)}`, {
    method: 'PATCH', body: { title: '合成问答' },
  });
  assert.equal(renamedConversation.payload.title, '合成问答');
  const archivedConversation = await call(`/api/v1/conversations/${encodeURIComponent(conversation.payload.id)}`, {
    method: 'PATCH', body: { archived: true },
  });
  assert.equal(archivedConversation.payload.archived, true);
  const archivedWrite = await call(`/api/v1/conversations/${encodeURIComponent(conversation.payload.id)}/messages`, {
    method: 'POST', body: { content: '归档后不可写', request_id: 'archived-write-rejected' },
  });
  assert.equal(archivedWrite.response.status, 409);
  const unarchivedConversation = await call(`/api/v1/conversations/${encodeURIComponent(conversation.payload.id)}`, {
    method: 'PATCH', body: { archived: false },
  });
  assert.equal(unarchivedConversation.payload.archived, false);
  const queuedQuery = await call(`/api/v1/conversations/${encodeURIComponent(conversation.payload.id)}/messages`, {
    method: 'POST', body: { content: '阿青和车票在哪里？', document_id: document.id, request_id: 'integration-query-1' },
  });
  assert.equal(queuedQuery.response.status, 202);
  runtime.queue.wake();
  let queryJob;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    queryJob = (await call(`/api/v1/jobs/${encodeURIComponent(queuedQuery.payload.job_id)}`)).payload;
    if (['ready', 'failed', 'cancelled'].includes(queryJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(queryJob.status, 'ready', JSON.stringify(queryJob.error));
  const conversationMessages = await call(`/api/v1/conversations/${encodeURIComponent(conversation.payload.id)}/messages?limit=20`);
  assert.deepEqual(conversationMessages.payload.map((item) => item.role), ['user', 'assistant']);
  assert.ok(JSON.parse(conversationMessages.payload[1].metadata_json).evidence.length > 0);

  const generation = await call('/api/v1/generation-jobs', {
    method: 'POST', body: { document_id: document.id, mode: 'chapter', selected_chapter_indices: [0], connection_id: connection.id, request_id: 'generation-integration-1' },
  });
  assert.equal(generation.response.status, 202);
  runtime.queue.wake();
  let generationJob;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    generationJob = (await call(`/api/v1/jobs/${encodeURIComponent(generation.payload.job_id)}`)).payload;
    if (['ready', 'failed', 'cancelled'].includes(generationJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(generationJob.status, 'ready', JSON.stringify(generationJob.error));
  assert.equal(generationJob.result.status, 'ready');
  const generatedCandidate = await call(`/api/v1/candidates/${encodeURIComponent(generationJob.result.candidate_ids[0])}`);
  assert.equal(generatedCandidate.response.status, 200);
  assert.equal(generatedCandidate.payload.data.citations[0].quote, '阿青站在窗边');
  assert.equal(generatedCandidate.payload.data.character.fixed.age, '22岁');
  const generatedAgeEvidence = generatedCandidate.payload.data.field_evidence.find((item) => item.field === 'fixed.age');
  assert.ok(generatedAgeEvidence, 'the persisted age has field-level source evidence');
  const generatedAgeCitation = generatedCandidate.payload.data.citations.find((item) => generatedAgeEvidence.citation_ids.includes(item.id));
  assert.equal(generatedAgeCitation?.quote, '二十二岁的阿青');
  assert.equal(generatedAgeCitation?.chapter_index, 0);
  assert.equal(generatedAgeCitation?.document_revision, document.source_revision);
  const recoverableGeneration = await call(`/api/v1/generation-candidates?document_id=${encodeURIComponent(document.id)}`);
  assert.equal(recoverableGeneration.response.status, 200);
  assert.ok(recoverableGeneration.payload.candidates.some((item) => item.id === generatedCandidate.payload.id));
  assert.ok(recoverableGeneration.payload.jobs.some((item) => item.id === generationJob.id));
  assert.equal(JSON.stringify(recoverableGeneration.payload).includes('api_key'), false);
  const missingGenerationDocument = await call('/api/v1/generation-candidates?document_id=not-owned');
  assert.equal(missingGenerationDocument.response.status, 404);
  const appliedCandidate = await call(`/api/v1/candidates/${encodeURIComponent(generatedCandidate.payload.id)}/apply`, { method: 'POST', body: { base_revision: card.payload.revision } });
  assert.equal(appliedCandidate.response.status, 200, JSON.stringify(appliedCandidate.payload));
  assert.equal(appliedCandidate.payload.artifact.revision, card.payload.revision + 1);
  const savedCandidateRecovery = await call(`/api/v1/generation-candidates?document_id=${encodeURIComponent(document.id)}`);
  assert.ok(savedCandidateRecovery.payload.candidates.some((item) => item.id === generatedCandidate.payload.id && item.status === 'applied' && item.data.application.artifact_id === appliedCandidate.payload.artifact.id));

  const inferenceStorySeed = await call('/api/v1/stories', {
    method: 'POST', body: { workspace_id: workspace.id, document_id: document.id, start_chapter_index: 0, artifact_ids: [appliedCandidate.payload.artifact.id] },
  });
  assert.equal(inferenceStorySeed.response.status, 201);
  const seededInferenceStory = inferenceStorySeed.payload;
  const explicitClear = await call(`/api/v1/stories/${encodeURIComponent(seededInferenceStory.id)}/edits`, {
    method: 'POST', body: { base_revision: seededInferenceStory.revision, target: 'character', character_id: seededInferenceStory.state.world.characters[0].id, patch: { temporary: { pose: { upper: '' } } } },
  });
  assert.equal(explicitClear.response.status, 200, JSON.stringify(explicitClear.payload));
  const inferenceStory = explicitClear.payload;
  const atomicStorySeed = await call('/api/v1/stories', {
    method: 'POST', body: { workspace_id: workspace.id, document_id: document.id, start_chapter_index: 0, artifact_ids: [appliedCandidate.payload.artifact.id] },
  });
  assert.equal(atomicStorySeed.response.status, 201, JSON.stringify(atomicStorySeed.payload));
  const atomicStoryCharacter = atomicStorySeed.payload.state.world.characters[0];
  const lockedStoryCharacter = await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}/edits`, {
    method: 'POST', body: { base_revision: atomicStorySeed.payload.revision, target: 'character', character_id: atomicStoryCharacter.id, patch: { fixed: { description: '用户锁定的故事简介' } } },
  });
  assert.equal(lockedStoryCharacter.response.status, 200, JSON.stringify(lockedStoryCharacter.payload));
  const baselinePins = structuredClone(lockedStoryCharacter.payload.state.artifact_pins || {});

  const atomicGeneration = await call('/api/v1/generation-jobs', {
    method: 'POST', body: { document_id: document.id, story_id: atomicStorySeed.payload.id, mode: 'chapter', selected_chapter_indices: [0], connection_id: connection.id, request_id: 'generation-atomic-apply-1' },
  });
  assert.equal(atomicGeneration.response.status, 202, JSON.stringify(atomicGeneration.payload));
  const atomicGenerationJob = await waitForJob(atomicGeneration.payload.job_id);
  assert.equal(atomicGenerationJob.status, 'ready', JSON.stringify(atomicGenerationJob.error));
  assert.deepEqual(atomicGenerationJob.result.applications, [], JSON.stringify(atomicGenerationJob.result.applications));
  const atomicCandidateId = atomicGenerationJob.result.candidate_ids[0];
  const atomicCandidate = await call(`/api/v1/candidates/${encodeURIComponent(atomicCandidateId)}`);
  assert.equal(atomicCandidate.payload.status, 'ready');
  assert.ok(atomicCandidate.payload.data.story_application_context, 'candidate preserves story_application_context');

  const atomicStoryBeforeApply = await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}`);
  assert.equal(atomicStoryBeforeApply.payload.revision, lockedStoryCharacter.payload.revision, 'generation completion leaves story revision unchanged');
  assert.deepEqual(atomicStoryBeforeApply.payload.state.artifact_pins || {}, baselinePins, 'generation completion leaves pins unchanged');

  const frozenAliases = Array.isArray(atomicCandidate.payload.data.story_application_context?.artifact_aliases)
    ? atomicCandidate.payload.data.story_application_context.artifact_aliases
    : [];
  const readyFrozenAliases = frozenAliases.filter((item) => item.status === 'ready');
  const directFrozenAlias = readyFrozenAliases.find((item) => item.logical_key === atomicCandidate.payload.data.logical_key);
  const candName = String(atomicCandidate.payload.data.character?.fixed?.name || atomicCandidate.payload.data.character?.name || '').trim().normalize('NFC').toLocaleLowerCase();
  const namedFrozenAliases = directFrozenAlias ? [directFrozenAlias] : readyFrozenAliases.filter((item) => String(item.name || '').trim().normalize('NFC').toLocaleLowerCase() === candName);
  assert.ok(namedFrozenAliases.length <= 1, 'at most one matching frozen alias');
  const matchedFrozenAlias = namedFrozenAliases[0] || null;

  let atomicArtifactLogicalKey;
  let aliasBaseRev;
  if (matchedFrozenAlias) {
    atomicArtifactLogicalKey = matchedFrozenAlias.logical_key;
    aliasBaseRev = Number(matchedFrozenAlias.revision || 0);
    const dbAliasRow = await runtime.db.get('SELECT x.artifact_id, a.revision, x.metadata_revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?', [runtime.ownerId, document.id, atomicArtifactLogicalKey]);
    assert.ok(dbAliasRow, 'matched alias exists in DB');
    assert.equal(dbAliasRow.artifact_id, matchedFrozenAlias.id);
    assert.equal(dbAliasRow.revision, matchedFrozenAlias.revision);
    assert.equal(dbAliasRow.metadata_revision, matchedFrozenAlias.metadata_revision);
  } else {
    atomicArtifactLogicalKey = atomicCandidate.payload.data.logical_key;
    aliasBaseRev = 0;
    const dbAliasRow = await runtime.db.get('SELECT 1 FROM artifact_aliases WHERE owner_id=? AND document_id=? AND logical_key=?', [runtime.ownerId, document.id, atomicArtifactLogicalKey]);
    assert.equal(dbAliasRow, undefined, 'no alias in DB for unmatched candidate');
  }

  const requestsBeforeAtomicApply = characterGenerationRequestCount;

  const atomicApply = await call(`/api/v1/candidates/${encodeURIComponent(atomicCandidateId)}/apply`, {
    method: 'POST',
    body: {
      base_revision: aliasBaseRev,
      story_id: atomicStorySeed.payload.id,
      story_base_revision: lockedStoryCharacter.payload.revision,
      target_character_id: atomicStoryCharacter.id,
      replace_existing: true,
      present: false,
    },
  });
  assert.equal(atomicApply.response.status, 200, JSON.stringify(atomicApply.payload));
  assert.equal(characterGenerationRequestCount, requestsBeforeAtomicApply, 'candidate apply never calls provider');

  const atomicCandidateAfter = await call(`/api/v1/candidates/${encodeURIComponent(atomicCandidateId)}`);
  assert.equal(atomicCandidateAfter.payload.status, 'applied');
  assert.equal(atomicCandidateAfter.payload.data.application.story_id, atomicStorySeed.payload.id);
  assert.equal(atomicCandidateAfter.payload.data.application.story_revision, lockedStoryCharacter.payload.revision + 1);

  const atomicStoryReadback = await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}`);
  assert.equal(atomicStoryReadback.payload.revision, lockedStoryCharacter.payload.revision + 1);
  const refreshedAtomicCharacter = atomicStoryReadback.payload.state.world.characters.find((item) => String(item.id) === String(atomicStoryCharacter.id));
  assert.ok(refreshedAtomicCharacter, 'candidate refresh keeps the selected stable character ID');
  assert.equal(refreshedAtomicCharacter.fixed.description, '用户锁定的故事简介', 'candidate refresh respects a locked story field');
  assert.equal(atomicStoryReadback.payload.state.artifact_pins[atomicArtifactLogicalKey].artifact_id, atomicCandidateAfter.payload.data.application.artifact_id);

  const rollbackGeneration = await call('/api/v1/generation-jobs', {
    method: 'POST', body: { document_id: document.id, mode: 'chapter', selected_chapter_indices: [0], connection_id: connection.id, request_id: 'generation-atomic-rollback-1' },
  });
  assert.equal(rollbackGeneration.response.status, 202);
  const rollbackGenerationJob = await waitForJob(rollbackGeneration.payload.job_id);
  assert.equal(rollbackGenerationJob.status, 'ready', JSON.stringify(rollbackGenerationJob.error));
  const rollbackCandidateId = rollbackGenerationJob.result.candidate_ids[0];
  const rollbackStoryBase = await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}`);
  const rollbackAliasBefore = await runtime.db.get('SELECT a.id,a.revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?', [runtime.ownerId, document.id, atomicArtifactLogicalKey]);
  const rollbackArtifactCount = await runtime.db.get('SELECT COUNT(*) AS count FROM artifacts WHERE owner_id=? AND document_id=?', [runtime.ownerId, document.id]);
  const staleAtomicApply = await call(`/api/v1/candidates/${encodeURIComponent(rollbackCandidateId)}/apply`, { method: 'POST', body: { base_revision: rollbackAliasBefore.revision, story_id: atomicStorySeed.payload.id, story_base_revision: 0, target_character_id: atomicStoryCharacter.id, replace_existing: true } });
  assert.equal(staleAtomicApply.response.status, 409);
  assert.equal((await call(`/api/v1/candidates/${encodeURIComponent(rollbackCandidateId)}`)).payload.status, 'ready');
  assert.deepEqual(await runtime.db.get('SELECT a.id,a.revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?', [runtime.ownerId, document.id, atomicArtifactLogicalKey]), rollbackAliasBefore);

  const originalPreparedCommit = runtime.stories.commitPreparedRevision.bind(runtime.stories);
  runtime.stories.commitPreparedRevision = async (ownerId, story, state, options) => {
    const current = await runtime.stories.get(ownerId, story.id);
    await runtime.stories.edit(ownerId, story.id, { base_revision: current.revision, target: 'world', patch: { time: '并发修订' } });
    return originalPreparedCommit(ownerId, story, state, options);
  };
  let racedAtomicApply;
  try {
    racedAtomicApply = await call(`/api/v1/candidates/${encodeURIComponent(rollbackCandidateId)}/apply`, { method: 'POST', body: { base_revision: rollbackAliasBefore.revision, story_id: atomicStorySeed.payload.id, story_base_revision: rollbackStoryBase.payload.revision, target_character_id: atomicStoryCharacter.id, replace_existing: true } });
  } finally {
    runtime.stories.commitPreparedRevision = originalPreparedCommit;
  }
  assert.equal(racedAtomicApply.response.status, 409, JSON.stringify(racedAtomicApply.payload));
  assert.equal((await call(`/api/v1/candidates/${encodeURIComponent(rollbackCandidateId)}`)).payload.status, 'ready', 'a failed story CAS leaves the candidate ready');
  assert.deepEqual(await runtime.db.get('SELECT a.id,a.revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?', [runtime.ownerId, document.id, atomicArtifactLogicalKey]), rollbackAliasBefore, 'a failed story CAS rolls back the artifact alias update');
  assert.deepEqual(await runtime.db.get('SELECT COUNT(*) AS count FROM artifacts WHERE owner_id=? AND document_id=?', [runtime.ownerId, document.id]), rollbackArtifactCount, 'a failed story CAS rolls back the inserted artifact');
  const storyAfterRollbackRace = await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}`);
  assert.equal(storyAfterRollbackRace.payload.state.world.time, '并发修订', 'only the competing story edit is committed');

  const storyBeforeSecondGen = (await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}`)).payload;
  const recoverableStoryGeneration = await call('/api/v1/generation-jobs', {
    method: 'POST', body: { document_id: document.id, story_id: atomicStorySeed.payload.id, mode: 'chapter', selected_chapter_indices: [0], connection_id: connection.id, request_id: 'generation-atomic-recover-1' },
  });
  assert.equal(recoverableStoryGeneration.response.status, 202);
  const recoverableGenerationJob = await waitForJob(recoverableStoryGeneration.payload.job_id);
  assert.equal(recoverableGenerationJob.status, 'ready');
  assert.deepEqual(recoverableGenerationJob.result.applications, []);
  const recoverableCandidateId = recoverableGenerationJob.result.candidate_ids[0];
  const recoverableCandidate = await call(`/api/v1/candidates/${encodeURIComponent(recoverableCandidateId)}`);
  assert.equal(recoverableCandidate.payload.status, 'ready', 'generation completion without auto-apply preserves candidate ready');
  const storyAfterSecondGen = (await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}`)).payload;
  assert.equal(storyAfterSecondGen.revision, storyBeforeSecondGen.revision, 'generation does not change story revision');

  const recoveryConcurrentEdit = await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}/edits`, {
    method: 'POST',
    body: { base_revision: storyAfterSecondGen.revision, target: 'world', patch: { time: '重试期间的并发修订' } },
  });
  assert.equal(recoveryConcurrentEdit.response.status, 200, JSON.stringify(recoveryConcurrentEdit.payload));
  const concurrentRevision = recoveryConcurrentEdit.payload.revision;
  const storyAfterRecoverableConflict = (await call(`/api/v1/stories/${encodeURIComponent(atomicStorySeed.payload.id)}`)).payload;
  assert.equal(storyAfterRecoverableConflict.revision, concurrentRevision);
  assert.equal(storyAfterRecoverableConflict.state.world.time, '重试期间的并发修订');

  const requestsBeforeRecoveryApplies = characterGenerationRequestCount;

  const staleBaseRejected = await call(`/api/v1/candidates/${encodeURIComponent(recoverableCandidateId)}/apply`, { method: 'POST', body: { base_revision: rollbackAliasBefore.revision, story_id: atomicStorySeed.payload.id, story_base_revision: storyBeforeSecondGen.revision, target_character_id: atomicStoryCharacter.id } });
  assert.equal(staleBaseRejected.response.status, 409, 'stale story base revision is rejected with 409');
  assert.equal((await call(`/api/v1/candidates/${encodeURIComponent(recoverableCandidateId)}`)).payload.status, 'ready');
  const aliasAfterStale = await runtime.db.get('SELECT a.revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?', [runtime.ownerId, document.id, atomicArtifactLogicalKey]);
  assert.equal(aliasAfterStale.revision, rollbackAliasBefore.revision, 'alias unchanged after stale apply failure');

  const frozenRetryRejected = await call(`/api/v1/candidates/${encodeURIComponent(recoverableCandidateId)}/apply`, { method: 'POST', body: { base_revision: rollbackAliasBefore.revision, story_id: atomicStorySeed.payload.id, story_base_revision: concurrentRevision, target_character_id: atomicStoryCharacter.id } });
  assert.equal(frozenRetryRejected.response.status, 409, 'a stale candidate cannot silently rebase');
  assert.equal((await call(`/api/v1/candidates/${encodeURIComponent(recoverableCandidateId)}`)).payload.status, 'ready');

  const explicitlyRebasedApply = await call(`/api/v1/candidates/${encodeURIComponent(recoverableCandidateId)}/apply`, { method: 'POST', body: { base_revision: rollbackAliasBefore.revision, story_id: atomicStorySeed.payload.id, story_base_revision: concurrentRevision, allow_story_rebase: true, target_character_id: atomicStoryCharacter.id } });
  assert.equal(explicitlyRebasedApply.response.status, 200, JSON.stringify(explicitlyRebasedApply.payload));
  assert.equal(characterGenerationRequestCount, requestsBeforeRecoveryApplies, 'candidate apply attempts never call provider');
  assert.equal(explicitlyRebasedApply.payload.story.state.world.time, '重试期间的并发修订', 'explicit candidate recovery preserves the concurrent story edit');
  assert.equal(explicitlyRebasedApply.payload.story.state.world.characters.find((item) => String(item.id) === String(atomicStoryCharacter.id)).fixed.description, '用户锁定的故事简介');
  assert.equal((await call(`/api/v1/candidates/${encodeURIComponent(recoverableCandidateId)}`)).payload.status, 'applied');
  const aliasAfterSuccess = await runtime.db.get('SELECT a.revision FROM artifact_aliases x JOIN artifacts a ON a.id=x.artifact_id WHERE x.owner_id=? AND x.document_id=? AND x.logical_key=?', [runtime.ownerId, document.id, atomicArtifactLogicalKey]);
  assert.ok(aliasAfterSuccess.revision > rollbackAliasBefore.revision, 'alias revision advanced only on successful apply');

  const stalePreparation = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}/prepare-characters`, { method:'POST',body:{base_revision:-1} });
  assert.equal(stalePreparation.response.status,409,JSON.stringify(stalePreparation.payload));
  const sourceMap = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}/source-map`);
  assert.equal(sourceMap.response.status,200,JSON.stringify(sourceMap.payload));
  assert.equal(sourceMap.payload.story_revision,inferenceStory.revision);
  assert.ok(sourceMap.payload.chapters.some((chapter)=>chapter.current_ranges.length>0));
  const rosterAsset=await fetch(`${base}/assets/roleplay-roster-view.mjs`);assert.equal(rosterAsset.status,200);
  const intimacyAsset=await fetch(`${base}/assets/intimacy-editor.mjs`);assert.equal(intimacyAsset.status,200);

  const inferenceCharacterId = inferenceStory.state.world.characters[0].id;
  const inferenceQueued = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}/character-inferences`, {
    method: 'POST', body: { character_id: inferenceCharacterId, field: 'temporary.pose.upper', base_revision: inferenceStory.revision, connection_id: connection.id, request_id: 'story-field-inference-1' },
  });
  assert.equal(inferenceQueued.response.status, 202, JSON.stringify(inferenceQueued.payload));
  runtime.queue.wake();
  let inferenceJob;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    inferenceJob = (await call(`/api/v1/jobs/${encodeURIComponent(inferenceQueued.payload.job_id)}`)).payload;
    if (['ready', 'failed', 'cancelled'].includes(inferenceJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(inferenceJob.status, 'ready', JSON.stringify(inferenceJob.error));
  assert.equal(inferenceJob.result.value, '握着旧车票');
  assert.equal(inferenceJob.result.citations[0].quote, '阿青站在窗边，手里握着一张旧车票。');
  assert.equal(inferenceJob.request.source_text, undefined, 'queued jobs keep source coordinates, not duplicated raw text');
  const recoverableInference = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}/character-inferences?character_id=${encodeURIComponent(inferenceCharacterId)}`);
  assert.equal(recoverableInference.response.status, 200);
  assert.equal(recoverableInference.payload.id, inferenceJob.id, 'the latest unapplied candidate can be recovered after reopening the card');
  assert.equal(recoverableInference.payload.request.field, 'temporary.pose.upper');
  assert.equal(recoverableInference.payload.request.connection_snapshot, undefined, 'recovery returns only preview fields, not connection metadata');
  const inferencePreviewStory = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}`);
  assert.equal(inferencePreviewStory.payload.revision, inferenceStory.revision, 'previewing a field candidate must not write a story revision');
  assert.equal(inferencePreviewStory.payload.state.world.characters[0].temporary.pose.upper, '');
  const inferenceApplied = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}/character-inferences/${encodeURIComponent(inferenceJob.id)}/apply`, {
    method: 'POST', body: { base_revision: inferenceStory.revision },
  });
  assert.equal(inferenceApplied.response.status, 200, JSON.stringify(inferenceApplied.payload));
  assert.equal(inferenceApplied.payload.story.revision, inferenceStory.revision + 1);
  assert.equal(inferenceApplied.payload.story.state.world.characters[0].temporary.pose.upper, '握着旧车票');
  const inferenceCharacter = inferenceApplied.payload.story.state.world.characters[0];
  const poseObservations = inferenceCharacter.extra.chuanshu.character_state.observations.filter((item) => item.field === 'temporary.pose.upper');
  assert.ok(poseObservations.some((item) => item.certainty === 'initial'), 'the initial state remains in history after a later inference');
  const inferenceObservation = poseObservations.at(-1);
  assert.equal(inferenceObservation.certainty, 'inferred');
  assert.equal(inferenceObservation.origin, 'generation');
  assert.ok(inferenceObservation.evidence_refs.some((item) => item.startsWith('src_')));
  assert.ok(Object.values(inferenceCharacter.extra.chuanshu.source_evidence).some((item) => item.quote === inferenceJob.result.citations[0].quote));
  const inferenceReadback = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}`);
  assert.equal(inferenceReadback.payload.revision, inferenceStory.revision + 1);
  assert.equal(inferenceReadback.payload.state.world.characters[0].temporary.pose.upper, '握着旧车票');
  assert.equal(inferenceReadback.payload.state.world.characters[0].extra.chuanshu.character_state.observations.findLast((item) => item.field === 'temporary.pose.upper').certainty, 'inferred');
  const repeatedInferenceApply = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}/character-inferences/${encodeURIComponent(inferenceJob.id)}/apply`, {
    method: 'POST', body: { base_revision: inferenceStory.revision },
  });
  assert.equal(repeatedInferenceApply.response.status, 200);
  assert.equal(repeatedInferenceApply.payload.story.revision, inferenceStory.revision + 1, 'reapplying a recorded inference does not create a duplicate story revision');
  const recoveredAfterApply = await call(`/api/v1/stories/${encodeURIComponent(inferenceStory.id)}/character-inferences?character_id=${encodeURIComponent(inferenceCharacterId)}`);
  assert.equal(recoveredAfterApply.payload, null, 'applied candidates are not restored as pending previews');

  const preparation = await call('/api/v1/preparation-jobs', {
    method: 'POST', body: { document_id: document.id, document_revision: document.source_revision, selected_chapter_indices: [0], batch_char_limit: 12000, request_id: 'chapter-preparation-integration-1' },
  });
  assert.equal(preparation.response.status,410);
  assert.equal((await runtime.db.get("SELECT COUNT(*) n FROM jobs WHERE kind='chapter_preparation'")).n,0);

  const createdStory = await call('/api/v1/stories', {
    method: 'POST', body: { workspace_id: workspace.id, document_id: document.id, start_chapter_index: 0, artifact_ids: [card.payload.id], world: {
      prompt: '旁白简练，角色尊重已展示的原文。',
      generationStrategy: { source_fidelity: 'strict', npc_policy: 'source_and_player', pacing: 'slow' },
      worldbook: [{ id: 'ticket-lore', text: '车票上的字迹可能是关键线索。' }],
      skills: [{ id: 'careful-observation', name: '仔细观察' }], decisionCards: [{ id: 'ask-ticket', title: '询问车票来历' }],
      events: [{ id: 'event-car', title: '查清车票来历', status: 'available', counter: 1 }], records: [{ text: '玩家刚从门外进入。' }],
      memories: [{ text: '阿青此前提过旧车票。' }], eventJumpState: { current: 'ticket-line' }, eventStoryState: { active: true },
    } },
  });
  assert.equal(createdStory.response.status, 201);
  const story = createdStory.payload;
  const legacyRule = { title: '旧版线索门控', content: '只有检查车票时才提醒玩家这条线索。', triggers: ['检查车票'], enabled: true, source_range: { chapter_index: 0, start: 0, end: 8 } };
  const rulesStorySeed = await call('/api/v1/stories', { method: 'POST', body: {
    workspace_id: workspace.id, document_id: document.id, start_chapter_index: 0, characters: [],
    world: { decisionCards: { 'legacy-ticket-rule': legacyRule } },
  } });
  assert.equal(rulesStorySeed.response.status, 201, JSON.stringify(rulesStorySeed.payload));
  const rulesStory = rulesStorySeed.payload;
  const initialRules = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/decision-cards`);
  assert.equal(initialRules.response.status, 200);
  assert.deepEqual(initialRules.payload.decision_cards, [{ ...legacyRule, id: 'legacy-ticket-rule' }]);
  const decisionTemplate = await call('/api/v1/character-templates', { method: 'POST', body: {
    name: '谨慎调查规则', kind: 'decision', data: { name: '谨慎调查', instructions: '先核对已确认的线索，不把猜测记录成事实。', state: { attempts: 0, clues: ['旧车票'] } },
  } });
  assert.equal(decisionTemplate.response.status, 201, JSON.stringify(decisionTemplate.payload));
  const decisionInstance = await call(`/api/v1/character-templates/${encodeURIComponent(decisionTemplate.payload.id)}/instantiate`, { method: 'POST', body: {
    story_id: rulesStory.id, base_revision: rulesStory.revision, request_id: 'rule-template-instance-1',
  } });
  assert.equal(decisionInstance.response.status, 201, JSON.stringify(decisionInstance.payload));
  assert.equal(decisionInstance.payload.decision_card.name, '谨慎调查');
  assert.equal(decisionInstance.payload.decision_card.enabled, true);
  assert.deepEqual(decisionInstance.payload.decision_card.state, { attempts: 0, clues: ['旧车票'] });
  const decisionTemplateRevision2 = await call(`/api/v1/character-templates/${encodeURIComponent(decisionTemplate.payload.id)}`, { method: 'PATCH', body: {
    name: '谨慎调查规则新版', kind: 'decision', base_revision: decisionTemplate.payload.current_revision,
    data: { name: '谨慎调查新版', instructions: '检查线索后再确认结论。', state: { attempts: 1, clues: ['车票背面'] } },
  } });
  assert.equal(decisionTemplateRevision2.response.status, 200, JSON.stringify(decisionTemplateRevision2.payload));
  const retryDecisionInstance = await call(`/api/v1/character-templates/${encodeURIComponent(decisionTemplate.payload.id)}/instantiate`, { method: 'POST', body: {
    story_id: rulesStory.id, base_revision: rulesStory.revision, request_id: 'rule-template-instance-1',
  } });
  assert.equal(retryDecisionInstance.response.status, 200);
  assert.equal(retryDecisionInstance.payload.decision_card.id, decisionInstance.payload.decision_card.id);
  assert.equal(retryDecisionInstance.payload.revision, decisionInstance.payload.revision);
  assert.equal(retryDecisionInstance.payload.decision_card.instructions, '先核对已确认的线索，不把猜测记录成事实。', 'a retry returns the original frozen template instance after the source template changes');
  const canonicalCardId = decisionInstance.payload.decision_card.id;
  const updatedDecisionCard = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/decision-cards/${encodeURIComponent(canonicalCardId)}`, {
    method: 'PATCH', body: { base_revision: decisionInstance.payload.revision, patch: { name: '先查证再行动', enabled: false } },
  });
  assert.equal(updatedDecisionCard.response.status, 200, JSON.stringify(updatedDecisionCard.payload));
  assert.equal(updatedDecisionCard.payload.decision_card.name, '先查证再行动');
  assert.equal(updatedDecisionCard.payload.decision_card.enabled, false);
  const legacyToggled = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/decision-cards/legacy-ticket-rule`, {
    method: 'PATCH', body: { base_revision: updatedDecisionCard.payload.revision, patch: { enabled: false } },
  });
  assert.equal(legacyToggled.response.status, 200, JSON.stringify(legacyToggled.payload));
  const rulesStoryReadback = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`);
  assert.deepEqual(rulesStoryReadback.payload.state.world.decisionCards['legacy-ticket-rule'], { ...legacyRule, enabled: false });
  assert.equal(rulesStoryReadback.payload.state.world.decisionCards[canonicalCardId].name, '先查证再行动');
  const deletedDecisionCard = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/decision-cards/${encodeURIComponent(canonicalCardId)}`, {
    method: 'DELETE', body: { base_revision: legacyToggled.payload.revision },
  });
  assert.equal(deletedDecisionCard.response.status, 200, JSON.stringify(deletedDecisionCard.payload));
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload.state.world.decisionCards[canonicalCardId], undefined);
  assert.deepEqual((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload.state.world.decisionCards['legacy-ticket-rule'], { ...legacyRule, enabled: false });
  const commandBase = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const commandBody = {
    request_id: 'story-authoring-batch-1', base_revision: commandBase.revision,
    commands: [
      { id: 'create-batch-rule', op: 'create', entity_type: 'decision_card', entity_id: 'batch-rule', patch: { name: '批量规则', instructions: '先核对来源再行动。', state: { checks: 0 } } },
      { id: 'update-batch-rule', op: 'update', entity_type: 'decision_card', entity_id: 'batch-rule', patch: { enabled: false, state: { checks: 1 } } },
    ],
  };
  const previewCommands = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: { ...commandBody, dry_run: true } });
  assert.equal(previewCommands.response.status, 200, JSON.stringify(previewCommands.payload));
  assert.equal(previewCommands.payload.dry_run, true);
  assert.equal(previewCommands.payload.frozen.revision_id, commandBase.current_revision_id);
  assert.equal(previewCommands.payload.changes.length, 2);
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload.revision, commandBase.revision, 'dry-run does not create a story revision');
  const appliedCommands = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: commandBody });
  assert.equal(appliedCommands.response.status, 200, JSON.stringify(appliedCommands.payload));
  assert.equal(appliedCommands.payload.story.revision, commandBase.revision + 1, 'the full batch commits one story revision');
  assert.equal(appliedCommands.payload.story.state.world.decisionCards['batch-rule'].enabled, false);
  assert.deepEqual(appliedCommands.payload.receipt.command_ids, ['create-batch-rule', 'update-batch-rule']);
  assert.equal(appliedCommands.payload.receipt.already_applied, false);
  assert.equal(appliedCommands.payload.receipt.undoable, false);
  assert.equal(appliedCommands.payload.receipt.undo_reason, 'multi_command_batch');
  assert.equal(appliedCommands.payload.receipt.changes.length, 2);
  const retriedCommands = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: commandBody });
  assert.equal(retriedCommands.response.status, 200, JSON.stringify(retriedCommands.payload));
  assert.equal(retriedCommands.payload.receipt.already_applied, true);
  assert.equal(retriedCommands.payload.story.revision, appliedCommands.payload.story.revision);
  const batchReceipt = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(commandBody.request_id)}`);
  assert.equal(batchReceipt.response.status, 200);
  assert.equal(batchReceipt.payload.status, 'applied');
  assert.equal(batchReceipt.payload.undoable, false);
  assert.equal(batchReceipt.payload.changes.length, 2);
  const batchUndo = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(commandBody.request_id)}/undo`, { method: 'POST' });
  assert.equal(batchUndo.response.status, 409);
  assert.equal(batchUndo.payload.error.code, 'authoring_undo_unavailable');
  const conflictingRequestId = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    ...commandBody, commands: [{ id: 'different-command', op: 'enable', entity_type: 'decision_card', entity_id: 'batch-rule', patch: { enabled: true } }],
  } });
  assert.equal(conflictingRequestId.response.status, 409);
  const failedBatch = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    request_id: 'story-authoring-batch-invalid', base_revision: appliedCommands.payload.story.revision,
    commands: [
      { id: 'create-before-failure', op: 'create', entity_type: 'decision_card', entity_id: 'must-not-appear', patch: { name: '不应入档', instructions: '此批命令末尾会失败。', state: {} } },
      { id: 'missing-update', op: 'update', entity_type: 'decision_card', entity_id: 'missing-rule', patch: { enabled: false } },
    ],
  } });
  assert.equal(failedBatch.response.status, 404);
  const afterFailedBatch = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  assert.equal(afterFailedBatch.revision, appliedCommands.payload.story.revision);
  assert.equal(afterFailedBatch.state.world.decisionCards['must-not-appear'], undefined, 'invalid command batches make no partial changes');
  const staleCommands = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    request_id: 'story-authoring-stale', base_revision: commandBase.revision, commands: commandBody.commands,
  } });
  assert.equal(staleCommands.response.status, 409);
  const typedBase = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const typedCommands = {
    request_id: 'story-authoring-typed-1', base_revision: typedBase.revision,
    commands: [
      { id: 'create-worldbook', op: 'create', entity_type: 'worldbook', entity_id: 'letter-book', patch: { name: '信件线索', pattern: '拆开信件|读出信', content: '信件正文只在实际读出后公开。', enabled: true } },
      { id: 'disable-worldbook', op: 'enable', entity_type: 'worldbook', entity_id: 'letter-book', patch: { enabled: false } },
      { id: 'create-skill', op: 'create', entity_type: 'skill', entity_id: 'harbor-skill', patch: { name: '码头线索整理', instructions: '按时间顺序整理已经确认的码头线索。', triggers: ['码头'], enabled: true } },
      { id: 'edit-skill', op: 'update', entity_type: 'skill', entity_id: 'harbor-skill', patch: { instructions: '按时间顺序整理并标注来源的码头线索。' } },
      { id: 'create-record', op: 'create', entity_type: 'record', entity_id: 'record-ticket', patch: { title: '车票记录', content: '玩家检查了车票背面。', source: 'manual' } },
      { id: 'edit-record', op: 'update', entity_type: 'record', entity_id: 'record-ticket', patch: { content: '玩家核对了车票背面的日期。' } },
      { id: 'create-memory', op: 'create', entity_type: 'memory', entity_id: 'memory-ticket', patch: { text: '阿青记得车票背面的日期。', importance: 70, source: 'manual' } },
      { id: 'edit-memory', op: 'update', entity_type: 'memory', entity_id: 'memory-ticket', patch: { importance: 80 } },
      { id: 'create-root-event', op: 'create', entity_type: 'event', entity_id: 'ticket-found', patch: { title: '发现车票', description: '玩家找到旧车票。', status: 'available' } },
      { id: 'create-followup-event', op: 'create', entity_type: 'event', entity_id: 'ticket-verified', patch: { title: '核实车票', description: '核实车票日期。', status: 'pending', prerequisite_event_ids: ['ticket-found'] } },
      { id: 'create-schedule', op: 'create', entity_type: 'schedule', entity_id: 'harbor-round', patch: { name: '码头巡查', enabled: true, targetRoles: ['学生'], days: [1, 3], timeRange: { start: '08:00', end: '09:00' }, expectedBehavior: '核对公告栏', activityTag: '巡查', refreshPolicy: 'rule' } },
      { id: 'edit-schedule', op: 'update', entity_type: 'schedule', entity_id: 'harbor-round', patch: { timeRange: { start: '09:00', end: '10:00' } } },
      { id: 'create-author-message', op: 'create', entity_type: 'message', entity_id: 'opening-note', patch: { role: 'assistant', type: 'author_message', content: '开场旁白初稿。' } },
      { id: 'edit-author-message', op: 'update', entity_type: 'message', entity_id: 'opening-note', patch: { content: '修正后的开场旁白。' } },
      { id: 'edit-world-profile', op: 'update', entity_type: 'world_profile', entity_id: 'world', patch: { background: '故事作者背景。' } },
      { id: 'edit-player-profile', op: 'update', entity_type: 'player_profile', entity_id: 'player', patch: { behavior: '在码头等候。' } },
    ],
  };
  const typedPreview = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: { ...typedCommands, dry_run: true } });
  assert.equal(typedPreview.response.status, 200, JSON.stringify(typedPreview.payload));
  assert.equal(typedPreview.payload.changes.length, typedCommands.commands.length);
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload.revision, typedBase.revision, 'typed dry-run does not write');
  const typedApplied = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: typedCommands });
  assert.equal(typedApplied.response.status, 200, JSON.stringify(typedApplied.payload));
  assert.equal(typedApplied.payload.story.revision, typedBase.revision + 1, 'mixed authoring entities still commit one revision');
  assert.equal(typedApplied.payload.story.state.generation_epoch, typedBase.state.generation_epoch + 1, 'authoring writes invalidate prior generation epochs');
  const typedWorld = typedApplied.payload.story.state.world;
  assert.equal(typedWorld.worldbook[0].enabled, false);
  assert.equal(typedWorld.skills[0].instructions, '按时间顺序整理并标注来源的码头线索。');
  assert.equal(typedWorld.records[0].content, '玩家核对了车票背面的日期。');
  assert.equal(typedWorld.memories[0].importance, 80);
  assert.equal(typedWorld.events['ticket-verified'].prerequisite_event_ids[0], 'ticket-found');
  assert.deepEqual(typedWorld.schedules[0].timeRange, { start: '09:00', end: '10:00' });
  assert.deepEqual(typedWorld.schedules[0].days, [1, 3]);
  assert.equal(typedWorld.messages.find((message) => message.id === 'opening-note').content, '修正后的开场旁白。');
  assert.equal(typedWorld.messages.find((message) => message.id === 'opening-note').role, 'assistant', 'message text edit preserves its speaker role');
  assert.equal(typedWorld.messages.find((message) => message.id === 'opening-note').turn_id, undefined, 'authoring message edits do not invent a turn id');
  assert.equal(typedWorld.background, '故事作者背景。');
  assert.equal(typedWorld.player.behavior, '在码头等候。');
  const referencedEventDelete = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    request_id: 'story-authoring-event-referenced', base_revision: typedApplied.payload.story.revision,
    commands: [{ id: 'delete-referenced-event', op: 'delete', entity_type: 'event', entity_id: 'ticket-found' }],
  } });
  assert.equal(referencedEventDelete.response.status, 409);
  assert.equal(referencedEventDelete.payload.error.details.references[0].path, 'world.events.ticket-verified.prerequisite_event_ids');
  const deleteEventBatch = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    request_id: 'story-authoring-event-delete-1', base_revision: typedApplied.payload.story.revision,
    commands: [
      { id: 'delete-child-event', op: 'delete', entity_type: 'event', entity_id: 'ticket-verified' },
      { id: 'delete-root-event', op: 'delete', entity_type: 'event', entity_id: 'ticket-found' },
    ],
  } });
  assert.equal(deleteEventBatch.response.status, 200, JSON.stringify(deleteEventBatch.payload));
  assert.deepEqual(deleteEventBatch.payload.story.state.world.events, {});
  const beforeInvalidPattern = deleteEventBatch.payload.story.revision;
  const invalidPatternBatch = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    request_id: 'story-authoring-invalid-pattern-1', base_revision: beforeInvalidPattern,
    commands: [{ id: 'invalid-pattern', op: 'create', entity_type: 'worldbook', entity_id: 'broken-regex', patch: { name: '错误正则', pattern: '[', content: '不应入档。' } }],
  } });
  assert.equal(invalidPatternBatch.response.status, 422);
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload.revision, beforeInvalidPattern, 'invalid worldbook regex leaves the whole revision untouched');
  const invalidScheduleBatch = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    request_id: 'story-authoring-invalid-schedule-1', base_revision: beforeInvalidPattern,
    commands: [{ id: 'invalid-schedule', op: 'create', entity_type: 'schedule', entity_id: 'invalid-schedule', patch: { name: '无效日程', targetCharacterIds: ['missing-character'] } }],
  } });
  assert.equal(invalidScheduleBatch.response.status, 422);
  assert.equal(invalidScheduleBatch.payload.error.code, 'authoring_schedule_reference_missing');
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload.revision, beforeInvalidPattern, 'invalid schedule references leave the revision untouched');
  const deleteRecord = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: {
    request_id: 'story-authoring-delete-record', base_revision: beforeInvalidPattern,
    commands: [
      { id: 'delete-record', op: 'delete', entity_type: 'record', entity_id: 'record-ticket' },
      { id: 'delete-memory', op: 'delete', entity_type: 'memory', entity_id: 'memory-ticket' },
      { id: 'delete-opening', op: 'delete', entity_type: 'message', entity_id: 'opening-note' },
      { id: 'delete-skill', op: 'delete', entity_type: 'skill', entity_id: 'harbor-skill' },
      { id: 'delete-schedule', op: 'delete', entity_type: 'schedule', entity_id: 'harbor-round' },
    ],
  } });
  assert.equal(deleteRecord.response.status, 200, JSON.stringify(deleteRecord.payload));
  assert.deepEqual(deleteRecord.payload.story.state.world.records, []);
  assert.deepEqual(deleteRecord.payload.story.state.world.memories, []);
  assert.deepEqual(deleteRecord.payload.story.state.world.messages.filter((message) => message.id === 'opening-note'), []);
  assert.deepEqual(deleteRecord.payload.story.state.world.skills, []);
  assert.deepEqual(deleteRecord.payload.story.state.world.schedules, []);
  const undoBase = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const singleEditBody = {
    request_id: 'story-authoring-single-undo', base_revision: undoBase.revision,
    commands: [{ id: 'rename-batch-rule', op: 'update', entity_type: 'decision_card', entity_id: 'batch-rule', patch: { name: '撤销前名称' } }],
  };
  const singleEdit = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: singleEditBody });
  assert.equal(singleEdit.response.status, 200, JSON.stringify(singleEdit.payload));
  assert.equal(singleEdit.payload.receipt.undoable, true);
  assert.equal(singleEdit.payload.receipt.changes[0].before.name, '批量规则');
  assert.equal(singleEdit.payload.receipt.changes[0].after.name, '撤销前名称');
  const singleReceipt = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(singleEditBody.request_id)}`);
  assert.equal(singleReceipt.response.status, 200);
  assert.deepEqual(singleReceipt.payload.changes[0].before, singleEdit.payload.receipt.changes[0].before);
  const singleUndo = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(singleEditBody.request_id)}/undo`, { method: 'POST' });
  assert.equal(singleUndo.response.status, 200, JSON.stringify(singleUndo.payload));
  assert.equal(singleUndo.payload.story.revision, singleEdit.payload.story.revision + 1);
  assert.equal(singleUndo.payload.story.state.world.decisionCards['batch-rule'].name, '批量规则');
  const singleUndoRetry = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(singleEditBody.request_id)}/undo`, { method: 'POST' });
  assert.equal(singleUndoRetry.response.status, 200);
  assert.equal(singleUndoRetry.payload.undo.already_applied, true);
  assert.equal(singleUndoRetry.payload.story.revision, singleUndo.payload.story.revision, 'repeating undo does not create another revision');
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(singleEditBody.request_id)}`)).payload.status, 'undone');
  const staleUndoBase = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const staleUndoBody = {
    request_id: 'story-authoring-stale-undo', base_revision: staleUndoBase.revision,
    commands: [{ id: 'rename-before-conflict', op: 'update', entity_type: 'decision_card', entity_id: 'batch-rule', patch: { name: '并发前名称' } }],
  };
  const staleUndoApplied = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: staleUndoBody });
  assert.equal(staleUndoApplied.payload.receipt.undoable, true);
  const concurrentUndoEdit = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/edits`, { method: 'POST', body: {
    base_revision: staleUndoApplied.payload.story.revision, target: 'world', patch: { timeNote: '并发编辑保留' },
  } });
  assert.equal(concurrentUndoEdit.response.status, 200);
  const staleUndoAttempt = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(staleUndoBody.request_id)}/undo`, { method: 'POST' });
  assert.equal(staleUndoAttempt.response.status, 409);
  assert.equal(staleUndoAttempt.payload.error.code, 'story_revision_conflict');
  const staleUndoReadback = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  assert.equal(staleUndoReadback.state.world.decisionCards['batch-rule'].name, '并发前名称');
  assert.equal(staleUndoReadback.state.world.timeNote, '并发编辑保留');
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands/${encodeURIComponent(staleUndoBody.request_id)}`)).payload.status, 'applied');
  const receiptList = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands?limit=50`);
  assert.equal(receiptList.response.status, 200);
  assert.ok(receiptList.payload.receipts.some((receipt) => receipt.request_id === singleEditBody.request_id && receipt.status === 'undone'));
  const previewOnlyBase = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const previewOnlyCommands = [
    { id: 'preview-only-record-a', op: 'create', entity_type: 'record', entity_id: 'preview-only-a', patch: { title: '只预览 A', content: '不会写入。' } },
    { id: 'preview-only-record-b', op: 'create', entity_type: 'record', entity_id: 'preview-only-b', patch: { title: '只预览 B', content: '不会写入。' } },
  ];
  const previewOnlyActionId = `assistant:${rulesStory.id}:preview-only-authoring:0`;
  const previewOnlyAction = await runtime.stories.appendAssistantMessages(runtime.ownerId, rulesStory.id, { base_revision: previewOnlyBase.revision, messages: [{
    id: 'preview-only-authoring', role: 'assistant', type: 'assistant_response', content: '批量修改建议。', timestamp: new Date().toISOString(),
    metadata: { mode: 'archive_assistant', unified_story: true, story_id: rulesStory.id, story_revision: previewOnlyBase.revision, apply_revision: previewOnlyBase.revision + 1, actions_stale: false, actions: [
      { type: 'authoring_commands', summary: '批量记录', commands: previewOnlyCommands },
      { type: 'authoring_commands', summary: '高影响事件', commands: [{ id: 'preview-only-event', op: 'create', entity_type: 'event', entity_id: 'preview-only-event', patch: { title: '只预览事件' } }] },
    ], applied_actions: [] },
  }] });
  const previewOnlyDryRun = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: { request_id: previewOnlyActionId, base_revision: previewOnlyAction.revision, commands: previewOnlyCommands, dry_run: true } });
  assert.equal(previewOnlyDryRun.response.status, 200);
  assert.equal(previewOnlyDryRun.payload.changes.length, 2);
  const previewOnlyApply = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/preview-only-authoring/actions/0`, { method: 'POST', body: {} });
  assert.equal(previewOnlyApply.response.status, 409);
  assert.equal(previewOnlyApply.payload.error.code, 'authoring_preview_only');
  const highImpactDryRun = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`, { method: 'POST', body: { request_id: `assistant:${rulesStory.id}:preview-only-authoring:1`, base_revision: previewOnlyAction.revision, commands: [{ id: 'preview-only-event', op: 'create', entity_type: 'event', entity_id: 'preview-only-event', patch: { title: '只预览事件' } }], dry_run: true } });
  assert.equal(highImpactDryRun.response.status, 200);
  const highImpactApply = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/preview-only-authoring/actions/1`, { method: 'POST', body: {} });
  assert.equal(highImpactApply.response.status, 409);
  assert.equal(highImpactApply.payload.error.code, 'authoring_preview_only');
  const previewOnlyReadback = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  assert.equal(previewOnlyReadback.revision, previewOnlyAction.revision, 'preview-only assistant proposals do not write');
  assert.equal(previewOnlyReadback.state.world.records.some((item) => item.id === 'preview-only-a' || item.id === 'preview-only-b'), false);
  assert.equal(previewOnlyReadback.state.world.events['preview-only-event'], undefined);
  assert.equal(await runtime.db.get('SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id IN (?,?)', [runtime.ownerId, rulesStory.id, previewOnlyActionId, `assistant:${rulesStory.id}:preview-only-authoring:1`]), null);
  const beforeAssistantRule = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const assistantRuleQueued = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages`, { method: 'POST', body: {
    content: '创建规则卡测试', request_id: 'assistant-create-rule-card-1', base_revision: beforeAssistantRule.revision,
  } });
  assert.equal(assistantRuleQueued.response.status, 202);
  runtime.queue.wake();
  let assistantRuleJob;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    assistantRuleJob = (await call(`/api/v1/jobs/${encodeURIComponent(assistantRuleQueued.payload.job_id)}`)).payload;
    if (['ready', 'failed', 'cancelled'].includes(assistantRuleJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(assistantRuleJob.status, 'ready', JSON.stringify(assistantRuleJob.error));
  const assistantRuleMessages = (await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages?limit=20`)).payload.messages;
  const assistantRuleReply = assistantRuleMessages.at(-1);
  assert.equal(assistantRuleReply.metadata.actions[0].item.enabled, true);
  const appliedAssistantRule = await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(assistantRuleReply.id)}/actions/0`, { method: 'POST', body: {} });
  assert.equal(appliedAssistantRule.response.status, 200, JSON.stringify(appliedAssistantRule.payload));
  assert.equal(appliedAssistantRule.payload.story.state.world.decisionCards[assistantRuleReply.metadata.actions[0].item.id].instructions, '先检查已确认线索，再提出行动。');
  const characterActionBase=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const characterActionQueued=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages`,{method:'POST',body:{content:'助手角色生成测试：为阿青生成完整角色卡。',request_id:'assistant-generate-character-1',base_revision:characterActionBase.revision}});
  assert.equal(characterActionQueued.response.status,202,JSON.stringify(characterActionQueued.payload));
  const characterAssistantJob=await waitForJob(characterActionQueued.payload.job_id);
  assert.equal(characterAssistantJob.status,'ready',JSON.stringify(characterAssistantJob.error));
  const characterActionMessages=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages?limit=100`)).payload.messages;
  const characterAssistantReply=characterActionMessages.at(-1);
  assert.equal(characterAssistantReply.metadata.actions[0].type,'generate_character_cards');
  const generationCallsBeforeActionPreview=characterGenerationRequestCount;
  const characterActionPreview=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(characterAssistantReply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(characterActionPreview.response.status,200,JSON.stringify(characterActionPreview.payload));
  assert.equal(characterActionPreview.payload.document_revision,document.source_revision);
  assert.ok(characterActionPreview.payload.range_count>0);
  assert.equal(characterGenerationRequestCount,generationCallsBeforeActionPreview,'assistant character scope preview never calls a provider');
  const characterActionApplied=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(characterAssistantReply.id)}/actions/0`,{method:'POST',body:{preview_id:characterActionPreview.payload.preview_id,base_revision:characterActionPreview.payload.base_revision}});
  assert.equal(characterActionApplied.response.status,202,JSON.stringify(characterActionApplied.payload));
  assert.ok(characterActionApplied.payload.operation_id);
  const characterGenerationJob=await waitForJob(characterActionApplied.payload.job_id);
  assert.equal(characterGenerationJob.status,'ready',JSON.stringify(characterGenerationJob.error));
  assert.deepEqual(characterGenerationJob.result.applications,[],JSON.stringify(characterGenerationJob.result.applications));
  const assistantCandidateId=characterGenerationJob.result.candidate_ids[0];
  const assistantCandidateBefore=(await call(`/api/v1/candidates/${encodeURIComponent(assistantCandidateId)}`)).payload;
  assert.equal(assistantCandidateBefore.status,'ready');

  const effectiveCharacterPrompt=characterGenerationRequestMessages.at(-1).filter((message)=>message.role==='system').map((message)=>message.content).join('\n');
  assert.match(effectiveCharacterPrompt,/固定资料(?:尽量)?简洁、稳定、通用/u,'assistant generation sends the concise, general profile guidance to the provider');
  assert.match(effectiveCharacterPrompt,/appearance.*颜值.*hairColor.*hairStyle/u);
  assert.match(effectiveCharacterPrompt,/body.*身材.*肩腰比例/u);
  assert.match(effectiveCharacterPrompt,/condition.*4至12字.*不写开关词、解除条件/u);
  assert.match(effectiveCharacterPrompt,/8至20字/u);
  assert.match(effectiveCharacterPrompt,/两栏合计尽量不超过30字/u);
  const sourcePayload=JSON.parse(characterGenerationRequestMessages.at(-1).findLast(m=>m.role==='user').content);
  assert.ok(sourcePayload.source_ranges.length>0);
  assert.equal(characterGenerationJob.result.source_coverage.coverage_ratio,1);
  assert.equal(characterGenerationJob.result.source_coverage.covered_chars,sourcePayload.source_ranges.reduce((sum,row)=>sum+Array.from(row.text).length,0));
  assert.ok(assistantCandidateBefore.data.citations.length>0,'source verification remains local');
  assert.doesNotMatch(effectiveCharacterPrompt,/citation_ids|field_evidence|initial_fields/u);
  for(const range of sourcePayload.source_ranges){
    assert.deepEqual(Object.keys(range),['text']);
    assert.doesNotMatch(range.text,/\[E\d+\]/u);
    assert.ok(range.text.includes('二十二岁的阿青站在窗边'));
  }
  assert.match(effectiveCharacterPrompt,/background侧重通用来历与重要关系/u,'assistant generation prompt keeps background focused on general identity and relationships');
  assert.match(effectiveCharacterPrompt,/推断\/推测\/推定/u,'assistant generation prompt keeps source-meta language out of card values');
  assert.doesNotMatch(effectiveCharacterPrompt,/固定资料.{0,40}(?:字数上限|长度上限|句数上限|一句话)/u,'assistant generation does not add an arbitrary profile-length cap');

  const characterActionReadbackBeforeApply=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  assert.equal(characterActionReadbackBeforeApply.revision,characterActionBase.revision+2,'the prompt and assistant reply each write one revision, no character added yet');
  assert.equal(characterActionReadbackBeforeApply.state.world.characters.find((item)=>item.fixed?.name==='阿青'),undefined,'roster does not have character before explicit apply');

  const characterOperationReadback=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(characterAssistantReply.id)}/operations`);
  const linkedCharacterOperation=characterOperationReadback.payload.operations.find((item)=>item.operation_id===characterActionApplied.payload.operation_id);
  assert.equal(linkedCharacterOperation.status,'completed');
  assert.deepEqual(linkedCharacterOperation.receipt,{job_id:characterGenerationJob.id,status:'completed',result:characterGenerationJob.result});
  assert.equal(linkedCharacterOperation.job.id,characterGenerationJob.id);
  assert.equal(linkedCharacterOperation.job.status,'ready','the durable operation result keeps the child job state separate');
  assert.deepEqual(linkedCharacterOperation.job.result.applications,[]);
  assert.equal((await runtime.db.get('SELECT status FROM assistant_operations WHERE operation_id=?',[characterActionApplied.payload.operation_id])).status,'completed');

  const duplicateCharacterAction=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(characterAssistantReply.id)}/actions/0`,{method:'POST',body:{preview_id:characterActionPreview.payload.preview_id,base_revision:characterActionPreview.payload.base_revision}});
  assert.equal(duplicateCharacterAction.payload.already_queued,true);
  assert.equal(duplicateCharacterAction.payload.job_id,characterGenerationJob.id,'a repeated confirmation returns the same generation job');
  assert.equal(await runtime.db.get("SELECT COUNT(*) AS count FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?",[runtime.ownerId,`assistant:${rulesStory.id}`,`assistant:${rulesStory.id}:${characterAssistantReply.id}:0`]).then((row)=>row.count),1);

  const requestsBeforeAssistantApply = characterGenerationRequestCount;
  const assistantCandidateApply = await call(`/api/v1/candidates/${encodeURIComponent(assistantCandidateId)}/apply`, {
    method: 'POST',
    body: {
      base_revision: 0,
      story_id: rulesStory.id,
      story_base_revision: characterActionReadbackBeforeApply.revision,
      replace_existing: false,
      present: false,
    },
  });
  assert.equal(assistantCandidateApply.response.status, 200, JSON.stringify(assistantCandidateApply.payload));
  assert.equal(characterGenerationRequestCount, requestsBeforeAssistantApply, 'assistant candidate apply does not call provider');

  const assistantCandidateAfter = (await call(`/api/v1/candidates/${encodeURIComponent(assistantCandidateId)}`)).payload;
  assert.equal(assistantCandidateAfter.status, 'applied');
  assert.equal(assistantCandidateAfter.data.application.story_id, rulesStory.id);
  assert.equal(assistantCandidateAfter.data.application.story_revision, characterActionReadbackBeforeApply.revision + 1);

  const characterActionReadback=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  assert.equal(characterActionReadback.revision,characterActionBase.revision+3,'prompt + reply + candidate apply = base + 3');
  const addedAssistantCharacter=characterActionReadback.state.world.characters.find((item)=>item.fixed?.name==='阿青');
  assert.ok(addedAssistantCharacter,'explicit apply adds candidate to the story roster');
  const fixedProfileText=Object.values(addedAssistantCharacter.fixed).flatMap((value)=>Array.isArray(value)?value:[value]).filter((value)=>typeof value==='string').join('\n');
  assert.doesNotMatch(fixedProfileText,/推断|推测|推定/u,'generation metadata terms do not leak into fixed character-card fields');
  assert.equal(addedAssistantCharacter.present,false,'an explicit opt-out still disables a new roster member');
  assert.equal(addedAssistantCharacter.sceneParticipation.mode,'none');
  await assert.rejects(()=>runtime.generations.previewAssistantCharacterGeneration(runtime.ownerId,rulesStory.id,characterAssistantReply.metadata.actions[0]),(error)=>error.code==='character_add_target_exists');
  const refreshLockValue='用户锁定的刷新简介';
  const beforeAssistantRefresh=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const lockedAssistantCharacter=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/edits`,{method:'POST',body:{base_revision:beforeAssistantRefresh.revision,target:'character',character_id:addedAssistantCharacter.id,patch:{fixed:{description:refreshLockValue}}}});
  assert.equal(lockedAssistantCharacter.response.status,200,JSON.stringify(lockedAssistantCharacter.payload));
  assistantRefreshTargetId=addedAssistantCharacter.id;
  const refreshQueued=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages`,{method:'POST',body:{content:'助手角色刷新测试：按名册稳定 ID 刷新阿青完整角色卡。',request_id:'assistant-refresh-character-1',base_revision:lockedAssistantCharacter.payload.revision}});
  assert.equal(refreshQueued.response.status,202,JSON.stringify(refreshQueued.payload));
  const refreshAssistantJob=await waitForJob(refreshQueued.payload.job_id);
  assert.equal(refreshAssistantJob.status,'ready',JSON.stringify(refreshAssistantJob.error));
  const refreshReply=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages?limit=100`)).payload.messages.at(-1);
  const refreshAction=refreshReply.metadata.actions[0];
  assert.equal(refreshAction.intent,'refresh');
  assert.equal(refreshAction.target_character_id,addedAssistantCharacter.id);
  const refreshSourcePreview=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(refreshSourcePreview.response.status,200,JSON.stringify(refreshSourcePreview.payload));
  assert.ok(refreshSourcePreview.payload.range_count>0);
  const refreshEnqueued=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/actions/0`,{method:'POST',body:{preview_id:refreshSourcePreview.payload.preview_id,base_revision:refreshSourcePreview.payload.base_revision}});
  assert.equal(refreshEnqueued.response.status,202,JSON.stringify(refreshEnqueued.payload));
  const refreshGenerationJob=await waitForJob(refreshEnqueued.payload.job_id);
  assert.equal(refreshGenerationJob.status,'ready',JSON.stringify(refreshGenerationJob.error));
  assert.deepEqual(refreshGenerationJob.result.applications,[],'refresh generation result applications is empty without auto-apply');
  const refreshCandidateId=refreshGenerationJob.result.candidate_ids[0];
  const refreshCandidateBefore=(await call(`/api/v1/candidates/${encodeURIComponent(refreshCandidateId)}`)).payload;
  assert.equal(refreshCandidateBefore.status,'ready');
  const refreshBeforeApply=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  assert.equal(refreshBeforeApply.revision,lockedAssistantCharacter.payload.revision+2,'generation completion does not write a story revision');
  assert.equal(refreshBeforeApply.state.world.characters.find((item)=>String(item.id)===String(addedAssistantCharacter.id)).fixed.background,'来自旧城的旅人。');
  const bypassRefreshPreview=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/actions/0`,{method:'POST',body:{candidate_id:refreshCandidateId,base_revision:refreshBeforeApply.revision}});
  assert.equal(bypassRefreshPreview.response.status,409,'the server requires a persisted diff preview before a refresh apply');
  const refreshPreview=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/actions/0/preview`,{method:'POST',body:{candidate_id:refreshCandidateId}});
  assert.equal(refreshPreview.response.status,200,JSON.stringify(refreshPreview.payload));
  assert.ok(refreshPreview.payload.changes.some((change)=>change.path==='fixed.background'&&change.before==='来自旧城的旅人。'&&change.after==='来自北方小城的旅人。'));
  assert.ok(refreshPreview.payload.preserved.some((change)=>change.path==='fixed.description'&&change.reason==='手动锁定'));
  const recoveredRefreshPreview=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/actions/0/preview`,{method:'POST',body:{candidate_id:refreshCandidateId}});
  assert.equal(recoveredRefreshPreview.response.status,200,JSON.stringify(recoveredRefreshPreview.payload));
  assert.equal(recoveredRefreshPreview.payload.preview_id,refreshPreview.payload.preview_id,'rerender recovery reuses the still-valid durable preview identity');
  const refreshApply=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/actions/0`,{method:'POST',body:{candidate_id:refreshCandidateId,preview_id:refreshPreview.payload.preview_id,base_revision:refreshPreview.payload.base_revision}});
  assert.equal(refreshApply.response.status,200,JSON.stringify(refreshApply.payload));
  assert.equal(refreshApply.payload.story.revision,refreshPreview.payload.base_revision+1);
  const refreshOperations=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/operations`);
  assert.equal(refreshOperations.payload.operations.find((item)=>item.operation_id===refreshEnqueued.payload.operation_id)?.status,'applied');
  const refreshedAssistantStory=(await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}`)).payload;
  const refreshedAssistantCharacter=refreshedAssistantStory.state.world.characters.find((item)=>String(item.id)===String(addedAssistantCharacter.id));
  assert.ok(refreshedAssistantCharacter,'refresh retains the explicitly selected stable character ID');
  assert.equal(refreshedAssistantCharacter.fixed.description,refreshLockValue,'assistant refresh preserves a user-locked fixed field');
  assert.equal(refreshedAssistantCharacter.fixed.background,'来自北方小城的旅人。','the reviewed background diff is persisted');
  assert.equal((await call(`/api/v1/candidates/${encodeURIComponent(refreshCandidateId)}`)).payload.status,'applied');
  const duplicateRefreshApply=await call(`/api/v1/stories/${encodeURIComponent(rulesStory.id)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/actions/0`,{method:'POST',body:{candidate_id:refreshCandidateId,preview_id:refreshPreview.payload.preview_id,base_revision:refreshPreview.payload.base_revision}});
  assert.equal(duplicateRefreshApply.response.status,200);
  assert.equal(duplicateRefreshApply.payload.already_applied,true,'repeating a refresh apply reads the durable application receipt without writing another revision');
  assert.equal(duplicateRefreshApply.payload.story.revision,refreshApply.payload.story.revision);
  const legacyAssistantConversation = await call('/api/v1/conversations', { method: 'POST', body: { workspace_id: workspace.id, title: '旧版助手规则卡兼容' } });
  assert.equal(legacyAssistantConversation.response.status, 201);
  const legacyAssistantQueued = await call(`/api/v1/conversations/${encodeURIComponent(legacyAssistantConversation.payload.id)}/messages`, { method: 'POST', body: {
    content: '创建规则卡测试', request_id: 'legacy-map-rule-card', mode: 'archive_assistant', story_id: rulesStory.id,
  } });
  assert.equal(legacyAssistantQueued.response.status, 202);
  runtime.queue.wake();
  let legacyAssistantJob;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    legacyAssistantJob = (await call(`/api/v1/jobs/${encodeURIComponent(legacyAssistantQueued.payload.job_id)}`)).payload;
    if (['ready', 'failed', 'cancelled'].includes(legacyAssistantJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(legacyAssistantJob.status, 'ready', JSON.stringify(legacyAssistantJob.error));
  const legacyConversationMessages = await call(`/api/v1/conversations/${encodeURIComponent(legacyAssistantConversation.payload.id)}/messages?limit=20`);
  const legacyAssistantReply = legacyConversationMessages.payload.find((message) => message.role === 'assistant');
  assert.ok(legacyAssistantReply);
  const legacyActionApplied = await call(`/api/v1/conversations/${encodeURIComponent(legacyAssistantConversation.payload.id)}/messages/${encodeURIComponent(legacyAssistantReply.id)}/actions/0`, {
    method: 'POST', body: { story_id: rulesStory.id },
  });
  assert.equal(legacyActionApplied.response.status, 200, JSON.stringify(legacyActionApplied.payload));
  assert.equal(Array.isArray(legacyActionApplied.payload.story.state.world.decisionCards), false, 'legacy assistant preserves object-map rule-card storage');
  assert.deepEqual(legacyActionApplied.payload.story.state.world.decisionCards['legacy-ticket-rule'], { ...legacyRule, enabled: false });
  const legacyCanonical = Object.values(legacyActionApplied.payload.story.state.world.decisionCards).find((item) => item?.name === '核实后再行动');
  assert.ok(legacyCanonical.id);
  assert.equal(legacyCanonical.instructions, '先检查已确认线索，再提出行动。');
  const storySummaries = await call(`/api/v1/stories?workspace_id=${workspace.id}&summary=1`);
  assert.equal(storySummaries.response.status,200);
  const summary=storySummaries.payload.find((item)=>item.id===story.id);
  assert.equal(summary.state.world.title,story.state.world.title);
  assert.equal(summary.state.cursor.chapter_title,story.state.cursor.chapter_title);
  assert.equal(summary.state.world.characters,undefined);
  assert.equal(summary.state.world.messages,undefined);
  const readOnlyStorySeed=await call('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.id,document_id:document.id,start_chapter_index:0,characters:[]}});
  assert.equal(readOnlyStorySeed.response.status,201);
  const readOnlyStory=readOnlyStorySeed.payload;
  const readOnlyPrompt='只读来源测试：请查找并引用第一章阿青在哪里；不要修改存档。';
  const readOnlyQueued=await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}/assistant-messages`,{method:'POST',body:{content:readOnlyPrompt,request_id:'story-assistant-readonly-source',base_revision:readOnlyStory.revision}});
  assert.equal(readOnlyQueued.response.status,202,JSON.stringify(readOnlyQueued.payload));runtime.queue.wake();
  let readOnlyJob;
  for(let attempt=0;attempt<80;attempt+=1){readOnlyJob=(await call(`/api/v1/jobs/${encodeURIComponent(readOnlyQueued.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(readOnlyJob.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(readOnlyJob.status,'ready',JSON.stringify(readOnlyJob.error));
  const readOnlyAfter=(await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}/assistant-messages?limit=2000`)).payload;
  const readOnlyReply=readOnlyAfter.messages.at(-1);
  assert.equal(readOnlyReply.content,'原文：“阿青站在窗边，手里握着一张旧车票。”[T1]。');
  assert.equal(readOnlyReply.metadata.action_parse_error,false);
  assert.deepEqual(readOnlyReply.metadata.actions,[]);
  assert.equal(storyAssistantReadOnlyToolChoice,'required');
  assert.deepEqual(storyAssistantStructuredOutputs,[true,true,true,true,true,true],'every unified and legacy assistant round, including character generation proposals, must request structured output');
  assert.match(storyAssistantSystemPrompt,/每个 actions 项必须是一个对象，并且必须包含 type 字段/u);
  assert.match(storyAssistantSystemPrompt,/"type":"edit_character"/u);
  assert.match(storyAssistantSystemPrompt,/generate_character_cards action/u);
  assert.deepEqual(readOnlyReply.metadata.tools_used.map((item)=>item.name),['search_source']);
  assert.ok(storyAssistantReadOnlyToolContents[0].includes('"citation_id":"T1"'));
  const exactAssistantQuote=Array.from('阿青站在窗边，手里握着一张旧车票。');
  const quotedEvidence=readOnlyReply.metadata.evidence.find((item)=>item.citation_id==='T1');
  assert.ok(quotedEvidence&&Number.isSafeInteger(quotedEvidence.start)&&Number.isSafeInteger(quotedEvidence.end)&&quotedEvidence.offset_basis==='unicode_codepoint');
  assert.equal(quotedEvidence.exact_quote,true);
  assert.equal(quotedEvidence.text,exactAssistantQuote.join(''));
  assert.equal(quotedEvidence.end-quotedEvidence.start,exactAssistantQuote.length,'quoted source ranges must be exact half-open Unicode codepoint intervals');
  assert.deepEqual(readOnlyAfter.story.state.world.characters,[],'自然语言只读回答不得写入角色状态');
  let failureBaseStory=readOnlyAfter.story;
  const assistantResponsesBeforeFailures=readOnlyAfter.messages.filter((message)=>message.type==='assistant_response').length;
  async function assertAssistantFormatFailure(prompt,requestId,expectedPrivateText){
    const queued=await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}/assistant-messages`,{method:'POST',body:{content:prompt,request_id:requestId,base_revision:failureBaseStory.revision}});
    assert.equal(queued.response.status,202,JSON.stringify(queued.payload));runtime.queue.wake();
    let job;
    for(let attempt=0;attempt<80;attempt+=1){job=(await call(`/api/v1/jobs/${encodeURIComponent(queued.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(job.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
    assert.equal(job.status,'failed',JSON.stringify(job.error));
    assert.equal(job.error?.code,'story_assistant_response_invalid');
    assert.match(job.error?.message||'',/没有提交(?:回答|回复)|没有保存回复/u);
    assert.equal(job.error?.message?.includes(expectedPrivateText),false,'format errors must not expose raw provider content or tool arguments');
    const after=(await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}/assistant-messages?limit=2000`)).payload;
    assert.equal(after.messages.filter((message)=>message.type==='assistant_response').length,assistantResponsesBeforeFailures,'invalid output must not be saved as a reply or partial action plan');
    assert.equal(after.messages.at(-1).content,prompt,'the user prompt remains available after the failed assistant response');
    assert.deepEqual(after.story.state.world.player,failureBaseStory.state.world.player,'a valid action before an invalid action must not be applied partially');
    assert.equal(after.story.revision,failureBaseStory.revision+1,'a failed parse adds only the submitted user prompt revision');
    failureBaseStory=after.story;
  }
  await assertAssistantFormatFailure('坏结构化回答测试：请查询当前状态。','story-assistant-invalid-structured','PRIVATE_RESPONSE_CANARY');
  await assertAssistantFormatFailure('坏动作计划测试：请先修改玩家行为再返回建议。','story-assistant-invalid-action-plan','PRIVATE_ACTION_CANARY');
  await assertAssistantFormatFailure('格式错误工具参数测试：请检索来源。','story-assistant-invalid-tool-arguments','PRIVATE_TOOL_CANARY');
  const lifecycleBase = (await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}`)).payload;
  const boundJobs = await Promise.all([
    runtime.jobs.enqueue(runtime.ownerId, 'delete_binding_fixture', `story:${readOnlyStory.id}`, 'session-binding', { session_id: readOnlyStory.id }),
    runtime.jobs.enqueue(runtime.ownerId, 'delete_binding_fixture', 'delete-story-binding', 'story-id-binding', { story_id: readOnlyStory.id }),
    runtime.jobs.enqueue(runtime.ownerId, 'delete_binding_fixture', 'delete-auto-apply-binding', 'auto-apply-binding', { parameters: { auto_apply_story_id: readOnlyStory.id } }),
  ]);
  const staleDelete = await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}`, { method: 'DELETE', body: { request_id: 'story-delete-stale', base_revision: lifecycleBase.revision - 1 } });
  assert.equal(staleDelete.response.status, 409);
  const deleteRequest = { request_id: 'story-delete-lifecycle-1', base_revision: lifecycleBase.revision };
  const deletedStory = await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}`, { method: 'DELETE', body: deleteRequest });
  assert.equal(deletedStory.response.status, 204);
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}`, { method: 'DELETE', body: deleteRequest })).response.status, 204);
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}`)).response.status, 404);
  const trash = await call(`/api/v1/stories/trash?workspace_id=${encodeURIComponent(workspace.id)}`);
  assert.equal(trash.response.status, 200);
  const trashedStory = trash.payload.find((item) => item.id === readOnlyStory.id);
  assert.ok(trashedStory?.deleted_at);
  assert.equal(trashedStory.revision, lifecycleBase.revision, 'soft delete preserves the last story revision');
  for (const job of boundJobs) assert.equal((await call(`/api/v1/jobs/${encodeURIComponent(job.id)}`)).payload.status, 'cancelled');
  const historyBeforeRestore = await runtime.db.all('SELECT id FROM session_revisions WHERE session_id=? ORDER BY revision', [readOnlyStory.id]);
  const restoreRequest = { request_id: 'story-restore-lifecycle-1', base_revision: trashedStory.revision };
  const restoredStory = await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}/restore`, { method: 'POST', body: restoreRequest });
  assert.equal(restoredStory.response.status, 200, JSON.stringify(restoredStory.payload));
  assert.equal(restoredStory.payload.revision, lifecycleBase.revision + 1, 'restore creates one epoch-aligned lifecycle revision');
  assert.deepEqual(restoredStory.payload.state.world, lifecycleBase.state.world, 'restore preserves the stored story world');
  const historyAfterRestore = await runtime.db.all('SELECT id FROM session_revisions WHERE session_id=? ORDER BY revision', [readOnlyStory.id]);
  assert.equal(historyAfterRestore.length, historyBeforeRestore.length + 1);
  for (const revision of historyBeforeRestore) assert.ok(historyAfterRestore.some((item) => item.id === revision.id), 'restore retains prior history revisions');
  const repeatedRestore = await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}/restore`, { method: 'POST', body: restoreRequest });
  assert.equal(repeatedRestore.response.status, 200);
  assert.equal(repeatedRestore.payload.revision, restoredStory.payload.revision);
  assert.equal((await call(`/api/v1/stories/trash?workspace_id=${encodeURIComponent(workspace.id)}`)).payload.some((item) => item.id === readOnlyStory.id), false);
  const postRestoreEdit = await call(`/api/v1/stories/${encodeURIComponent(readOnlyStory.id)}/edits`, { method: 'POST', body: { base_revision: restoredStory.payload.revision, target: 'world', patch: { timeNote: '恢复后可以继续编辑' } } });
  assert.equal(postRestoreEdit.response.status, 200, JSON.stringify(postRestoreEdit.payload));
  assert.equal(storyAssistantStructuredOutputs.at(-1),true);
  const gatedStory = await call('/api/v1/stories', {
    method: 'POST', body: { workspace_id: workspace.id, document_id: document.id, start_chapter_index: 0, require_initial_preparation: true },
  });
  assert.equal(gatedStory.response.status, 201);
  assert.equal(gatedStory.payload.state.world.roleplayPreparation,undefined);
  const gatedTurn = await call(`/api/v1/stories/${encodeURIComponent(gatedStory.payload.id)}/turns`, { method: 'POST', body: {
    turn_id: 'preparation-gate-turn', action: '开始', require_preparation: true, base_revision: gatedStory.payload.revision, branch_id: gatedStory.payload.current_branch_id,
  } });
  assert.equal(gatedTurn.response.status,202,JSON.stringify(gatedTurn.payload));
  await waitForJob(gatedTurn.payload.job_id);
  gatedStory.payload=await runtime.stories.get(runtime.ownerId,gatedStory.payload.id);
  const forgedWorldBypass = await call(`/api/v1/stories/${encodeURIComponent(gatedStory.payload.id)}/edits`, { method: 'POST', body: {
    base_revision: gatedStory.payload.revision, target: 'world', patch: { roleplayPreparation: { bypassed: true } },
  } });
  assert.equal(forgedWorldBypass.response.status, 400, 'the general world editor cannot mutate the runtime-owned preparation gate');
  const preparationBypass = await call(`/api/v1/stories/${encodeURIComponent(gatedStory.payload.id)}/edits`, { method: 'POST', body: {
    base_revision: gatedStory.payload.revision, target: 'roleplay_preparation', patch: { bypassed: true },
  } });
  assert.equal(preparationBypass.response.status,400);
  const unpreparedStory = await call('/api/v1/stories', {
    method: 'POST', body: { workspace_id: workspace.id, document_id: document.id, start_chapter_index: 0 },
  });
  assert.equal(unpreparedStory.response.status, 201);
  assert.equal(unpreparedStory.payload.state.world.roleplayPreparation, undefined);
  for (const invalidBaseRevision of [String(unpreparedStory.payload.revision), true]) {
    const invalidEditRevision = await call(`/api/v1/stories/${encodeURIComponent(unpreparedStory.payload.id)}/edits`, { method: 'POST', body: {
      base_revision: invalidBaseRevision, target: 'roleplay_preparation', patch: { bypassed: true },
    } });
    assert.equal(invalidEditRevision.response.status, 400);
    assert.equal(invalidEditRevision.payload.error.code, 'story_revision_invalid');
  }
  const stringPreparationIndex = await call(`/api/v1/stories/${encodeURIComponent(unpreparedStory.payload.id)}/edits`, { method: 'POST', body: {
    base_revision: unpreparedStory.payload.revision,
    target: 'roleplay_preparation',
    patch: { source_revision: unpreparedStory.payload.state.source_binding.document_revision, initial_chapter_indices: ['0', 1], bypassed: false },
  } });
  assert.equal(stringPreparationIndex.response.status, 400);
  assert.equal(stringPreparationIndex.payload.error.code, 'story_edit_target_invalid');
  const stalePreparationInitialization = await call(`/api/v1/stories/${encodeURIComponent(unpreparedStory.payload.id)}/edits`, { method: 'POST', body: {
    base_revision: unpreparedStory.payload.revision,
    target: 'roleplay_preparation',
    patch: { source_revision: 'stale-source-revision', initial_chapter_indices: [0, 1], bypassed: false },
  } });
  assert.equal(stalePreparationInitialization.response.status,400);
  assert.equal(stalePreparationInitialization.payload.error.code, 'story_edit_target_invalid');
  const nonAdjacentBookStory = await call('/api/v1/stories', {
    method: 'POST', body: { workspace_id: workspace.id, document_id: longBook.payload.document.id, start_chapter_index: 0 },
  });
  assert.equal(nonAdjacentBookStory.response.status, 201);
  for (const invalidIndices of [[0, 2], [1, 0]]) {
    const invalidPreparationRange = await call(`/api/v1/stories/${encodeURIComponent(nonAdjacentBookStory.payload.id)}/edits`, { method: 'POST', body: {
      base_revision: nonAdjacentBookStory.payload.revision,
      target: 'roleplay_preparation',
      patch: { source_revision: nonAdjacentBookStory.payload.state.source_binding.document_revision, initial_chapter_indices: invalidIndices, bypassed: false },
    } });
    assert.equal(invalidPreparationRange.response.status, 400);
    assert.equal(invalidPreparationRange.payload.error.code, 'story_edit_target_invalid');
  }
  const concurrentPreparationBase = nonAdjacentBookStory.payload;
  const concurrentPreparationPatch = {
    base_revision: concurrentPreparationBase.revision,
    target:'world',
    patch:{timeNote:'并发保存时间标记'},
  };
  let concurrentStoryReadCount = 0;
  let releaseConcurrentStoryReads;
  const concurrentStoryReads = new Promise((resolve) => { releaseConcurrentStoryReads = resolve; });
  const originalStoryGet = runtime.stories.get.bind(runtime.stories);
  runtime.stories.get = async (ownerId, sessionId) => {
    const result = await originalStoryGet(ownerId, sessionId);
    if (sessionId === concurrentPreparationBase.id && concurrentStoryReadCount < 2) {
      concurrentStoryReadCount += 1;
      if (concurrentStoryReadCount === 2) releaseConcurrentStoryReads();
      await concurrentStoryReads;
    }
    return result;
  };
  let concurrentPreparationResults;
  try {
    concurrentPreparationResults = await Promise.all([
      call(`/api/v1/stories/${encodeURIComponent(concurrentPreparationBase.id)}/edits`, { method: 'POST', body: concurrentPreparationPatch }),
      call(`/api/v1/stories/${encodeURIComponent(concurrentPreparationBase.id)}/edits`, { method: 'POST', body: concurrentPreparationPatch }),
    ]);
  } finally {
    delete runtime.stories.get;
  }
  assert.equal(concurrentStoryReadCount, 2, 'both requests captured the same parent revision before either edit could commit');
  assert.deepEqual(concurrentPreparationResults.map((result) => result.response.status).sort(), [200, 409]);
  const concurrentPreparationWinner = concurrentPreparationResults.find((result) => result.response.status === 200);
  const concurrentPreparationLoser = concurrentPreparationResults.find((result) => result.response.status === 409);
  assert.equal(concurrentPreparationLoser.payload.error.code, 'story_revision_conflict');
  assert.equal(concurrentPreparationWinner.payload.revision, concurrentPreparationBase.revision + 1);
  assert.equal(concurrentPreparationWinner.payload.state.world.timeNote,'并发保存时间标记');
  const concurrentPreparationReadback = await call(`/api/v1/stories/${encodeURIComponent(concurrentPreparationBase.id)}`);
  assert.equal(concurrentPreparationReadback.payload.revision, concurrentPreparationBase.revision + 1);
  assert.equal(concurrentPreparationReadback.payload.state.world.timeNote,'并发保存时间标记');
  const initializedPreparation = await call(`/api/v1/stories/${encodeURIComponent(unpreparedStory.payload.id)}/edits`, { method: 'POST', body: {
    base_revision: unpreparedStory.payload.revision,
    target: 'roleplay_preparation',
    patch: { source_revision: unpreparedStory.payload.state.source_binding.document_revision, initial_chapter_indices: [0, 1], bypassed: false },
  } });
  assert.equal(initializedPreparation.response.status,400);
  const repeatedPreparationInitialization = await call(`/api/v1/stories/${encodeURIComponent(unpreparedStory.payload.id)}/edits`, { method: 'POST', body: {
    base_revision: unpreparedStory.payload.revision,
    target: 'roleplay_preparation',
    patch: { source_revision: unpreparedStory.payload.state.source_binding.document_revision, initial_chapter_indices: [0, 1], bypassed: false },
  } });
  assert.equal(repeatedPreparationInitialization.response.status,400);
  assert.equal((await runtime.stories.get(runtime.ownerId,unpreparedStory.payload.id)).revision,unpreparedStory.payload.revision);
  const prefetchBefore = structuredClone(story.state);
  const prefetch = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/prefetch`, { method: 'POST', body: { lookahead_rounds: 2 } });
  assert.equal(prefetch.response.status, 202, JSON.stringify(prefetch.payload));
  runtime.queue.wake();
  let prefetchJob;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    prefetchJob = (await call(`/api/v1/jobs/${encodeURIComponent(prefetch.payload.job_id)}`)).payload;
    if (['ready', 'failed', 'cancelled'].includes(prefetchJob.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(prefetchJob.status, 'ready', JSON.stringify(prefetchJob.error));
  assert.equal(prefetchJob.result.status, 'ready');
  assert.equal(prefetchJob.result.current_window.state,'text_ready');
  assert.equal(prefetchJob.result.future_windows.length, 1);
  assert.equal(prefetchJob.result.future_windows[0].state, 'text_ready');
  const unchangedAfterPrefetch = await call(`/api/v1/stories/${encodeURIComponent(story.id)}`);
  assert.equal(unchangedAfterPrefetch.payload.revision, story.revision);
  assert.deepEqual(unchangedAfterPrefetch.payload.state, prefetchBefore);
  const duplicatePrefetch = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/prefetch`, { method: 'POST', body: { lookahead_rounds: 2 } });
  assert.equal(duplicatePrefetch.payload.job_id, prefetch.payload.job_id, 'identical cross-tab requests share the persisted job/cache');
  const turnInput = { turn_id: 'integration-turn-1', action: '和阿青聊聊车票。', advance: false, base_revision: story.revision, branch_id: story.current_branch_id };
  const queued = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/turns`, { method: 'POST', body: turnInput });
  assert.equal(queued.response.status, 202);
  runtime.queue.wake();

  let job;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const response = await call(`/api/v1/jobs/${encodeURIComponent(queued.payload.job_id)}`);
    job = response.payload;
    if (['ready', 'failed', 'cancelled'].includes(job.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(job.status, 'ready', JSON.stringify(job.error));
  assert.equal(job.result.receipt.status, 'committed');
  assert.equal(job.result.story.state.world.characters[0].variable.relationship.affection, 1);
  assert.equal(job.result.story.state.world.scene.title, '窗边交谈');
  assert.equal(job.result.story.state.world.events[0].status, 'active');
  assert.match(storyTurnSystemPrompt, /旁白简练，角色尊重已展示的原文/u);
  assert.match(storyTurnSystemPrompt, /车票上的字迹可能是关键线索/u);
  assert.match(storyTurnSystemPrompt, /event_jump_state/u);
  assert.match(storyTurnSystemPrompt, /临时 NPC/u);
  const committedTurnMessages = job.result.story.state.world.messages.filter((item) => item.turn_id === turnInput.turn_id);
  assert.equal(committedTurnMessages.filter((item) => ['action', 'narrative', 'reply'].includes(item.type)).length, 3);
  assert.equal(committedTurnMessages.filter((item) => item.type === 'state_changes').length, 1);
  assert.equal(committedTurnMessages.find(item=>item.type==='reply').content,'走吧。\n我带路。');
  assert.equal(job.result.story.state.world.characters[0].temporary.expression,'点头');
  assert.deepEqual(job.result.receipt.call_info.attempt_ids,['local-stub']);
  assert.equal(committedTurnMessages.filter((item) => item.type === 'turn_receipt').length, 1);
  assert.match(storyTurnSystemPrompt,/relationshipDelta/u);
  assert.match(storyTurnSystemPrompt,/affection 是好感，trust 是信任，familiarity 是熟悉度/u);
  assert.doesNotMatch(storyTurnSystemPrompt,/普通交流不调整关系|关系变化默认 0/u);
  assert.match(storyTurnSystemPrompt,/sceneProgression/u);
  assert.match(storyTurnSystemPrompt,/当前参与角色 ID 清单（JSON）=.*"aqing"/u);
  assert.match(storyTurnSystemPrompt,/未移动者省略 spatialChanges/u);
  assert.match(storyTurnSystemPrompt,/玩家明确向某位当前可参与角色提问并等待回答.*replies 中恰好为该角色 ID 输出一条回复/u);
  assert.match(storyTurnSystemPrompt,/最小示例 .*"narrative".*"elapsedMinutes":1/u);
  assert.match(storyTurnSystemPrompt,/只返回有变化的字段/u);
  assert.match(storyTurnSystemPrompt,/玩家当前结构化地点=.*只有玩家本轮明确移动时才更新 world\.location/u);
  assert.match(storyTurnSystemPrompt,/同行到达时必须返回玩家终点.*withPlayer:true/u);
  assert.doesNotMatch(storyTurnSystemPrompt,/intimacyDelta|每轮都必须存在且为数组/u);
  assert.match(storyTurnSystemPrompt,/本轮角色当前行为.*field_provenance.*服务端会把来源限定到本轮事件/u);
  assert.match(storyTurnSystemPrompt,/variable\.clothing\.outerwear/u);
  assert.match(storyTurnSystemPrompt, /"certainty":"explicit"/u);
  assert.doesNotMatch(storyTurnSystemPrompt, /"certainty":"explicit\|inferred"/u);
  assert.match(storyTurnSystemPrompt,new RegExp(`提示契约版本 ${ROLEPLAY_PROMPT_VERSION}`, 'u'));

  const duplicate = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/turns`, { method: 'POST', body: turnInput });
  assert.equal(duplicate.response.status, 202);
  assert.equal(duplicate.payload.job_id, queued.payload.job_id);
  const receipt = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/turns/${encodeURIComponent(turnInput.turn_id)}`);
  assert.equal(receipt.response.status, 200);
  assert.equal(receipt.payload.status, 'committed');
  assert.equal(receipt.payload.submission.base_revision,turnInput.base_revision);
  assert.equal(receipt.payload.submission.branch_id,turnInput.branch_id);
  assert.equal(receipt.payload.submission.advance_policy,'stay');
  assert.equal(receipt.payload.submission.action_hash,(await import('node:crypto')).createHash('sha256').update(turnInput.action).digest('hex'));
  assert.equal(Object.hasOwn(receipt.payload.submission,'action'),false);
  const collision=await call('/api/v1/stories/'+story.id+'/turns',{method:'POST',body:{...turnInput,action:'另一条消息'}});
  assert.equal(collision.response.status,409);
  assert.equal(collision.payload.error.code,'turn_id_conflict');

  const checkpoint = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints`, {
    method: 'POST', body: { request_id: 'checkpoint-after-turn', base_revision: 1, name: '回合后检查点' },
  });
  assert.equal(checkpoint.response.status, 201);
  const edited = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`, {
    method: 'POST', body: { base_revision: 1, target: 'player', patch: { background: '临时编辑' } },
  });
  assert.equal(edited.response.status, 200);
  assert.equal(edited.payload.state.world.player.background, '临时编辑');
  const restored = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/checkpoints/${encodeURIComponent(checkpoint.payload.id)}/restore`, {
    method: 'POST', body: { request_id:'checkpoint-restore-after-turn',base_revision: 2 },
  });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.payload.revision, 3);
  assert.equal(restored.payload.state.world.player.background, '');
  const dynamicCharacter=restored.payload.state.world.characters[0];
  const dynamicEdit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:restored.payload.revision,target:'character',character_id:dynamicCharacter.id,patch:{extra:{personal_note:'独立可编辑补充字段'},temporary:{behavior:'靠近窗边'},variable:{relationship:{affection:4,trust:2,familiarity:3,customMetric:9}}}}
  });
  assert.equal(dynamicEdit.response.status,200,JSON.stringify(dynamicEdit.payload));
  assert.equal(dynamicEdit.payload.state.world.characters[0].temporary.behavior,'靠近窗边');
  assert.equal(dynamicEdit.payload.state.world.characters[0].extra.personal_note,'独立可编辑补充字段');
  assert.ok(dynamicEdit.payload.state.world.characters[0].extra.chuanshu, 'manual custom fields preserve source provenance');
  const rejectedReservedExtra=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{method:'POST',body:{base_revision:dynamicEdit.payload.revision,target:'character',character_id:dynamicCharacter.id,patch:{extra:{chuanshu:{}}}}});
  assert.equal(rejectedReservedExtra.response.status,400);
  assert.equal(dynamicEdit.payload.state.world.characters[0].variable.relationship.customMetric,9);
  const numericCharacterEdit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:dynamicEdit.payload.revision,target:'numeric',patch:{scope:'character',character_id:dynamicCharacter.id,path:['variable','relationship','customMetric'],value:27}}
  });
  assert.equal(numericCharacterEdit.response.status,200,JSON.stringify(numericCharacterEdit.payload));
  assert.equal(numericCharacterEdit.payload.state.world.characters[0].variable.relationship.customMetric,27);
  const numericWorldEdit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:numericCharacterEdit.payload.revision,target:'numeric',patch:{scope:'world',path:['events','0','counter'],value:4}}
  });
  assert.equal(numericWorldEdit.response.status,200,JSON.stringify(numericWorldEdit.payload));
  assert.equal(numericWorldEdit.payload.state.world.events[0].counter,4);
  const protectedNumericEdit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:numericWorldEdit.payload.revision,target:'numeric',patch:{scope:'world',path:['messages','0','id'],value:3}}
  });
  assert.equal(protectedNumericEdit.response.status,400);
  const fixedEdit = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`, {
    method: 'POST', body: { base_revision: numericWorldEdit.payload.revision, target: 'character', character_id: 'aqing', patch: { fixed: { name: '篡改' } } },
  });
  assert.equal(fixedEdit.response.status, 200, JSON.stringify(fixedEdit.payload));
  assert.equal(fixedEdit.payload.state.world.characters[0].fixed.name, '篡改');
  assert.equal(fixedEdit.payload.state.world.characters[0].extra.chuanshu.field_locks['fixed.name'].locked, true);
  const sourceCard = await call(`/api/v1/artifacts/${encodeURIComponent(card.payload.id)}`);
  assert.equal(sourceCard.response.status, 200);
  assert.equal(sourceCard.payload.data.fixed.name, '阿青', 'story-local character edits must not change the source card artifact');
  const invalidFixedEdit = await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`, {
    method: 'POST', body: { base_revision: fixedEdit.payload.revision, target: 'character', character_id: 'aqing', patch: { fixed: { unknownField: 'not supported' } } },
  });
  assert.equal(invalidFixedEdit.response.status, 400);
  const manualNpc=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:fixedEdit.payload.revision,target:'temporary_npc',patch:{op:'create',name:'周掌柜',role:'书店掌柜',description:'熟悉旧车票'}}
  });
  assert.equal(manualNpc.response.status,200,JSON.stringify(manualNpc.payload));
  const temporaryNpc=manualNpc.payload.state.world.characters.find((character)=>character.fixed?.name==='周掌柜');
  assert.equal(temporaryNpc.temporaryNpc.status,'active');
  let pinRev=manualNpc.payload.revision;
  for(const op of ['pin','unpin']){
    const pinResult=await call('/api/v1/stories/'+story.id+'/edits',{method:'POST',body:{base_revision:pinRev,target:'temporary_npc',character_id:temporaryNpc.id,patch:{op}}});
    assert.equal(pinResult.response.status,200,JSON.stringify(pinResult.payload));
    pinRev=pinResult.payload.revision;
    const reread=await call('/api/v1/stories/'+story.id);
    assert.equal(reread.payload.state.world.characters.find(c=>c.id===temporaryNpc.id).temporaryNpc.pinned,op==='pin');
  }
  const dismissedNpc=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:pinRev,target:'temporary_npc',character_id:temporaryNpc.id,patch:{op:'dismiss'}}
  });
  assert.equal(dismissedNpc.response.status,200,JSON.stringify(dismissedNpc.payload));
  assert.equal(dismissedNpc.payload.state.world.characters.find((character)=>character.id===temporaryNpc.id).temporaryNpc.status,'dismissed');
  const npcTurn={turn_id:'integration-npc-turn',action:'请店员过来帮忙，查看这张旧车票。',advance:false,base_revision:dismissedNpc.payload.revision,branch_id:dismissedNpc.payload.current_branch_id};
  const queuedNpcTurn=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/turns`,{method:'POST',body:npcTurn});
  assert.equal(queuedNpcTurn.response.status,202,JSON.stringify(queuedNpcTurn.payload));runtime.queue.wake();
  let npcTurnJob;
  for(let attempt=0;attempt<80;attempt+=1){npcTurnJob=(await call(`/api/v1/jobs/${encodeURIComponent(queuedNpcTurn.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(npcTurnJob.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(npcTurnJob.status,'ready',JSON.stringify(npcTurnJob.error));
  const generatedNpc=npcTurnJob.result.story.state.world.characters.find((character)=>character.fixed?.name==='林店员');
  assert.equal(generatedNpc.temporaryNpc.provenance.action_quote,'请店员过来');
  assert.equal(npcTurnJob.result.story.state.world.messages.find((message)=>message.type==='reply'&&message.turn_id==='integration-npc-turn').character_id,generatedNpc.id);
  let addedCharacter=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:npcTurnJob.result.story.revision,target:'add_character',patch:{artifact_id:instance.payload.id}}
  });
  assert.equal(addedCharacter.response.status,200,JSON.stringify(addedCharacter.payload));
  assert.equal(addedCharacter.payload.state.world.characters.some((character)=>character.id===instance.payload.data.id),true);
  assert.equal(addedCharacter.payload.state.artifact_pins[instance.payload.logical_key].artifact_id,instance.payload.id);
  const refreshId=instance.payload.data.id;
  const oldAddedRevision=addedCharacter.payload.revision;
  const rosterCount=addedCharacter.payload.state.world.characters.length;
  const originalCard=addedCharacter.payload.state.world.characters.find((item)=>item.id===refreshId);
  const editedBeforeRefresh=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:oldAddedRevision,target:'character',character_id:refreshId,patch:{fixed:{description:'用户核定的故事内描述'},present:false}}
  });
  assert.equal(editedBeforeRefresh.response.status,200);
  assert.equal(editedBeforeRefresh.payload.state.world.characters.find((item)=>item.id===refreshId).extra.chuanshu.field_locks['fixed.description'].locked,true);
  const invalidRefresh=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:editedBeforeRefresh.payload.revision,target:'refresh_character',character_id:'nonexistent',patch:{artifact_id:instance.payload.id}}
  });
  assert.equal(invalidRefresh.response.status,404);
  const staleRefresh=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:oldAddedRevision,target:'refresh_character',character_id:refreshId,patch:{artifact_id:instance.payload.id}}
  });
  assert.equal(staleRefresh.response.status,409);
  addedCharacter=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:editedBeforeRefresh.payload.revision,target:'refresh_character',character_id:refreshId,patch:{artifact_id:instance.payload.id}}
  });
  assert.equal(addedCharacter.response.status,200,JSON.stringify(addedCharacter.payload));
  const refreshedCharacter=addedCharacter.payload.state.world.characters.find((item)=>item.id===refreshId);
  assert.equal(refreshedCharacter.fixed.description,'用户核定的故事内描述');
  assert.equal(refreshedCharacter.present,false);
  assert.deepEqual(refreshedCharacter.location,originalCard.location);
  assert.equal(addedCharacter.payload.state.world.characters.length,rosterCount);
  assert.deepEqual(addedCharacter.payload.state.world.player,editedBeforeRefresh.payload.state.world.player);
  const clearedLockedDescription=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:addedCharacter.payload.revision,target:'character',character_id:refreshId,patch:{fixed:{description:''}}}
  });
  assert.equal(clearedLockedDescription.response.status,200,JSON.stringify(clearedLockedDescription.payload));
  assert.equal(clearedLockedDescription.payload.state.world.characters.find((item)=>item.id===refreshId).extra.chuanshu.field_locks['fixed.description'].locked,true);
  const queuedRuntimePreparation=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/prepare-characters`,{
    method:'POST',body:{base_revision:clearedLockedDescription.payload.revision,character_ids:[refreshId],force:true}
  });
  assert.equal(queuedRuntimePreparation.response.status,202,JSON.stringify(queuedRuntimePreparation.payload));
  const runtimePreparationJob=await waitForJob(queuedRuntimePreparation.payload.job_id);
  assert.equal(runtimePreparationJob.status,'ready',JSON.stringify(runtimePreparationJob.error));
  assert.equal(runtimePreparationJob.result.character_ids.includes(refreshId),true);
  const runtimePreparedStory=await call(`/api/v1/stories/${encodeURIComponent(story.id)}`);
  assert.equal(runtimePreparedStory.response.status,200);
  const runtimePreparedCharacter=runtimePreparedStory.payload.state.world.characters.find((item)=>item.id===refreshId);
  assert.equal(runtimePreparedCharacter.fixed.description,'','dynamic completion must retain an explicitly cleared, locked field');
  assert.equal(runtimePreparedCharacter.extra.chuanshu.field_locks['fixed.description'].locked,true);
  addedCharacter=runtimePreparedStory;
  const unlockedProfile=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:addedCharacter.payload.revision,target:'character',character_id:refreshId,patch:{field_locks:{'fixed.description':false}}}
  });
  assert.equal(unlockedProfile.response.status,200,JSON.stringify(unlockedProfile.payload));
  assert.equal(unlockedProfile.payload.state.world.characters.find((item)=>item.id===refreshId).extra.chuanshu.field_locks['fixed.description'],undefined);
  addedCharacter=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:unlockedProfile.payload.revision,target:'refresh_character',character_id:refreshId,patch:{artifact_id:instance.payload.id}}
  });
  assert.equal(addedCharacter.response.status,200,JSON.stringify(addedCharacter.payload));
  assert.equal(addedCharacter.payload.state.world.characters.find((item)=>item.id===refreshId).fixed.description,instance.payload.data.fixed.description||'','after unlocking, refresh should accept the normalized source card value');
  const duplicateCharacter=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{
    method:'POST',body:{base_revision:addedCharacter.payload.revision,target:'add_character',patch:{artifact_id:instance.payload.id}}
  });
  assert.equal(duplicateCharacter.response.status,409);

  const jumpChapter=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/navigation`,{
    method:'POST',body:{base_revision:addedCharacter.payload.revision,chapter_index:1}
  });
  assert.equal(jumpChapter.response.status,200,JSON.stringify(jumpChapter.payload));
  assert.equal(jumpChapter.payload.state.cursor.chapter_index,1);
  assert.equal(jumpChapter.payload.state.artifact_pins[instance.payload.logical_key].artifact_id,instance.payload.id,'chapter navigation must preserve pinned character artifact');
  assert.equal(jumpChapter.payload.state.artifact_pins[instance.payload.logical_key].revision,instance.payload.revision);

  const longSource=`第1章\n${'甲'.repeat(1190)}。${'乙'.repeat(1300)}。`;
  const longDocument=await call('/api/v1/documents/imports',{method:'POST',body:{workspace_id:workspace.id,title:'多窗口场景源',source:'test-fixture',text:longSource}});
  assert.equal(longDocument.response.status,201,JSON.stringify(longDocument.payload));
  const longStory=await call('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.id,document_id:longDocument.payload.document.id,start_chapter_index:0,characters:[{id:'aqing',fixed:{name:'阿青',role:'同伴'},temporary:{},variable:{}}]}});
  assert.equal(longStory.response.status,201,JSON.stringify(longStory.payload));
  const longTurn1={turn_id:'long-window-advance',source_hint:true,action:'看完眼前这一段。',advance:true,base_revision:longStory.payload.revision,branch_id:longStory.payload.current_branch_id};
  const queuedLong1=await call(`/api/v1/stories/${encodeURIComponent(longStory.payload.id)}/turns`,{method:'POST',body:longTurn1});
  assert.equal(queuedLong1.response.status,202);runtime.queue.wake();
  let longJob1;
  for(let attempt=0;attempt<80;attempt+=1){longJob1=(await call(`/api/v1/jobs/${encodeURIComponent(queuedLong1.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(longJob1.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(longJob1.status,'ready',JSON.stringify(longJob1.error));
  assert.match(storyTurnSystemPrompt,/【原文提点·仅本回合】/u);
  const cueReceipt=await call('/api/v1/stories/'+longStory.payload.id+'/turns/long-window-advance');
  assert.equal(cueReceipt.payload.submission.source_hint,true);
  const afterAdvance=longJob1.result.story;
  assert.ok(afterAdvance.state.cursor.next_offset>=1100&&afterAdvance.state.cursor.next_offset<=1300);
  assert.equal(afterAdvance.state.cursor.active_window.consumption_range.start,afterAdvance.state.cursor.next_offset);
  assert.ok(afterAdvance.state.cursor.active_window.text.startsWith('乙'));
  const longTurn2={turn_id:'long-window-stay',action:'继续停留在现在这段。',advance:false,base_revision:afterAdvance.revision,branch_id:afterAdvance.current_branch_id};
  const queuedLong2=await call(`/api/v1/stories/${encodeURIComponent(afterAdvance.id)}/turns`,{method:'POST',body:longTurn2});
  assert.equal(queuedLong2.response.status,202);runtime.queue.wake();
  let longJob2;
  for(let attempt=0;attempt<80;attempt+=1){longJob2=(await call(`/api/v1/jobs/${encodeURIComponent(queuedLong2.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(longJob2.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(longJob2.status,'ready',JSON.stringify(longJob2.error));
  assert.equal(longJob2.result.story.state.cursor.next_offset,afterAdvance.state.cursor.next_offset,'stay turn must not consume or rewind the active source scene');
  assert.equal(longJob2.result.story.state.cursor.active_window.window_id,afterAdvance.state.cursor.active_window.window_id);
  assert.ok(storyTurnUserInputs.at(-1).includes('乙'.repeat(50)),'stay turn must keep using the currently active source window');

  assert.doesNotMatch(storyTurnSystemPrompt,/【原文提点·仅本回合】/u);
  const previous=longJob2.result.story;
  const shift=(head,unit,delta)=>call('/api/v1/stories/'+head.id+'/source-shift',{method:'POST',body:{base_revision:head.revision,branch_id:head.current_branch_id,unit,delta}});
  const originalCalls=storyTurnUserInputs.length;
  const moved=await shift(previous,'codepoints',-17);
  assert.equal(moved.response.status,200);
  const shifted=moved.payload.story;
  assert.equal(shifted.state.cursor.active_window.consumption_range.start,previous.state.cursor.next_offset-17);
  assert.equal(shifted.state.world.turn,previous.state.world.turn);
  assert.deepEqual(shifted.state.world.messages,previous.state.world.messages);
  assert.equal((await shift(previous,'paragraphs',1)).response.status,409);
  assert.equal((await shift(shifted,'codepoints',0)).response.status,400);
  const startMove=await shift(shifted,'paragraphs',-999);
  assert.equal(startMove.payload.limited,true);
  const atStart=startMove.payload.story;
  assert.equal((await shift(atStart,'codepoints',-1)).payload.story.revision,atStart.revision);
  const readPosition=await call('/api/v1/stories/'+atStart.id+'/source-map');
  assert.equal(readPosition.payload.chapters[0].current_ranges[0].start,0);
  assert.equal(storyTurnUserInputs.length,originalCalls);
  const backChapter=await shift(jumpChapter.payload,'paragraphs',-1);
  assert.equal(backChapter.payload.story.state.cursor.chapter_index,0);
  const forwardChapter=await shift(backChapter.payload.story,'paragraphs',1);
  assert.equal(forwardChapter.payload.story.state.cursor.chapter_index,1);
  assert.equal(forwardChapter.payload.story.current_branch_id,jumpChapter.payload.current_branch_id);

  // Cross-book transfer must not bind a source artifact, player, location or a live NPC lifetime.
  const ferryCreate=await call('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.id,document_id:longDocument.payload.document.id,
    start_chapter_index:0,location:{path:['原车站']},characters:[{id:'from-1',fixed:{name:'苏叶',role:'记者',age:'29',gender:'女',mbti:'ISTJ',appearance:'长眉',body:'高挑',background:'在港口长大',description:'驻站记者'},temporary:{expression:'微笑'},
    variable:{relationship:{trust:5},memories:[{id:'old-1',source:'manual',text:'收到旧车票'},{id:'later',text:'尚未发生',known_from:{chapter_index:5,offset:2}}],
    possibilities:[{id:'p-1',condition:'被问车票',prompt:'查看票面',enabled:true}]}}]}});
  assert.equal(ferryCreate.response.status,201);
  const editGuest=async (head,target,patch,character_id)=>(await call('/api/v1/stories/'+head.id+'/edits',{method:'POST',body:{base_revision:head.revision,target,patch,character_id}})).payload;
  let from=await editGuest(ferryCreate.payload,'temporary_npc',{op:'create',name:'站务员',appearance:'方脸'});
  const guestId=from.state.world.characters.at(-1).id;
  from=await editGuest(from,'character_preferences',{followed:true},guestId);
  from=await editGuest(from,'temporary_npc',{op:'create',name:'路过的人'});
  const ferryUrl=id=>'/api/v1/stories/'+id+'/character-transfer';
  const options=(await call(ferryUrl(from.id))).payload;
  assert.deepEqual(options.characters.map(c=>c.name),['苏叶','站务员']);
  const dest=forwardChapter.payload.story;
  const bring=(characters,extra={})=>call(ferryUrl(dest.id),{method:'POST',body:{source_id:from.id,source_revision_id:options.source_revision_id,target_revision_id:dest.current_revision_id,characters,...extra}});
  const pair=options.characters.map(({id})=>({id}));
  assert.equal((await bring(pair,{source_revision_id:'obsolete'})).response.status,409);
  assert.equal((await bring([pair[0],{id:from.state.world.characters.at(-1).id}])).response.status,400);
  assert.equal((await bring([{id:guestId,name:'苏叶'},pair[0]])).response.status,409);
  assert.equal((await bring(pair,{source_id:dest.id})).response.status,400);
  const transferred=await bring(pair);
  assert.equal(transferred.response.status,200,JSON.stringify(transferred.payload.error));
  assert.equal((await bring(pair)).response.status,409);
  const destSaved=(await call('/api/v1/stories/'+dest.id)).payload;
  assert.equal(destSaved.revision,dest.revision+1);
  assert.deepEqual(destSaved.state.cursor,dest.state.cursor);
  assert.deepEqual(destSaved.state.artifact_pins,dest.state.artifact_pins);
  const [reporter,guest]=destSaved.state.world.characters.slice(-2);
  assert.notEqual(reporter.id,'from-1');assert.notEqual(guest.id,guestId);
  assert.equal(reporter.variable.relationship.trust,5);
  assert.deepEqual(reporter.variable.memories.map(m=>m.text),['收到旧车票']);
  assert.equal(reporter.variable.possibilities[0].enabled,true);
  assert.notEqual(reporter.variable.possibilities[0].id,'p-1');
  assert.equal(guest.fixed.appearance,'方脸');
  assert.equal(guest.extra.chuanshu.followed,true);
  assert.equal(guest.temporaryNpc,undefined);assert.equal(guest.present,true);
  assert.deepEqual(guest.location.path,destSaved.state.world.location.path);
  assert.deepEqual(reporter.fixed,from.state.world.characters[0].fixed);
  const sourceSaved=(await call('/api/v1/stories/'+from.id)).payload;
  assert.equal(sourceSaved.revision,from.revision+1);
  assert.deepEqual(sourceSaved.state.world.characters.map(c=>c.fixed.name),['路过的人']);
  assert.equal(sourceSaved.state.world.known_character_ids.some(id=>pair.some(p=>p.id===id)),false);
  assert.deepEqual(sourceSaved.state.cursor,from.state.cursor);
  assert.deepEqual(sourceSaved.state.world.messages,from.state.world.messages);
  assert.equal(storyTurnUserInputs.length,originalCalls);
  const legacyAssistant=await call('/api/v1/conversations',{method:'POST',body:{workspace_id:workspace.id,title:`__story_assistant__:${story.id}`}});
  assert.equal(legacyAssistant.response.status,201);
  await runtime.db.batch([
    {sql:'INSERT INTO chat_messages(id,owner_id,conversation_id,role,content,metadata_json,created_at) VALUES(?,?,?,\'user\',?,?,?)',params:['legacy-assistant-user',runtime.ownerId,legacyAssistant.payload.id,'旧助手里的问题',JSON.stringify({request_id:'legacy-question'}),'2026-10-20T10:00:00.000Z']},
    {sql:'INSERT INTO chat_messages(id,owner_id,conversation_id,role,content,metadata_json,created_at) VALUES(?,?,?,\'assistant\',?,?,?)',params:['legacy-assistant-reply',runtime.ownerId,legacyAssistant.payload.id,'旧助手里的回答',JSON.stringify({mode:'archive_assistant',story_id:story.id,story_revision:1,actions:[],applied_actions:[]}), '2026-10-20T10:00:01.000Z']},
  ]);
  const unifiedBefore=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages?limit=2000`);
  assert.equal(unifiedBefore.response.status,200);
  assert.deepEqual(unifiedBefore.payload.messages.map((message)=>message.content),['旧助手里的问题','旧助手里的回答']);
  assert.equal(unifiedBefore.payload.messages[1].metadata.legacy_imported,true);
  assert.equal((await call(`/api/v1/conversations?workspace_id=${encodeURIComponent(workspace.id)}`)).payload.some((item)=>item.id===legacyAssistant.payload.id),false);

  const assistantPrompt='设置玩家行为为观察；测试专用助手记录不可进入角色旁白上下文';
  const assistantQueued=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages`,{method:'POST',body:{content:assistantPrompt,request_id:'unified-story-assistant-1',base_revision:unifiedBefore.payload.story.revision}});
  assert.equal(assistantQueued.response.status,202,JSON.stringify(assistantQueued.payload));
  assert.equal(assistantQueued.payload.story.state.world.messages.some((message)=>message.id==='unified-story-assistant-1'),true);
  runtime.queue.wake();
  let assistantJob;
  for(let attempt=0;attempt<80;attempt+=1){assistantJob=(await call(`/api/v1/jobs/${encodeURIComponent(assistantQueued.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(assistantJob.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(assistantJob.status,'ready',JSON.stringify(assistantJob.error));
  let unifiedAfter=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages?limit=2000`);
  assert.deepEqual(unifiedAfter.payload.messages.map((message)=>message.content),['旧助手里的问题','旧助手里的回答',assistantPrompt,'我建议把玩家行为设为观察并记录背景。']);
  const assistantReply=unifiedAfter.payload.messages.at(-1);
  assert.equal(assistantReply.metadata.actions.length,2);
  assert.deepEqual(assistantReply.metadata.tools_used.map((item)=>item.name),['search_source','locate_source_text']);
  assert.ok(assistantReply.metadata.tools_used.every((item)=>item.operation_id),'tool trace includes stable operation ids');
  assert.equal(assistantReply.metadata.protocol_version,'story_assistant_tools_v5');
  assert.match(assistantReply.metadata.prompt_template_hash,/^[a-f0-9]{64}$/u);
  const assistantResponses=await runtime.db.all('SELECT response_id,round,response_hash FROM assistant_responses WHERE owner_id=? AND session_id=? AND assistant_turn_id=? ORDER BY round',[runtime.ownerId,story.id,'unified-story-assistant-1']);
  assert.equal(assistantResponses.length,2,'each provider round is saved before continuing');
  assert.deepEqual(assistantResponses.map((item)=>item.round),[0,1]);
  const assistantOperations=await runtime.db.all('SELECT operation_id,status,receipt_json FROM assistant_operations WHERE owner_id=? AND session_id=? AND assistant_turn_id=? ORDER BY action_ordinal',[runtime.ownerId,story.id,'unified-story-assistant-1']);
  assert.equal(assistantOperations.length,2);
  assert.ok(assistantOperations.every((item)=>item.status==='completed'&&item.receipt_json));
  const assistantReceipts=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(assistantReply.id)}/operations`);
  assert.equal(assistantReceipts.response.status,200);
  assert.equal(assistantReceipts.payload.operations.length,2);
  assert.ok(assistantReceipts.payload.operations.every((item)=>item.status==='completed'&&item.receipt));
  const callsBeforeReplay=storyAssistantProviderCallCount;
  const assistantJobRow=await runtime.db.get('SELECT request_json FROM jobs WHERE id=? AND owner_id=?',[assistantQueued.payload.job_id,runtime.ownerId]);
  await runtime.queries.execute({id:assistantQueued.payload.job_id,owner_id:runtime.ownerId,request:JSON.parse(assistantJobRow.request_json)});
  assert.equal(storyAssistantProviderCallCount,callsBeforeReplay,'a replay resumes from saved provider responses without another call');
  const assistantAfterReplay=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages?limit=2000`)).payload;
  assert.equal(assistantAfterReplay.messages.filter((message)=>message.type==='assistant_response'&&message.metadata.assistant_turn_id==='unified-story-assistant-1').length,1,'stable assistant message id prevents duplicate append');
  assert.ok(storyAssistantToolContents[0].includes('阿青站在窗边'));
  assert.ok(storyAssistantToolContents[1].includes('"quote":"😀"'));
  assert.ok(storyAssistantToolContents[1].includes('"offset_basis":"unicode_codepoint"'));
  const firstChapterBody = importedSource.split('\n')[1];
  const emojiQuoteStart = Array.from(firstChapterBody.slice(0, firstChapterBody.indexOf('😀'))).length;
  assert.ok(storyAssistantToolContents[1].includes(`"start":${emojiQuoteStart}`));
  const assistantApplied=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(assistantReply.id)}/actions/0`,{method:'POST',body:{}});
  assert.equal(assistantApplied.response.status,200,JSON.stringify(assistantApplied.payload));
  assert.equal(assistantApplied.payload.story.state.world.player.behavior,'观察');
  const duplicateAssistantApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(assistantReply.id)}/actions/0`,{method:'POST',body:{}});
  assert.equal(duplicateAssistantApply.payload.already_applied,true);
  const secondAssistantApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/${encodeURIComponent(assistantReply.id)}/actions/1`,{method:'POST',body:{}});
  assert.equal(secondAssistantApply.response.status,200,JSON.stringify(secondAssistantApply.payload));
  assert.equal(secondAssistantApply.payload.story.state.world.player.background,'助手任务已记录');
  const authoringBase=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  const authoringCommands=[{id:'assistant-create-rule',op:'create',entity_type:'decision_card',entity_id:'assistant-verify-rule',patch:{name:'先核实再行动',instructions:'只使用已经确认的线索。',state:{checked:false},enabled:true}}];
  const authoringActionId=`assistant:${story.id}:assistant-authoring-reply:0`;
  const authoringAction=await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:authoringBase.revision,messages:[{
    id:'assistant-authoring-reply',role:'assistant',type:'assistant_response',content:'我为你准备了规则卡修改建议。',timestamp:new Date().toISOString(),
    metadata:{mode:'archive_assistant',unified_story:true,story_id:story.id,story_revision:authoringBase.revision,apply_revision:authoringBase.revision+1,actions_stale:false,actions:[{type:'authoring_commands',summary:'新增核实规则',commands:authoringCommands}],applied_actions:[]}
  }]});
  const authoringDryRun=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands`,{method:'POST',body:{request_id:authoringActionId,base_revision:authoringAction.revision,commands:authoringCommands,dry_run:true}});
  assert.equal(authoringDryRun.response.status,200,JSON.stringify(authoringDryRun.payload));
  assert.equal(authoringDryRun.payload.dry_run,true);
  assert.equal(authoringDryRun.payload.frozen.revision,authoringAction.revision);
  assert.equal(authoringDryRun.payload.changes.length,1);
  assert.equal(authoringDryRun.payload.changes[0].after.id,'assistant-verify-rule');
  assert.equal(authoringDryRun.payload.story,undefined,'dry-run returns only a preview, not a saved story');
  const authoringApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-authoring-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(authoringApply.response.status,200,JSON.stringify(authoringApply.payload));
  assert.equal(authoringApply.payload.receipt.already_applied,false);
  assert.equal(authoringApply.payload.story.state.world.decisionCards.at(-1).id,'assistant-verify-rule');
  assert.ok(authoringApply.payload.story.state.world.messages.some((message)=>message.assistant_action_id===authoringActionId),'assistant action marker commits atomically with the authoring revision');
  const authoringReceipt=await runtime.db.get('SELECT request_hash,revision_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,authoringActionId]);
  assert.ok(authoringReceipt?.revision_id,'the authoring service persists its command receipt');
  const duplicateAuthoringApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-authoring-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(duplicateAuthoringApply.payload.already_applied,true);
  const assistantAuthoringReceipt=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(authoringActionId)}`);
  assert.equal(assistantAuthoringReceipt.response.status,200);
  assert.equal(assistantAuthoringReceipt.payload.undoable,true);
  assert.equal(assistantAuthoringReceipt.payload.changes[0].before,null);
  assert.equal(assistantAuthoringReceipt.payload.changes[0].after.id,'assistant-verify-rule');
  const assistantAuthoringUndo=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(authoringActionId)}/undo`,{method:'POST'});
  assert.equal(assistantAuthoringUndo.response.status,200,JSON.stringify(assistantAuthoringUndo.payload));
  assert.equal(assistantAuthoringUndo.payload.story.state.world.decisionCards.some((card)=>card.id==='assistant-verify-rule'),false);
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(authoringActionId)}`)).payload.status,'undone');
  const assistantAuthoringApplyAfterUndo=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-authoring-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(assistantAuthoringApplyAfterUndo.response.status,200,JSON.stringify(assistantAuthoringApplyAfterUndo.payload));
  assert.equal(assistantAuthoringApplyAfterUndo.payload.applied,false);
  assert.equal(assistantAuthoringApplyAfterUndo.payload.story.state.world.decisionCards.some((card)=>card.id==='assistant-verify-rule'),false);
  const beforeAssistantDelete=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  const seedDeleteRecord=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands`,{method:'POST',body:{
    request_id:'assistant-delete-record-seed',base_revision:beforeAssistantDelete.revision,
    commands:[{id:'seed-delete-record',op:'create',entity_type:'record',entity_id:'assistant-delete-record',patch:{title:'待删除记录',content:'这条记录会通过助手删除并恢复。'}}],
  }});
  assert.equal(seedDeleteRecord.response.status,200,JSON.stringify(seedDeleteRecord.payload));
  const deleteBase=seedDeleteRecord.payload.story;
  const deleteActionId=`assistant:${story.id}:assistant-delete-record-reply:0`;
  const deleteAssistantAction=await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:deleteBase.revision,messages:[{
    id:'assistant-delete-record-reply',role:'assistant',type:'assistant_response',content:'我准备删除这条记录，确认前会展示差异。',timestamp:new Date().toISOString(),
    metadata:{mode:'archive_assistant',unified_story:true,story_id:story.id,story_revision:deleteBase.revision,apply_revision:deleteBase.revision+1,actions_stale:false,actions:[{type:'authoring_commands',summary:'删除一条旧记录',commands:[{id:'delete-record',op:'delete',entity_type:'record',entity_id:'assistant-delete-record'}]}],applied_actions:[]},
  }]});
  const assistantDeleteDryRun=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands`,{method:'POST',body:{request_id:deleteActionId,base_revision:deleteAssistantAction.revision,commands:[{id:'delete-record',op:'delete',entity_type:'record',entity_id:'assistant-delete-record'}],dry_run:true}});
  assert.equal(assistantDeleteDryRun.response.status,200,JSON.stringify(assistantDeleteDryRun.payload));
  assert.equal(assistantDeleteDryRun.payload.changes[0].before.title,'待删除记录');
  assert.equal(assistantDeleteDryRun.payload.changes[0].after,null);
  const assistantDeleteApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-delete-record-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(assistantDeleteApply.response.status,200,JSON.stringify(assistantDeleteApply.payload));
  assert.equal(assistantDeleteApply.payload.receipt.undoable,true);
  assert.equal(assistantDeleteApply.payload.story.state.world.records.some((item)=>item.id==='assistant-delete-record'),false);
  const assistantDeleteUndo=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(deleteActionId)}/undo`,{method:'POST'});
  assert.equal(assistantDeleteUndo.response.status,200,JSON.stringify(assistantDeleteUndo.payload));
  assert.equal(assistantDeleteUndo.payload.story.state.world.records.find((item)=>item.id==='assistant-delete-record')?.content,'这条记录会通过助手删除并恢复。');
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(deleteActionId)}`)).payload.status,'undone');
  const staleAuthoringBase=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  const staleAuthoringCommands=[{id:'assistant-stale-record',op:'create',entity_type:'record',entity_id:'assistant-stale-record',patch:{title:'并发记录',content:'不应在冲突后写入。'}}];
  const staleAuthoringActionId=`assistant:${story.id}:assistant-stale-authoring-reply:0`;
  const staleAuthoringAction=await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:staleAuthoringBase.revision,messages:[{
    id:'assistant-stale-authoring-reply',role:'assistant',type:'assistant_response',content:'待确认的记录修改。',timestamp:new Date().toISOString(),
    metadata:{mode:'archive_assistant',unified_story:true,story_id:story.id,story_revision:staleAuthoringBase.revision,apply_revision:staleAuthoringBase.revision+1,actions_stale:false,actions:[{type:'authoring_commands',summary:'并发记录',commands:staleAuthoringCommands}],applied_actions:[]}
  }]});
  const concurrentEdit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{method:'POST',body:{
    base_revision:staleAuthoringAction.revision,target:'player',patch:{behavior:'用户在另一处页面作了并发编辑。'}
  }});
  assert.equal(concurrentEdit.response.status,200,JSON.stringify(concurrentEdit.payload));
  const staleAuthoringApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-stale-authoring-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(staleAuthoringApply.response.status,409,JSON.stringify(staleAuthoringApply.payload));
  assert.equal(staleAuthoringApply.payload.error.code,'archive_action_stale');
  assert.equal(await runtime.db.get('SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,staleAuthoringActionId]),null,'stale previews do not create authoring receipts');
  const staleAuthoringReadback=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  assert.equal(staleAuthoringReadback.revision,concurrentEdit.payload.revision);
  assert.ok(!staleAuthoringReadback.state.world.records.some((entry)=>entry.id==='assistant-stale-record'),'a conflict leaves the proposed record unapplied');
  const directActionBase=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  const directActionCharacter=directActionBase.state.world.characters.find((item)=>item.id==='aqing');
  const directActionBefore=directActionCharacter.variable.relationship.affection;
  const directActionAfter=directActionBefore===100?99:directActionBefore+1;
  const directActionId=`assistant:${story.id}:assistant-direct-edit-reply:0`;
  const directActionMessage=await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:directActionBase.revision,messages:[{
    id:'assistant-direct-edit-reply',role:'assistant',type:'assistant_response',content:'把好感值增加一点。',timestamp:new Date().toISOString(),
    metadata:{mode:'archive_assistant',unified_story:true,story_id:story.id,story_revision:directActionBase.revision,apply_revision:directActionBase.revision+1,actions_stale:false,actions:[{type:'set_numeric_value',summary:'增加阿青的好感值',scope:'character',character_id:'aqing',path:['variable','relationship','affection'],value:directActionAfter}],applied_actions:[]}
  }]});
  const directActionPreview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-direct-edit-reply/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(directActionPreview.response.status,200,JSON.stringify(directActionPreview.payload));
  assert.equal(directActionPreview.payload.base_revision,directActionMessage.revision);
  assert.equal(directActionPreview.payload.changes[0].before,directActionBefore);
  assert.equal(directActionPreview.payload.changes[0].after,directActionAfter);
  const [directActionApplied,directActionConcurrent]=await Promise.all([
    call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-direct-edit-reply/actions/0`,{method:'POST',body:{}}),
    call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-direct-edit-reply/actions/0`,{method:'POST',body:{}}),
  ]);
  assert.equal(directActionApplied.response.status,200,JSON.stringify(directActionApplied.payload));
  assert.equal(directActionConcurrent.response.status,200,JSON.stringify(directActionConcurrent.payload));
  assert.equal(directActionApplied.payload.story.revision,directActionConcurrent.payload.story.revision,'concurrent replay commits one assistant-action revision');
  assert.equal(await runtime.db.get('SELECT COUNT(*) AS count FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,directActionId]).then((row)=>row.count),1);
  assert.equal(directActionApplied.payload.receipt.undoable,true);
  assert.equal(directActionApplied.payload.receipt.changes[0].before,directActionBefore);
  assert.equal(directActionApplied.payload.receipt.changes[0].after,directActionAfter);
  const directActionReplay=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-direct-edit-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(directActionReplay.payload.already_applied,true);
  const directActionUndo=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(directActionId)}/undo`,{method:'POST'});
  assert.equal(directActionUndo.response.status,200,JSON.stringify(directActionUndo.payload));
  assert.equal(directActionUndo.payload.story.state.world.characters.find((item)=>item.id==='aqing').variable.relationship.affection,directActionBefore);
  assert.deepEqual(directActionUndo.payload.story.state.world.messages.find((item)=>item.id==='assistant-direct-edit-reply').metadata.undone_actions,[0]);
  const directActionReceipt=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(directActionId)}`)).payload;
  assert.equal(directActionReceipt.status,'undone');
  const directActionApplyAfterUndo=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-direct-edit-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(directActionApplyAfterUndo.response.status,200,JSON.stringify(directActionApplyAfterUndo.payload));
  assert.equal(directActionApplyAfterUndo.payload.applied,false,'a durable undone proposal cannot be silently applied again');
  assert.equal(directActionApplyAfterUndo.payload.story.revision,directActionUndo.payload.story.revision);
  const directActionUndoReplay=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(directActionId)}/undo`,{method:'POST'});
  assert.equal(directActionUndoReplay.payload.undo.already_applied,true);

  const staleDirectBase=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  const staleDirectBefore=staleDirectBase.state.world.characters.find((item)=>item.id==='aqing').variable.relationship.trust;
  const staleDirectId=`assistant:${story.id}:assistant-direct-stale-reply:0`;
  await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:staleDirectBase.revision,messages:[{
    id:'assistant-direct-stale-reply',role:'assistant',type:'assistant_response',content:'修改信任值。',timestamp:new Date().toISOString(),
    metadata:{mode:'archive_assistant',unified_story:true,story_id:story.id,story_revision:staleDirectBase.revision,apply_revision:staleDirectBase.revision+1,actions_stale:false,actions:[{type:'set_numeric_value',summary:'修改阿青的信任值',scope:'character',character_id:'aqing',path:['variable','relationship','trust'],value:staleDirectBefore===100?99:staleDirectBefore+1}],applied_actions:[]}
  }]});
  const staleDirectApplied=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-direct-stale-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(staleDirectApplied.response.status,200,JSON.stringify(staleDirectApplied.payload));
  const concurrentDirectEdit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/edits`,{method:'POST',body:{base_revision:staleDirectApplied.payload.story.revision,target:'player',patch:{behavior:'保留这条并发编辑。'}}});
  assert.equal(concurrentDirectEdit.response.status,200,JSON.stringify(concurrentDirectEdit.payload));
  const staleDirectUndo=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(staleDirectId)}/undo`,{method:'POST'});
  assert.equal(staleDirectUndo.response.status,409,JSON.stringify(staleDirectUndo.payload));
  const staleDirectReadback=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  assert.equal(staleDirectReadback.state.world.player.behavior,'保留这条并发编辑。');
  assert.equal(staleDirectReadback.state.world.characters.find((item)=>item.id==='aqing').variable.relationship.trust,staleDirectApplied.payload.story.state.world.characters.find((item)=>item.id==='aqing').variable.relationship.trust);

  const directHighImpactBase=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  await runtime.stories.appendAssistantMessages(runtime.ownerId,story.id,{base_revision:directHighImpactBase.revision,messages:[{
    id:'assistant-high-impact-preview-reply',role:'assistant',type:'assistant_response',content:'调整整个世界地点。',timestamp:new Date().toISOString(),
    metadata:{mode:'archive_assistant',unified_story:true,story_id:story.id,story_revision:directHighImpactBase.revision,apply_revision:directHighImpactBase.revision+1,actions_stale:false,actions:[{type:'edit_world',summary:'调整世界地点',patch:{location:{path:['不存在的区域']}}}],applied_actions:[]}
  }]});
  const directHighImpactPreview=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-high-impact-preview-reply/actions/0/preview`,{method:'POST',body:{}});
  assert.equal(directHighImpactPreview.response.status,409);
  const directHighImpactApply=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/assistant-messages/assistant-high-impact-preview-reply/actions/0`,{method:'POST',body:{}});
  assert.equal(directHighImpactApply.response.status,409);
  assert.equal(directHighImpactApply.payload.error.code,'assistant_action_preview_only');
  assert.equal(await runtime.db.get('SELECT request_id FROM authoring_command_receipts WHERE owner_id=? AND story_id=? AND request_id=?',[runtime.ownerId,story.id,`assistant:${story.id}:assistant-high-impact-preview-reply:0`]),null,'high-impact suggestions remain preview-only and do not leave an apply receipt');
  assert.equal((await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload.state.world.location.path[0],directHighImpactBase.state.world.location.path[0]);
  const legacyDirectBase=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  const legacyDirectMessageId='legacy-assistant-direct-edit';
  const legacyDirectRequestId=`assistant:${legacyAssistant.payload.id}:${legacyDirectMessageId}:0`;
  const legacyDirectBefore=legacyDirectBase.state.world.timeNote??null;
  const legacyDirectMetadata={mode:'archive_assistant',story_id:story.id,story_revision:legacyDirectBase.revision,apply_revision:legacyDirectBase.revision,actions:[{type:'edit_world',summary:'记录旧版助手时间说明',patch:{timeNote:'旧版助手单项修改'}}],applied_actions:[]};
  await runtime.db.run('INSERT INTO chat_messages(id,owner_id,conversation_id,role,content,metadata_json,created_at) VALUES(?,?,?,\'assistant\',?,?,?)',[legacyDirectMessageId,runtime.ownerId,legacyAssistant.payload.id,'记录旧版助手时间说明',JSON.stringify(legacyDirectMetadata),new Date().toISOString()]);
  const legacyDirectPreview=await call(`/api/v1/conversations/${encodeURIComponent(legacyAssistant.payload.id)}/messages/${encodeURIComponent(legacyDirectMessageId)}/actions/0/preview`,{method:'POST',body:{story_id:story.id}});
  assert.equal(legacyDirectPreview.response.status,200,JSON.stringify(legacyDirectPreview.payload));
  assert.equal(legacyDirectPreview.payload.changes[0].before,legacyDirectBefore);
  assert.equal(legacyDirectPreview.payload.changes[0].after,'旧版助手单项修改');
  const legacyDirectApply=await call(`/api/v1/conversations/${encodeURIComponent(legacyAssistant.payload.id)}/messages/${encodeURIComponent(legacyDirectMessageId)}/actions/0`,{method:'POST',body:{story_id:story.id}});
  assert.equal(legacyDirectApply.response.status,200,JSON.stringify(legacyDirectApply.payload));
  assert.equal(legacyDirectApply.payload.receipt.undoable,true);
  const legacyDirectUndo=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands/${encodeURIComponent(legacyDirectRequestId)}/undo`,{method:'POST'});
  assert.equal(legacyDirectUndo.response.status,200,JSON.stringify(legacyDirectUndo.payload));
  assert.equal(legacyDirectUndo.payload.story.state.world.timeNote??null,legacyDirectBefore);
  const legacyDirectMetadataReadback=JSON.parse((await runtime.db.get('SELECT metadata_json FROM chat_messages WHERE id=? AND owner_id=?',[legacyDirectMessageId,runtime.ownerId])).metadata_json);
  assert.deepEqual(legacyDirectMetadataReadback.undone_actions,[0]);
  assert.equal(legacyDirectMetadataReadback.actions_stale,true);
  const messageEditBase=(await call(`/api/v1/stories/${encodeURIComponent(story.id)}`)).payload;
  const narrativeMessage=messageEditBase.state.world.messages.find((message)=>message.turn_id===turnInput.turn_id&&message.type==='narrative');
  assert.ok(narrativeMessage);
  const preservedMessageEdit=await call(`/api/v1/stories/${encodeURIComponent(story.id)}/commands`,{method:'POST',body:{
    request_id:'story-message-correction-1',base_revision:messageEditBase.revision,
    commands:[{id:'correct-narrative',op:'update',entity_type:'message',entity_id:narrativeMessage.id,patch:{content:`更正：${narrativeMessage.content}`}}],
  }});
  assert.equal(preservedMessageEdit.response.status,200,JSON.stringify(preservedMessageEdit.payload));
  const correctedNarrative=preservedMessageEdit.payload.story.state.world.messages.find((message)=>message.id===narrativeMessage.id);
  assert.equal(correctedNarrative.role,narrativeMessage.role);
  assert.equal(correctedNarrative.speaker_id,narrativeMessage.speaker_id);
  assert.equal(correctedNarrative.turn_id,narrativeMessage.turn_id);
  assert.equal(preservedMessageEdit.payload.story.state.world.turn,messageEditBase.state.world.turn,'correcting dialogue does not replay a turn or change the turn counter');
  assert.deepEqual(preservedMessageEdit.payload.story.state.world.characters,messageEditBase.state.world.characters,'correcting dialogue does not modify world state');
  const historyIsolationStory=await call('/api/v1/stories',{method:'POST',body:{workspace_id:workspace.id,document_id:document.id,start_chapter_index:0,characters:[]}});
  assert.equal(historyIsolationStory.response.status,201);
  const localAssistantPrompt='此故事助手应先复核世界规则卡，再提出任何写入建议。';
  const savedLocalAssistantPrompt=await call(`/api/v1/stories/${encodeURIComponent(historyIsolationStory.payload.id)}/edits`,{method:'POST',body:{base_revision:historyIsolationStory.payload.revision,target:'world',patch:{assistant_prompt:localAssistantPrompt}}});
  assert.equal(savedLocalAssistantPrompt.response.status,200,JSON.stringify(savedLocalAssistantPrompt.payload));
  const beforePreviewCalls=storyAssistantProviderCallCount;
  const assistantPreview=await call(`/api/v1/stories/${encodeURIComponent(historyIsolationStory.payload.id)}/assistant-request-preview`,{method:'POST',body:{content:'请查看当前故事状态。'}});
  assert.equal(assistantPreview.response.status,200,JSON.stringify(assistantPreview.payload));
  assert.match(assistantPreview.payload.endpoint,/\/chat\/completions$/u);
  assert.equal(assistantPreview.payload.body.response_format.type,'json_object');
  assert.equal(assistantPreview.payload.body.tools.length,7);
  assert.ok(!assistantPreview.payload.body.tools.some((tool)=>tool.function.name==='read_chapter_overview'));
  assert.ok(assistantPreview.payload.body.messages.some((message)=>message.role==='system'&&message.content.includes(localAssistantPrompt)));
  assert.equal(JSON.stringify(assistantPreview.payload).includes('local-only-test-key'),false,'preview excludes API credentials');
  assert.equal(storyAssistantProviderCallCount,beforePreviewCalls,'request preview never calls the provider');
  const historyIsolationPrompt='测试专用助手记录不可进入角色旁白上下文';
  const historyIsolationAssistant=await call(`/api/v1/stories/${encodeURIComponent(historyIsolationStory.payload.id)}/assistant-messages`,{method:'POST',body:{content:historyIsolationPrompt,request_id:'assistant-history-isolation',base_revision:savedLocalAssistantPrompt.payload.revision}});
  assert.equal(historyIsolationAssistant.response.status,202);
  runtime.queue.wake();
  let historyIsolationAssistantJob;
  for(let attempt=0;attempt<80;attempt+=1){historyIsolationAssistantJob=(await call(`/api/v1/jobs/${encodeURIComponent(historyIsolationAssistant.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(historyIsolationAssistantJob.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(historyIsolationAssistantJob.status,'ready',JSON.stringify(historyIsolationAssistantJob.error));
  assert.ok(storyAssistantSystemPrompt.includes(localAssistantPrompt),'story-local assistant instructions must reach the provider system prompt');
  const currentUnifiedStory=(await call(`/api/v1/stories/${encodeURIComponent(historyIsolationStory.payload.id)}`)).payload;
  const unifiedHistoryLeakTurn={turn_id:'unified-history-leak-check',action:'继续停留在现在这段。',advance:false,base_revision:currentUnifiedStory.revision,branch_id:currentUnifiedStory.current_branch_id};
  const queuedUnifiedHistoryTurn=await call(`/api/v1/stories/${encodeURIComponent(historyIsolationStory.payload.id)}/turns`,{method:'POST',body:unifiedHistoryLeakTurn});
  assert.equal(queuedUnifiedHistoryTurn.response.status,202);runtime.queue.wake();
  let unifiedHistoryTurnJob;
  for(let attempt=0;attempt<80;attempt+=1){unifiedHistoryTurnJob=(await call(`/api/v1/jobs/${encodeURIComponent(queuedUnifiedHistoryTurn.payload.job_id)}`)).payload;if(['ready','failed','cancelled'].includes(unifiedHistoryTurnJob.status))break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(unifiedHistoryTurnJob.status,'ready',JSON.stringify(unifiedHistoryTurnJob.error));
  assert.equal(storyTurnSystemPrompt.includes(historyIsolationPrompt),false,'story assistant requests must stay out of roleplay prompt history');

  const usageJob=await runtime.jobs.enqueue(runtime.ownerId,'query','usage-fixture','usage-fixture',{fixture:true});
  await runtime.db.batch([
    {sql:'INSERT INTO provider_attempts(id,owner_id,job_id,purpose,provider,model,status,request_fingerprint,started_at,finished_at,diagnostics_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)',params:['usage-attempt-fixture',runtime.ownerId,usageJob.id,'chat','fixture-provider','fixture-model','succeeded','fixture-request-fingerprint',new Date().toISOString(),new Date().toISOString(),'{}']},
    {sql:'INSERT INTO usage_records(id,owner_id,job_id,attempt_id,purpose,provider,model,usage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',params:['usage-record-fixture',runtime.ownerId,usageJob.id,'usage-attempt-fixture','chat','fixture-provider','fixture-model',JSON.stringify({input_tokens:100,output_tokens:20,total_tokens:120,cached_tokens:40,cache_hit_available:true,cache_known_records:1,cache_unknown_records:0,cache_rate_available:true,cache_hit_rate:0.4,raw:{fixture_private:'must-not-be-returned'}}),new Date().toISOString()]},
    {sql:'INSERT INTO usage_records(id,owner_id,purpose,provider,model,usage_json,created_at) VALUES(?,?,?,?,?,?,?)',params:['usage-record-unknown-fixture',runtime.ownerId,'story_turn','fixture-provider','fixture-model',JSON.stringify({input_tokens:50,output_tokens:null,total_tokens:null,cached_tokens:null,cache_hit_available:false,cache_known_records:0,cache_unknown_records:1,settlement_status:'unsettled'}),new Date().toISOString()]}
  ]);
  const usagePage=await call('/api/v1/usage');
  assert.equal(usagePage.response.status,200);
  assert.equal(usagePage.payload.attempts[0].id,'usage-attempt-fixture');
  assert.equal(usagePage.payload.attempts[0].usage.cached_tokens,40);
  assert.equal(Object.hasOwn(usagePage.payload.attempts[0],'usage_json'),false);
  assert.equal(Object.hasOwn(usagePage.payload.attempts[0].usage,'raw'),false);
  assert.equal(Object.hasOwn(usagePage.payload.records[0].usage,'raw'),false);
  assert.equal(usagePage.payload.summary.cache_rate_available,false,'older uncached/unknown records must suppress a complete aggregate rate');

  runtime.queue.handlers.provider_unknown_fixture=async()=>{throw Object.assign(new Error('provider result unknown'),{code:'provider_result_unknown',status:502});};
  const unknownOutcome=await runtime.jobs.enqueue(runtime.ownerId,'provider_unknown_fixture','unknown-outcome-fixture','unknown-outcome-fixture',{});
  runtime.queue.wake();
  let unknownOutcomeJob;
  for(let attempt=0;attempt<80;attempt+=1){unknownOutcomeJob=(await call(`/api/v1/jobs/${encodeURIComponent(unknownOutcome.id)}`)).payload;if(unknownOutcomeJob.status==='interrupted_unknown')break;await new Promise((resolve)=>setTimeout(resolve,50));}
  assert.equal(unknownOutcomeJob.status,'interrupted_unknown');
  assert.equal(unknownOutcomeJob.error.message,'AI 请求超时，供应商是否已处理未知。请先查询原任务状态。');

  // Restart readback test: close current server & db, recreate runtime with same dataDir, verify story & artifact_pins readback
  await new Promise((resolve)=>runtime.server.close(()=>resolve()));
  await runtime.db.checkpoint().catch(()=>{});
  await runtime.db.close().catch(()=>{});

  const restartedRuntime=await createRuntime(runtimeConfig);
  restartedRuntime.server.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{
    restartedRuntime.server.once('listening',resolve);
    restartedRuntime.server.once('error',reject);
  });
  const restartedBase=`http://127.0.0.1:${restartedRuntime.server.address().port}`;

  const commandReplayResponse=await fetch(`${restartedBase}/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`,{
    method:'POST',headers:{origin:restartedBase,'content-type':'application/json'},body:JSON.stringify(commandBody),
  });
  assert.equal(commandReplayResponse.status,200);
  const commandReplay=await commandReplayResponse.json();
  assert.equal(commandReplay.receipt.already_applied,true,'authoring command receipts survive a server restart');
  assert.equal(commandReplay.receipt.revision_id,appliedCommands.payload.receipt.revision_id);

  const typedReplayResponse=await fetch(`${restartedBase}/api/v1/stories/${encodeURIComponent(rulesStory.id)}/commands`,{
    method:'POST',headers:{origin:restartedBase,'content-type':'application/json'},body:JSON.stringify(typedCommands),
  });
  assert.equal(typedReplayResponse.status,200);
  const typedReplay=await typedReplayResponse.json();
  assert.equal(typedReplay.receipt.already_applied,true,'mixed authoring command receipts survive a server restart');
  assert.equal(typedReplay.receipt.revision_id,typedApplied.payload.receipt.revision_id);

  const readbackResponse=await fetch(`${restartedBase}/api/v1/stories/${encodeURIComponent(story.id)}`,{headers:{origin:restartedBase}});
  assert.equal(readbackResponse.status,200);
  const readbackStory=await readbackResponse.json();
  assert.equal(readbackStory.id,story.id);
  assert.equal(readbackStory.revision,preservedMessageEdit.payload.story.revision);
  assert.equal(readbackStory.state.cursor.chapter_index,1);
  assert.equal(readbackStory.state.artifact_pins[instance.payload.logical_key].artifact_id,instance.payload.id);
  assert.equal(readbackStory.state.world.characters.some((c)=>c.id===instance.payload.data.id),true);

  const localConnectionsPath = path.join(dataDir, 'synthetic-godot-connections.json');
  const previousConnectionsPath = process.env.CHUANSHU_GODOT_CONNECTIONS_PATH;
  const importLocalConnections = async () => {
    const response = await fetch(`${restartedBase}/api/v1/connections/import-local`, { method: 'POST', headers: { origin: restartedBase } });
    return { response, payload: await response.json().catch(() => null) };
  };
  try {
    process.env.CHUANSHU_GODOT_CONNECTIONS_PATH = localConnectionsPath;
    await writeFile(localConnectionsPath, JSON.stringify({
      schema_version: 1,
      active_connection_id: 'fixture-local',
      connections: [{ id: 'fixture-local', name: '隔离导入连接', provider: 'openai-compatible', base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-import', enabled: true, api_key: 'local-only-import-key' }],
    }));
    const importedConnections = await importLocalConnections();
    assert.equal(importedConnections.response.status, 200, JSON.stringify(importedConnections.payload));
    assert.equal(importedConnections.payload.imported, 1);
    assert.equal(importedConnections.payload.active_connection_id, 'godot_fixture-local');
    assert.equal(importedConnections.payload.connections[0].hasKey, true);
    assert.equal(JSON.stringify(importedConnections.payload).includes('local-only-import-key'), false, 'local API keys must not be returned by the import route');
    const encryptedImportedKey = await restartedRuntime.db.get('SELECT ciphertext,iv,auth_tag FROM connection_secrets WHERE owner_id=? AND secret_ref=(SELECT secret_ref FROM connections WHERE owner_id=? AND id=?)', [restartedRuntime.ownerId, restartedRuntime.ownerId, 'godot_fixture-local']);
    assert.ok(encryptedImportedKey?.ciphertext && encryptedImportedKey?.iv && encryptedImportedKey?.auth_tag);
    assert.notEqual(encryptedImportedKey.ciphertext, 'local-only-import-key');
    assert.equal((await restartedRuntime.connections.forRequest(restartedRuntime.ownerId, 'godot_fixture-local')).api_key, 'local-only-import-key');

    await writeFile(localConnectionsPath, JSON.stringify({ schema_version: 2, connections: [] }));
    const invalidConfig = await importLocalConnections();
    assert.equal(invalidConfig.response.status, 422);
    assert.equal(invalidConfig.payload.error.code, 'legacy_connections_invalid');
    process.env.CHUANSHU_GODOT_CONNECTIONS_PATH = path.join(dataDir, 'missing-godot-connections.json');
    const missingConfig = await importLocalConnections();
    assert.equal(missingConfig.response.status, 404);
    assert.equal(missingConfig.payload.error.code, 'legacy_connections_missing');
    assert.equal((await restartedRuntime.connections.list(restartedRuntime.ownerId)).filter((row) => row.id === 'godot_fixture-local').length, 1, 'invalid or missing imports do not duplicate or partially write imported connections');
  } finally {
    if (previousConnectionsPath === undefined) delete process.env.CHUANSHU_GODOT_CONNECTIONS_PATH;
    else process.env.CHUANSHU_GODOT_CONNECTIONS_PATH = previousConnectionsPath;
  }

  await new Promise((resolve)=>restartedRuntime.server.close(()=>resolve()));
  await restartedRuntime.db.checkpoint().catch(()=>{});
  await restartedRuntime.db.close().catch(()=>{});
});
