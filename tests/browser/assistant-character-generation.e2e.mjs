import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  completeSyntheticCharacterCandidate,
  createEvidenceDirectory,
  startBrowserTestRuntime,
} from './fixtures/browser-runtime.mjs';

const waitFor = async (predicate, { timeoutMs = 15_000, intervalMs = 50, message = 'condition timed out' } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(message);
};

async function jsonCall(baseUrl, route, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { origin: baseUrl, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  assert.ok(response.ok, `${method} ${route} returned ${response.status}: ${JSON.stringify(payload)}`);
  return payload;
}

test('browser assistant previews source, confirms a complete character job, and checks touch roleplay layout', { timeout: 300_000 }, async (t) => {
  assert.equal(process.env.CHUANSHU_TEST_BROWSER, 'chromium', 'set CHUANSHU_TEST_BROWSER=chromium explicitly');
  const playwrightModulePath = process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE;
  assert.ok(playwrightModulePath && path.isAbsolute(playwrightModulePath), 'CHUANSHU_TEST_PLAYWRIGHT_MODULE must be an absolute module path');
  const evidenceDir = await createEvidenceDirectory();
  const runtimeContext = await startBrowserTestRuntime();
  const { runtime, baseUrl } = runtimeContext;
  const providerCounts = { assistant: 0, generation: 0, preparation: 0, recordQueries: 0, nativeProposals: 0, nativeCharacterGenerations: 0, toolLimit: 0, unexpected: [] };
  const providerTrace = [];
  const browserErrors = [];
  let browser;
  let context;
  let touchContext;
  let page;
  let touchPage;
  let traceStarted = false;
  let coverageStarted = false;
  let testPassed = false;
  let rawCoverage = null;
  let storyId = '';
  let assistantMessageId = '';
  let operationResult = null;
  let finalStory = null;
  let preparationJobId = '';
  let browserVersion = '';
  let assistantCharacterId = '';
  let touchPortraitBeforeFixGeometry = null;
  let touchPortraitGeometry = null;
  let touchLandscapeGeometry = null;
  let mobileDrawerLayering = null;
  let touchScrollGestures = null;
  let touchScrollBottomReadback = null;

  try {
    const workspace = await jsonCall(baseUrl, '/api/v1/workspaces', { method: 'POST', body: { name: '浏览器合成验收' } });
    const imported = await jsonCall(baseUrl, '/api/v1/documents/imports', {
      method: 'POST',
      body: {
        workspace_id: workspace.id,
        title: '浏览器角色生成原文',
        source: 'browser-e2e-fixture',
        text: '第1章\n阿青站在窗边，手里握着一张旧车票。\n\n第2章\n车票背面写着返回地址。',
      },
    });
    const seededStory = await jsonCall(baseUrl, '/api/v1/stories', {
      method: 'POST',
      body: {
        workspace_id: workspace.id,
        document_id: imported.document.id,
        start_chapter_index: 0,
        characters: [],
        world: {
          title: '浏览器助手角色生成验收',
          records: [{ id: 'browser-seed-record', title: '已有记录', content: '用于查询助手读取存档。' }],
          decisionCards: { 'browser-rule-card': { id: 'browser-rule-card', name: '先核实再行动', instructions: '只使用已经确认的线索。', state: { checked: false }, enabled: true } },
        },
      },
    });
    storyId = seededStory.id;

    const connection = await runtime.connections.save(runtime.ownerId, {
      name: 'isolated-browser-synthetic-provider', provider: 'test',
      base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-browser', api_key: 'local-only-browser-fixture',
    });
    await runtime.connections.setActive(runtime.ownerId, connection.id);
    runtime.provider.request = async ({ purpose, messages = [] }) => {
      const system = messages.filter((message) => message.role === 'system').map((message) => message.content || '').join('\n');
      if (purpose === 'chat' && system.startsWith('你是穿书中的故事档案助手')) {
        providerCounts.assistant += 1;
        const latestUser = messages.filter((message) => message.role === 'user').at(-1)?.content || '';
        const toolResult = messages.some((message) => message.role === 'tool');
        providerTrace.push({ latestUser, toolResult, roles: messages.map((message) => message.role), toolCallNames: messages.flatMap((message) => message.tool_calls || []).map((call) => call.function?.name || '') });
        const answer = (reply, action) => ({
          content: JSON.stringify({ reply, actions: action ? [action] : [] }),
          model: 'synthetic-browser-assistant', finish_reason: 'stop',
          usage: { input_tokens: 12, output_tokens: 11, total_tokens: 23 }, attempt_id: `browser-assistant-${providerCounts.assistant}`,
        });
        if (latestUser.includes('浏览器验收生成阿青')) {
          if (toolResult) return answer('我已核对选定原文范围，请先查看段落再确认生成。');
          providerCounts.nativeCharacterGenerations += 1;
          return {
            content: '', tool_calls: [
              { id: `browser-native-state-${providerCounts.nativeCharacterGenerations}`, type: 'function', function: { name: 'inspect_story_state', arguments: JSON.stringify({ section: 'overview' }) } },
              { id: `browser-native-add-${providerCounts.nativeCharacterGenerations}`, type: 'function', function: { name: 'generate_character_cards', arguments: JSON.stringify({
                summary: '根据第一章原文生成阿青的完整角色卡', intent: 'add', target_names: ['阿青'], selected_chapter_indices: [0],
              }) } },
            ],
            model: 'synthetic-browser-assistant', finish_reason: 'tool_calls',
            usage: { input_tokens: 12, output_tokens: 11, total_tokens: 23 }, attempt_id: `browser-native-add-${providerCounts.nativeCharacterGenerations}`,
          };
        }
        if (latestUser.includes('浏览器验收助手结构错误')) return {
          content: '{"reply":"SYNTHETIC_PRIVATE_ASSISTANT_OUTPUT",',
          model: 'synthetic-browser-assistant', finish_reason: 'stop',
          usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 }, attempt_id: 'browser-assistant-invalid-json-fixture',
        };
        if (latestUser.includes('浏览器验收刷新阿青')) {
          if (toolResult) return answer('我已按固定原文范围生成刷新建议；请查看来源范围后确认。');
          return {
            content: '', tool_calls: [{ id: `browser-native-generation-${providerCounts.assistant}`, type: 'function', function: { name: 'generate_character_cards', arguments: JSON.stringify({
              summary: '根据第一章原文刷新阿青角色卡', intent: 'refresh', target_names: ['阿青'], target_character_id: assistantCharacterId, selected_chapter_indices: [0],
            }) } }],
            model: 'synthetic-browser-assistant', finish_reason: 'tool_calls',
            usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 }, attempt_id: `browser-native-generation-${providerCounts.assistant}`,
          };
        }
        if (latestUser.includes('浏览器验收工具超限')) {
        providerCounts.toolLimit += 1;
        const callCount = 2;
        return {
            content: '', tool_calls: Array.from({ length: callCount }, (_, ordinal) => ({
              id: `browser-tool-limit-${providerCounts.toolLimit}-${ordinal + 1}`, type: 'function',
              function: { name: 'inspect_story_state', arguments: JSON.stringify({ section: 'overview' }) },
            })),
            model: 'synthetic-browser-assistant', finish_reason: 'tool_calls',
            usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 }, attempt_id: `browser-tool-limit-${providerCounts.toolLimit}`,
          };
        }
        if (latestUser.includes('浏览器验收查询存档记录')) {
          if (toolResult) {
            providerCounts.recordQueries += 1;
            return answer('我已读取当前存档记录，并核对了记录条目。');
          }
          return {
            content: '', tool_calls: [{ id: `browser-record-query-${providerCounts.assistant}`, type: 'function', function: { name: 'inspect_story_state', arguments: JSON.stringify({ section: 'records' }) } }],
            model: 'synthetic-browser-assistant', finish_reason: 'tool_calls',
            usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 }, attempt_id: `browser-assistant-${providerCounts.assistant}`,
          };
        }
        if (latestUser.includes('浏览器验收原生工具新增记录')) {
          if (toolResult) return answer('我已用作者工具校验新增记录并列出差异；请预览后确认。');
          providerCounts.nativeProposals += 1;
          return {
            content: '', tool_calls: [{ id: `browser-native-authoring-${providerCounts.nativeProposals}`, type: 'function', function: { name: 'propose_archive_change', arguments: JSON.stringify({
              summary: '原生工具新增浏览器验收记录',
              command: { id: 'browser-native-create-record', op: 'create', entity_type: 'record', entity_id: 'browser-native-created-record', patch: { title: '原生工具记录', content: '这条记录由原生作者工具提出。' } },
            }) } }],
            model: 'synthetic-browser-assistant', finish_reason: 'tool_calls',
            usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 }, attempt_id: `browser-native-authoring-${providerCounts.nativeProposals}`,
          };
        }
        if (latestUser.includes('浏览器验收新增记录')) return answer('我准备新增这条记录，先展示差异。', {
          type: 'authoring_commands', summary: '新增浏览器验收记录', commands: [{ id: 'browser-create-record', op: 'create', entity_type: 'record', entity_id: 'browser-created-record', patch: { title: '助手新增记录', content: '这条内容由互动助手新增。' } }],
        });
        if (latestUser.includes('浏览器验收修改记录')) return answer('我准备更新这条记录，先展示差异。', {
          type: 'authoring_commands', summary: '修改浏览器验收记录', commands: [{ id: 'browser-update-record', op: 'update', entity_type: 'record', entity_id: 'browser-created-record', patch: { content: '这条内容已由互动助手修改。' } }],
        });
        if (latestUser.includes('浏览器验收删除记录')) return answer('我准备删除这条记录，先展示差异。', {
          type: 'authoring_commands', summary: '删除浏览器验收记录', commands: [{ id: 'browser-delete-record', op: 'delete', entity_type: 'record', entity_id: 'browser-created-record' }],
        });
        if (latestUser.includes('浏览器验收删除规则卡')) return answer('我准备删除这张规则卡，先展示差异。', {
          type: 'authoring_commands', summary: '删除浏览器验收规则卡', commands: [{ id: 'browser-delete-decision-card', op: 'delete', entity_type: 'decision_card', entity_id: 'browser-rule-card' }],
        });
        if (latestUser.includes('浏览器验收修改角色卡背景')) return answer('我准备修改阿青的角色卡背景，先展示字段变化。', {
          type: 'edit_character', summary: '编辑阿青角色卡背景', character_id: assistantCharacterId, patch: { fixed: { background: '居住在旧城的旅人。' } },
        });
        if (latestUser.includes('浏览器验收移出阿青')) return answer('我会先展示角色和存档引用检查，确认后再移出当前故事。', {
          type: 'remove_character', summary: '从当前存档移出阿青', character_id: assistantCharacterId,
        });
        return {
          content: JSON.stringify({ reply: '合成助手没有匹配到验收问题。', actions: [] }),
          model: 'synthetic-browser-assistant', finish_reason: 'stop',
          usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 }, attempt_id: `browser-assistant-${providerCounts.assistant}`,
        };
      }
    if (purpose === 'character_generation') {
      providerCounts.generation += 1;
      if (providerCounts.generation === 1) {
        const invalid = completeSyntheticCharacterCandidate();
        invalid.candidates[0].character.fixed.description = 'SYNTHETIC_PRIVATE_CARD_FIELD';
        invalid.candidates[0].character.fixed = [];
        return {
          content: JSON.stringify(invalid), model: 'synthetic-browser-generation', finish_reason: 'stop',
          usage: { input_tokens: 18, output_tokens: 32, total_tokens: 50 }, attempt_id: 'browser-generation-invalid-card-fixture',
        };
      }
      const candidate = completeSyntheticCharacterCandidate();
      candidate.candidates[0].character.fixed.age = 24;
      candidate.candidates[0].inferred_fields = candidate.candidates[0].inferred_fields.filter((item) => item.field !== 'fixed.age');
      if (providerCounts.generation > 2) {
        delete candidate.candidates[0].initial_fields;
        candidate.candidates[0].character.fixed.background = '来自北方小城的旅人。';
      }
      return {
          content: JSON.stringify(candidate),
          model: 'synthetic-browser-generation', finish_reason: 'stop',
          usage: { input_tokens: 18, output_tokens: 32, total_tokens: 50 }, attempt_id: 'browser-generation-fixture',
        };
      }
      if (purpose === 'chapter_preparation') {
        providerCounts.preparation += 1;
        return {
          content: JSON.stringify({
            synopsis: { text: '阿青站在窗边，手里握着一张旧车票，等待接下来的变化。', citations: [{ source_id: 'S1', quote: '阿青站在窗边，手里握着一张旧车票。' }] },
            route_beats: [{ phase: '推进', summary: '阿青在窗边发现旧车票', citations: [{ source_id: 'S1', quote: '阿青站在窗边' }] }],
            people: [], scenes: [], events: [], facts: [], sentence_cards: [],
          }),
          model: 'synthetic-browser-preparation', finish_reason: 'stop',
          usage: { input_tokens: 9, output_tokens: 6, total_tokens: 15 }, attempt_id: 'browser-preparation-fixture',
        };
      }
      providerCounts.unexpected.push(purpose);
      throw new Error(`Unexpected synthetic provider purpose: ${purpose}`);
    };

    const { chromium, firefox } = await import(pathToFileURL(playwrightModulePath).href);
    const browserName = process.env.CHUANSHU_TEST_BROWSER;
    const browserType = browserName === 'chromium' ? chromium : browserName === 'firefox' ? firefox : null;
    assert.ok(browserType, `unsupported browser selection: ${browserName}`);
    const executablePath = browserName === 'chromium' ? process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE : undefined;
    browser = await browserType.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    browserVersion = browser.version();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    traceStarted = true;
    page = await context.newPage();
    page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
    page.on('requestfailed', (request) => browserErrors.push(`requestfailed: ${request.method()} ${request.url()} ${request.failure()?.errorText || ''}`));
    page.on('response', (response) => {
      if (response.url().startsWith(baseUrl) && response.status() >= 400) {
        browserErrors.push(`local response ${response.status()}: ${response.url()}`);
      }
      if (response.url() === `${baseUrl}/api/v1/stories/${encodeURIComponent(storyId)}/roleplay-preparation` && response.status() < 400) {
        response.json().then((payload) => { preparationJobId = String(payload.job_id || ''); }).catch(() => {});
      }
    });
    if (browserName === 'chromium') {
      await page.coverage.startJSCoverage({ resetOnNavigation: false });
      coverageStarted = true;
    }

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.locator('#card-first-message,#character-card-first-message').count(),0,'retired opening lines stay absent');
    for (const id of [
      'card-name', 'card-role', 'card-gender', 'card-age', 'card-mbti', 'card-hair-color', 'card-description', 'card-background', 'card-appearance', 'card-body',
      'card-personality', 'card-identity', 'character-card-name', 'character-card-role', 'character-card-gender', 'character-card-age', 'character-card-mbti', 'character-card-hair-color', 'character-card-description',
      'character-card-background', 'character-card-appearance', 'character-card-body',
      'character-card-personality', 'character-card-identity',
    ]) {
      assert.equal(await page.locator(`#${id}`).evaluate((element) => element.maxLength), -1, `${id} must not impose a fixed profile field length cap`);
    }
    await page.locator('#open-workspace-picker').click();
    await page.locator(`#workspace-picker-grid button[data-workspace-id="${workspace.id}"]`).click();
    await page.locator('#open-stories-picker').click();
    await page.locator('#story-list button.story-card-main').filter({ hasText: '浏览器助手角色生成验收' }).click();

    assert.equal(await page.locator('#open-story-reader').count(),0);
    await page.locator('#open-library-picker').click();
    await page.locator('#library-unified-documents .story-action-btn').filter({hasText:'阅读'}).first().click();
    await page.locator('#reader-content').filter({ hasText: '阿青站在窗边' }).waitFor({ state: 'visible' });
    await page.locator('#open-stories-picker').click();
    await page.locator('#story-list button.story-card-main').filter({hasText:'浏览器助手角色生成验收'}).click();
    await page.locator('#story-roleplay-panel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#story-reader-panel').isVisible(), false, 'reader return restores the roleplay pane');

    await page.setViewportSize({ width: 834, height: 1112 });
    for (const view of ['reader', 'story', 'chat', 'settings', 'story']) {
      await page.locator(`#mobile-nav button[data-view="${view}"]`).click();
      await page.locator(`#${view}-view`).waitFor({ state: 'visible' });
      assert.equal(await page.locator(`#mobile-nav button[data-view="${view}"]`).getAttribute('class').then((value) => value.includes('active')), true, `${view} navigation button should be active`);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('button[data-story-mode="assistant"]').click();
    await page.locator('#story-assistant-input').fill('浏览器验收生成阿青：请依据第一章原文生成完整角色卡');
    await page.locator('#send-assistant-message').click();

    const previewButton = page.locator('.archive-action-card button').filter({ hasText: '预览原文范围' });
    await previewButton.waitFor({ state: 'visible', timeout: 30_000 });
    assert.equal(providerCounts.assistant, 2, 'the native tool call and final assistant response were requested once each');
    assert.equal(providerCounts.generation, 0, 'the assistant proposal itself does not call character generation');
    await previewButton.click();
    await page.locator('#toast').filter({ hasText: '尚未调用生成模型' }).waitFor({ state: 'visible' });
    await page.locator('.archive-action-card details.archive-action-preview pre').filter({ hasText: '阿青站在窗边' }).waitFor({ state: 'visible' });
    const confirmGeneration = page.locator('.archive-action-card button').filter({ hasText: '确认生成并更新故事' });
    await confirmGeneration.waitFor({ state: 'visible' });
    assert.equal(providerCounts.generation, 0, 'source preview must not call the generation provider');

    await confirmGeneration.click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    assert.match(await page.locator('#app-dialog-message').textContent(), /可能产生模型费用/u);
    await page.locator('#app-dialog-confirm').click();
    const retryGeneration = page.locator('.archive-action-card button').filter({ hasText: '重试角色卡生成' });
    await retryGeneration.waitFor({ state: 'visible', timeout: 45_000 });
    const failedGenerationMessages = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`);
    const failedGenerationReply = failedGenerationMessages.messages.findLast((message) => message.role === 'assistant' && message.metadata?.actions?.some((action) => action.type === 'generate_character_cards'));
    const failedGenerationOperations = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(failedGenerationReply.id)}/operations`);
    const failedGenerationOperation = failedGenerationOperations.operations.find((item) => item.tool_name === 'generate_character_cards');
    const failedGenerationJobId = failedGenerationOperation?.job?.id;
    assert.equal(failedGenerationOperation?.job?.status, 'failed', 'the first synthetic generation failure is durably readable');
    assert.equal(failedGenerationOperation?.action_ordinal, 1, 'the UI resolves the generation operation through the action reference when another native tool preceded it');
    assert.deepEqual(failedGenerationOperation?.job?.error?.diagnostics?.[0], {
      batch_index: 0, candidate_index: 0, code: 'generation_card_incomplete', field_path: 'fixed.name', reason: 'missing_required_field',
    });
    assert.equal(JSON.stringify(failedGenerationOperation.job.error).includes('SYNTHETIC_PRIVATE_CARD_FIELD'), false, 'job diagnostics never retain generated field text');
    const failureReceipt = page.locator('.archive-action-card details.assistant-operation-receipts pre').first();
    const failureReceiptText = await failureReceipt.textContent();
    assert.match(failureReceiptText, /missing_required_field/u);
    assert.match(failureReceiptText, /fixed\.name/u, 'the failed generation details are visible in the assistant card');
    await retryGeneration.click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    assert.match(await page.locator('#app-dialog-message').textContent(), /可能产生模型费用/u);
    await page.locator('#app-dialog-confirm').click();
    const previewCandidatesButton = page.locator('.archive-action-card button').filter({ hasText: '预览生成候选' });
    await previewCandidatesButton.waitFor({ state: 'visible', timeout: 45_000 });
    await previewCandidatesButton.click();
    await page.locator('#character-generation-dialog[open]').waitFor({ state: 'visible' });
    const candidatePanel = page.locator('#generation-candidates');
    const expandCandidates = candidatePanel.getByRole('button', { name: /展开候选/u });
    await expandCandidates.waitFor({ state: 'visible' });
    await expandCandidates.click();
    const generationCandidateCard = candidatePanel.locator('.generation-candidate').filter({ hasText: '阿青' }).last();
    await generationCandidateCard.waitFor({ state: 'visible' });
    const readyOperations = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(failedGenerationReply.id)}/operations`);
    const readyCandidateId = String(readyOperations.operations.find((item) => item.tool_name === 'generate_character_cards')?.job?.result?.candidate_ids?.[0] || '');
    assert.ok(readyCandidateId, 'the ready job returns a candidate ID for review');
    const readyCandidate = await jsonCall(baseUrl, `/api/v1/candidates/${encodeURIComponent(readyCandidateId)}`);
    assert.equal(readyCandidate.status, 'ready', 'generation produces a reviewable candidate instead of applying it automatically');
    assert.equal(readyCandidate.data.character.fixed.age, '24岁', 'the reviewed card stores one exact age');
    assert.equal(readyCandidate.data.inferred_fields.some((item) => item.field === 'fixed.age'), false, 'the age carries no inference rationale or metadata');
    assert.doesNotMatch(JSON.stringify(readyCandidate.data.character), /推断|推测|推定/u, 'the reviewed character card contains no provenance wording');
    await generationCandidateCard.getByRole('button', { name: '应用并加入当前名册' }).click();
    await generationCandidateCard.getByRole('button', { name: '已加入名册 · 已启用' }).waitFor({ state: 'visible', timeout: 20_000 });
    await page.locator('#character-generation-dialog [data-close-dialog="character-generation-dialog"]').click();
    assert.equal(providerCounts.generation, 2, 'the initial failed attempt and explicit retry are both synthetic provider requests');
    assert.deepEqual(providerCounts.unexpected, []);

    const assistantMessages = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`);
    const assistantMessage = assistantMessages.messages.findLast((message) => message.role === 'assistant' && message.metadata?.actions?.some((action) => action.type === 'generate_character_cards'));
    assert.ok(assistantMessage, 'the confirmed tool proposal is persisted on the assistant message');
    assistantMessageId = assistantMessage.id;
    operationResult = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(assistantMessageId)}/operations`);
    const operation = operationResult.operations.find((item) => item.tool_name === 'generate_character_cards');
    assert.equal(operation?.job?.status, 'ready');
    assert.notEqual(operation?.job?.id, failedGenerationJobId, 'the existing operation now points to the retry child job');
    assert.equal(operation?.receipt?.job_id, operation?.job?.id);
    const retriedGenerationJob = await jsonCall(baseUrl, `/api/v1/jobs/${encodeURIComponent(operation.job.id)}`);
    assert.equal(retriedGenerationJob.request.retry_of, failedGenerationJobId, 'the retried job durably links to the failed parent');
    finalStory = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    const addedCharacter = finalStory.state.world.characters.find((character) => character.fixed?.name === '阿青');
    assert.ok(addedCharacter, 'the generated character is readable from the current story revision');
    assert.equal(addedCharacter.present, true, 'new roster members are enabled without opening the editor');
    assert.equal(addedCharacter.temporary.present, true);
    assert.deepEqual(addedCharacter.location.path,['旧城','窗边']);
    assert.notDeepEqual(addedCharacter.location.path,finalStory.state.world.location.path);
    assert.equal(addedCharacter.sceneParticipation?.mode, 'none','an enabled character elsewhere does not teleport into the current scene');
    assert.ok(addedCharacter.fixed.appearance && addedCharacter.fixed.body, 'the card keeps substantive appearance and body fields');
    assert.equal(addedCharacter.fixed.background, '来自旧城的旅人。', 'background stays general rather than narrating the source scene');
    assert.doesNotMatch(JSON.stringify(addedCharacter.fixed), /推断|推测|推定/u, 'provenance language never leaks into fixed card values');
    assistantCharacterId = addedCharacter.id;

    const sendAssistantPrompt = async (prompt) => {
      await page.locator('#story-assistant-input').fill(prompt);
      await page.locator('#send-assistant-message').click();
    };
    const confirmAssistantAuthoring = async (prompt, summary) => {
      await sendAssistantPrompt(prompt);
      const actionCard = page.locator('#assistant-message-list .archive-action-card').filter({ hasText: summary }).last();
      const previewAuthoring = actionCard.getByRole('button', { name: '预览作者命令' });
      await previewAuthoring.waitFor({ state: 'visible', timeout: 20_000 });
      await previewAuthoring.click();
      const confirmApply = actionCard.getByRole('button', { name: '确认应用建议' });
      await confirmApply.waitFor({ state: 'visible' });
      await confirmApply.click();
      await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
      await page.locator('#app-dialog-confirm').click();
      await actionCard.getByRole('button', { name: '已应用到故事' }).waitFor({ state: 'visible', timeout: 20_000 });
    };

    const malformedPrompt = '浏览器验收助手结构错误：返回无效 JSON';
    await sendAssistantPrompt(malformedPrompt);
    const failedAssistantBubble = page.locator('#assistant-message-list .chat-message.failed').filter({ hasText: '助手请求失败' }).last();
    await failedAssistantBubble.waitFor({ state: 'visible', timeout: 20_000 });
    await page.locator('#assistant-error').filter({ hasText: '结构化 JSON 校验' }).waitFor({ state: 'visible' });
    assert.doesNotMatch(await failedAssistantBubble.textContent(), /正在读取/u, 'a failed request must not leave a loading placeholder in chat');
    assert.doesNotMatch(await failedAssistantBubble.textContent(), /SYNTHETIC_PRIVATE_ASSISTANT_OUTPUT/u, 'raw malformed model output stays hidden');
    assert.equal(await page.locator('#send-assistant-message').isEnabled(), true, 'the composer is usable again after an invalid response');
    const malformedMessages = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`);
    const malformedPromptMessage = malformedMessages.messages.findLast((message) => message.role === 'user' && message.content === malformedPrompt);
    assert.ok(malformedPromptMessage);
    assert.equal(malformedMessages.messages.some((message) => message.role === 'assistant' && message.metadata?.assistant_turn_id === malformedPromptMessage.id), false, 'invalid structured output creates no assistant reply or actions');

    await confirmAssistantAuthoring('浏览器验收新增记录', '新增浏览器验收记录');
    let archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.records.find((item) => item.id === 'browser-created-record')?.content, '这条内容由互动助手新增。');
    await sendAssistantPrompt('浏览器验收查询存档记录');
    await page.locator('#assistant-message-list .message-tool-trace').filter({ hasText: '存档状态查询' }).last().waitFor({ state: 'visible', timeout: 20_000 });
    await page.waitForFunction(() => document.querySelector("#assistant-message-list")?.textContent?.includes("我已读取当前存档记录，并核对了记录条目。"), null, { timeout: 20_000 });
    assert.equal(providerCounts.recordQueries, 1, 'the assistant read the records section through its read-only archive tool');
    const assistantReadMessages = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`);
    const readReply = assistantReadMessages.messages.findLast((message) => message.role === 'assistant' && message.content === '我已读取当前存档记录，并核对了记录条目。');
    assert.ok(readReply?.metadata?.tools_used?.some((tool) => tool.name === 'inspect_story_state' && tool.ok));
    const readReceipts = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(readReply.id)}/operations`);
    assert.equal(readReceipts.operations[0]?.status, 'completed');
    assert.match(JSON.stringify(readReceipts.operations[0]?.receipt), /browser-created-record/u);

    await confirmAssistantAuthoring('浏览器验收原生工具新增记录', '原生工具新增浏览器验收记录');
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.records.find((item) => item.id === 'browser-native-created-record')?.content, '这条记录由原生作者工具提出。');
    const nativeReply = (await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`)).messages.findLast((message) => message.metadata?.actions?.some((action) => action.summary === '原生工具新增浏览器验收记录'));
    assert.ok(nativeReply?.metadata?.tools_used?.some((tool) => tool.name === 'propose_archive_change' && tool.ok));
    assert.equal(nativeReply.metadata.actions.length, 1, 'the native function proposal is normalized once into the confirmation UI');
    const nativeOperations = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(nativeReply.id)}/operations`);
    assert.equal(nativeOperations.operations[0]?.status, 'completed');
    assert.equal(nativeOperations.operations[0]?.receipt?.confirmation_required, true);
    assert.equal(providerCounts.nativeProposals, 1);
    assert.equal(providerCounts.nativeCharacterGenerations, 1, 'the native add proposal uses the generated operation linked after another tool');

    await sendAssistantPrompt('浏览器验收工具超限');
    await page.locator('#assistant-error').filter({ hasText: '已达上限' }).waitFor({ state: 'visible', timeout: 30_000 });
    const limitedPrompt = page.locator('#assistant-message-list .chat-message.user').filter({ hasText: '浏览器验收工具超限' }).last();
    const limitedReceipts = limitedPrompt.locator('details.assistant-operation-receipts');
    await limitedReceipts.locator('summary').first().click();
    await limitedReceipts.locator('summary').filter({ hasText: '6 项（4 已完成，2 失败）' }).waitFor({ state: 'visible', timeout: 15_000 });
    const limitedReceiptText = await limitedReceipts.textContent();
    assert.match(limitedReceiptText, /story_assistant_tool_limit/u, 'the refused call exposes its persisted failure receipt');
    assert.match(limitedReceiptText, /4 已完成，2 失败/u, 'the receipt summary distinguishes completed and refused operations');
    assert.equal(providerCounts.toolLimit, 3, 'the browser path stops after three tool-response rounds');
    await limitedReceipts.locator('summary').first().click();

    await confirmAssistantAuthoring('浏览器验收修改记录', '修改浏览器验收记录');
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.records.find((item) => item.id === 'browser-created-record')?.content, '这条内容已由互动助手修改。');
    await confirmAssistantAuthoring('浏览器验收删除记录', '删除浏览器验收记录');
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.records.some((item) => item.id === 'browser-created-record'), false);
    await confirmAssistantAuthoring('浏览器验收删除规则卡', '删除浏览器验收规则卡');
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.decisionCards['browser-rule-card'], undefined);
    const decisionCardReply = (await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`)).messages.findLast((message) => message.metadata?.actions?.some((action) => action.summary === '删除浏览器验收规则卡'));
    assert.ok(decisionCardReply);
    const decisionCardRequestId = `assistant:${storyId}:${decisionCardReply.id}:0`;
    const decisionCardReceipt = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(decisionCardRequestId)}`);
    assert.equal(decisionCardReceipt.status, 'applied');
    assert.equal(decisionCardReceipt.undoable, true);
    const decisionCardActionCard = page.locator('#assistant-message-list .archive-action-card').filter({ hasText: '删除浏览器验收规则卡' }).last();
    await decisionCardActionCard.getByRole('button', { name: '撤销这项修改' }).click();
    await waitFor(async () => (await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(decisionCardRequestId)}`)).status === 'undone', { timeoutMs: 20_000, message: 'decision-card undo receipt was not persisted' });
    await decisionCardActionCard.getByText('已撤销', { exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.decisionCards['browser-rule-card'].name, '先核实再行动');
    assert.equal((await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(decisionCardRequestId)}`)).status, 'undone');

    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    const originalBackground = archiveReadback.state.world.characters.find((character) => character.id === assistantCharacterId).fixed.background;
    await sendAssistantPrompt('浏览器验收修改角色卡背景');
    const fixedEditCard = page.locator('#assistant-message-list .archive-action-card').filter({ hasText: '编辑阿青角色卡背景' }).last();
    await fixedEditCard.getByText('编辑角色卡资料', { exact: true }).waitFor({ state: 'visible' });
    await fixedEditCard.getByRole('button', { name: '预览并应用建议' }).waitFor({ state: 'visible', timeout: 20_000 });
    await fixedEditCard.getByRole('button', { name: '预览并应用建议' }).click();
    const confirmFixedEdit = fixedEditCard.getByRole('button', { name: '确认应用建议' });
    await confirmFixedEdit.waitFor({ state: 'visible' });
    await confirmFixedEdit.click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    await page.locator('#app-dialog-confirm').click();
    await fixedEditCard.getByRole('button', { name: '已应用到故事' }).waitFor({ state: 'visible', timeout: 20_000 });
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    const editedCharacter = archiveReadback.state.world.characters.find((character) => character.id === assistantCharacterId);
    assert.equal(editedCharacter.fixed.background, '居住在旧城的旅人。');
    assert.doesNotMatch(JSON.stringify(editedCharacter.fixed), /推断|推测|推定/u);
    const fixedEditReply = (await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`)).messages.findLast((message) => message.metadata?.actions?.some((action) => action.summary === '编辑阿青角色卡背景'));
    assert.ok(fixedEditReply);
    const fixedEditRequestId = `assistant:${storyId}:${fixedEditReply.id}:0`;
    const fixedEditReceipt = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(fixedEditRequestId)}`);
    assert.equal(fixedEditReceipt.status, 'applied');
    assert.equal(fixedEditReceipt.undoable, true);
    const fixedEditFieldChange = fixedEditReceipt.changes.find((change) => change.path.endsWith('fixed.background'));
    assert.equal(fixedEditFieldChange?.before, originalBackground);
    assert.equal(fixedEditFieldChange?.after, editedCharacter.fixed.background);
    await fixedEditCard.getByRole('button', { name: '撤销这项修改' }).click();
    await fixedEditCard.locator('button.quiet-button.compact').filter({ hasText: '已撤销' }).waitFor({ state: 'visible', timeout: 20_000 });
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.characters.find((character) => character.id === assistantCharacterId).fixed.background, originalBackground);
    assert.equal((await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(fixedEditRequestId)}`)).status, 'undone');

    await sendAssistantPrompt('浏览器验收修改角色卡背景');
    const refreshLockCard = page.locator('#assistant-message-list .archive-action-card').filter({ hasText: '编辑阿青角色卡背景' }).last();
    await refreshLockCard.getByRole('button', { name: '预览并应用建议' }).click();
    await refreshLockCard.getByRole('button', { name: '确认应用建议' }).click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    await page.locator('#app-dialog-confirm').click();
    await refreshLockCard.getByRole('button', { name: '已应用到故事' }).waitFor({ state: 'visible', timeout: 20_000 });

    await sendAssistantPrompt('浏览器验收刷新阿青');
    const refreshCard = page.locator('#assistant-message-list .archive-action-card').filter({ hasText: '根据第一章原文刷新阿青角色卡' }).last();
    const previewRefreshSource = refreshCard.getByRole('button', { name: '预览原文范围' });
    await previewRefreshSource.waitFor({ state: 'visible', timeout: 20_000 });
    const refreshReply = (await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`)).messages.findLast((message) => message.metadata?.actions?.some((action) => action.summary === '根据第一章原文刷新阿青角色卡'));
    assert.ok(refreshReply?.metadata?.tools_used?.some((tool) => tool.name === 'generate_character_cards' && tool.ok), 'native generation tool calls are dispatched and normalized into an action card');
    const refreshOperations = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages/${encodeURIComponent(refreshReply.id)}/operations`);
    assert.equal(refreshOperations.operations.length, 1);
    assert.equal(refreshOperations.operations[0].tool_name, 'generate_character_cards');
    assert.equal(refreshOperations.operations[0].status, 'completed');
    assert.equal(refreshOperations.operations[0].receipt?.stage, 'generation_proposal');
    assert.equal(refreshOperations.operations[0].receipt?.confirmation_required, true);
    assert.equal(providerCounts.generation, 2, 'native tool dispatch and source preview do not call the generation provider');
    await previewRefreshSource.click();
    const queueRefresh = refreshCard.getByRole('button', { name: '确认生成刷新候选' });
    await queueRefresh.waitFor({ state: 'visible' });
    await queueRefresh.click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    assert.match(await page.locator('#app-dialog-message').textContent(), /确认前不会修改现有角色卡/u);
    await page.locator('#app-dialog-confirm').click();
    const reviewRefresh = refreshCard.getByRole('button', { name: '预览刷新差异' });
    await reviewRefresh.waitFor({ state: 'visible', timeout: 45_000 });
    await reviewRefresh.click();
    await refreshCard.getByRole('button', { name: '确认刷新角色卡' }).waitFor({ state: 'visible' });
    const refreshPreviewText = await waitFor(async () => {
      const text = await refreshCard.locator('.archive-action-preview pre').textContent();
      return text?.includes('fixed.background') && text.includes('手动锁定') ? text : '';
    }, { timeoutMs: 10_000, message: 'refresh diff preview did not replace the source proposal with the locked-field diff' });
    assert.match(refreshPreviewText, /fixed\.background/u);
    assert.match(refreshPreviewText, /手动锁定/u);
    await refreshCard.getByRole('button', { name: '确认刷新角色卡' }).evaluate((button) => button.click());
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    assert.match(await page.locator('#app-dialog-title').textContent(), /应用角色卡刷新/u);
    await page.locator('#app-dialog-confirm').click();
    await refreshCard.getByRole('button', { name: '已刷新并同步到故事' }).waitFor({ state: 'visible', timeout: 20_000 });
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.characters.find((character) => character.id === assistantCharacterId).fixed.background, '居住在旧城的旅人。', 'browser refresh preview preserves a manually locked background');
    assert.equal(providerCounts.generation, 3, 'refresh review applies the already-generated candidate without another generation call');

    await sendAssistantPrompt('浏览器验收移出阿青');
    const removeCharacterCard = page.locator('#assistant-message-list .archive-action-card').filter({ hasText: '从当前存档移出阿青' }).last();
    const previewRemoval = removeCharacterCard.getByRole('button', { name: '预览并应用建议' });
    await previewRemoval.waitFor({ state: 'visible', timeout: 20_000 });
    await previewRemoval.click();
    const confirmRemoval = removeCharacterCard.getByRole('button', { name: '确认移出角色' });
    await confirmRemoval.waitFor({ state: 'visible' });
    await confirmRemoval.click();
    await page.locator('#app-dialog[open]').waitFor({ state: 'visible' });
    assert.match(await page.locator('#app-dialog-title').textContent(), /从当前存档移出角色/u);
    assert.match(await page.locator('#app-dialog-message').textContent(), /不会删除作品角色卡/u);
    await page.locator('#app-dialog-confirm').click();
    await removeCharacterCard.getByRole('button', { name: '已应用到故事' }).waitFor({ state: 'visible', timeout: 20_000 });
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(archiveReadback.state.world.characters.some((character) => character.id === assistantCharacterId), false);
    const removalReply = (await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/assistant-messages?limit=100`)).messages.findLast((message) => message.metadata?.actions?.some((action) => action.type === 'remove_character'));
    assert.ok(removalReply);
    const removalRequestId = `assistant:${storyId}:${removalReply.id}:0`;
    const removalReceipt = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(removalRequestId)}`);
    assert.equal(removalReceipt.status, 'applied');
    assert.equal(removalReceipt.undoable, true);
    await removeCharacterCard.getByRole('button', { name: '撤销这项修改' }).click();
    await removeCharacterCard.locator('button.quiet-button.compact').filter({ hasText: '已撤销' }).waitFor({ state: 'visible', timeout: 20_000 });
    archiveReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.ok(archiveReadback.state.world.characters.some((character) => character.id === assistantCharacterId));
    assert.equal((await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}/commands/${encodeURIComponent(removalRequestId)}`)).status, 'undone');
    assert.deepEqual(browserErrors, [], `browser errors or failed local requests: ${browserErrors.join('\n')}`);

    await page.locator('button[data-story-mode="roleplay"]').click();
    await page.locator('.right-panel-tabs button[data-right-tab="settings"]').click();
    await page.locator('#story-location-authoring').waitFor({ state: 'visible' });
    await page.locator('#location-new-draft').click();
    await page.locator('#location-draft-name').fill('浏览器草稿地点');
    await page.locator('#location-draft-description').fill('本地草稿预览后保存。');
    await page.locator('#location-preview-save').click();
    await page.locator('#location-authoring-status').filter({ hasText: '存档尚未改变' }).waitFor({ state: 'visible' });
    const draftPreview = JSON.parse(await page.locator('#location-authoring-preview').textContent());
    const draftLocationId = draftPreview.changes[0]?.after?.id;
    assert.ok(draftLocationId, 'the location draft preview contains the stable candidate ID');
    let locationReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(locationReadback.state.world.locationRegistry.some((entry) => entry.id === draftLocationId), false, 'draft preview does not mutate the archive');
    await page.locator('#location-confirm-save').click();
    await page.locator('#location-authoring-status').filter({ hasText: '持久化回读' }).waitFor({ state: 'visible', timeout: 20_000 });
    locationReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(locationReadback.state.world.locationRegistry.find((entry) => entry.id === draftLocationId)?.description, '本地草稿预览后保存。');
    await page.locator('[data-location-lock="name"]').check();
    await page.locator('#location-preview-save').click();
    await page.locator('#location-authoring-status').filter({ hasText: '存档尚未改变' }).waitFor({ state: 'visible' });
    await page.locator('#location-confirm-save').click();
    await page.locator('#location-authoring-status').filter({ hasText: '持久化回读' }).waitFor({ state: 'visible', timeout: 20_000 });
    locationReadback = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.ok(locationReadback.state.world.locationRegistry.find((entry) => entry.id === draftLocationId)?.lockedFields.includes('name'));

    await page.locator('.right-panel-tabs button[data-right-tab="characters"]').click();
    const roster = page.locator('#right-panel-content');
    await roster.locator('.roster-selected-name').filter({ hasText: '阿青' }).waitFor({ state: 'visible' });
    await roster.locator('.roster-empty').filter({ hasText: '当前场景没有角色。' }).waitFor({ state: 'visible' });
    await roster.getByRole('button', { name: '其他场景角色（1）', exact: true }).waitFor({ state: 'visible' });
    assert.equal(preparationJobId, '', 'roleplay no longer queues chapter preparation');
    assert.equal(providerCounts.preparation, 0, 'opening a story must not generate chapter summaries');
    assert.deepEqual(providerCounts.unexpected, []);
    assert.deepEqual(browserErrors, [], `browser errors or failed local requests: ${browserErrors.join('\n')}`);
    await page.screenshot({ path: path.join(evidenceDir, 'assistant-character-generation.png'), fullPage: true });

    touchContext = await browser.newContext({ viewport: { width: 834, height: 1112 }, isMobile: true, hasTouch: true });
    touchPage = await touchContext.newPage();
    touchPage.setDefaultTimeout(10_000);
    touchPage.on('pageerror', (error) => browserErrors.push(`touch pageerror: ${error.message}`));
    touchPage.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`touch console: ${message.text()}`); });
    touchPage.on('requestfailed', (request) => browserErrors.push(`touch requestfailed: ${request.method()} ${request.url()} ${request.failure()?.errorText || ''}`));
    touchPage.on('response', (response) => {
      if (response.url().startsWith(baseUrl) && response.status() >= 400) {
        browserErrors.push(`touch local response ${response.status()}: ${response.url()}`);
      }
    });
    await touchPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await touchPage.locator('#story-view:not(.hidden)').waitFor({ state: 'visible', timeout: 20_000 });
    await touchPage.locator('button[data-story-mode="roleplay"]').click();
    await touchPage.setViewportSize({ width: 889, height: 1360 });

    await touchPage.locator('#mobile-context-toggle').click();
    await touchPage.locator('#right-panel.is-open').waitFor({ state: 'visible' });
    await touchPage.locator('#right-panel-content .roster-selected-name').filter({ hasText: '阿青' }).waitFor({ state: 'visible' });
    await touchPage.evaluate(() => {
      const list = document.querySelector('#story-message-list');
      const stream = document.createElement('div');
      stream.className = 'story-conversation-stream';
      const passages = [
        '窗外的风掠过廊檐，纸页被吹得轻轻翻动。她停下脚步，抬头看向走廊尽头。',
        '你听见门后有人压低声音交谈，于是放慢了脚步，留意他们接下来会做什么。',
        '远处传来一声轻响，屋内的谈话忽然停住，新的动静从门边传来。',
      ];
      for (let index = 0; index < 9; index += 1) {
        const text = passages[index % passages.length].repeat(12);
        const message = document.createElement('article');
        message.className = 'story-message story-message-character';
        message.innerHTML = `<div class="story-message-heading"><strong class="story-message-speaker">角色 ${index + 1}</strong></div><p class="story-message-content"></p>`;
        message.querySelector('.story-message-content').textContent = text;
        stream.append(message);
      }
      list.replaceChildren(stream);
      list.scrollTop = 0;
      const selected = document.querySelector('#right-panel-content .roster-selected-scroll');
      for (let index = 0; index < 30; index += 1) {
        const row = document.createElement('p');
        row.textContent = `可滚动角色资料 ${index + 1}。用于验证抽屉底部内容能够到达。`;
        selected.append(row);
      }
    });

    const measurePortraitGeometry = () => touchPage.evaluate(() => {
      const rect = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const { top, right, bottom, left, height, width } = element.getBoundingClientRect();
        return { top, right, bottom, left, height, width };
      };
      const composerStyle = getComputedStyle(document.querySelector('#story-controls'));
      const messageList = document.querySelector('#story-message-list');
      return {
        viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
        touchPortrait: matchMedia('(any-pointer: coarse) and (orientation: portrait)').matches,
        navDisplay: getComputedStyle(document.querySelector('#mobile-nav')).display,
        workspaceColumns: getComputedStyle(document.querySelector('.workspace-layout')).gridTemplateColumns,
        roleplayChildren: Array.from(document.querySelector('#story-roleplay-panel')?.children || []).map((element) => {
          const { top, bottom, height } = element.getBoundingClientRect();
          return { id: element.id || element.className || element.tagName.toLowerCase(), top, bottom, height };
        }),
        location: rect('#story-location-bar > .story-location-bar'),
        sourceMeta: rect('.source-grounding-meta'),
        transcript: rect('#story-message-list'),
        transcriptScroll: { clientHeight: messageList?.clientHeight, scrollHeight: messageList?.scrollHeight, overflowY: getComputedStyle(messageList).overflowY },
        firstMessage: rect('#story-message-list .story-message'),
        firstMessageText: document.querySelector('#story-message-list .story-message-content')?.textContent,
        composer: rect('#story-controls'),
        composerParts: Array.from(document.querySelector('#story-controls')?.children || []).map((element) => {
          const { top, bottom, height } = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return { id: element.id || element.className || element.tagName.toLowerCase(), top, bottom, height, display: style.display, marginTop: style.marginTop, marginBottom: style.marginBottom };
        }),
        composerStyle: { height: composerStyle.height, minHeight: composerStyle.minHeight, maxHeight: composerStyle.maxHeight, flex: composerStyle.flex, alignContent: composerStyle.alignContent, gridTemplateRows: composerStyle.gridTemplateRows, position: composerStyle.position, boxSizing: composerStyle.boxSizing },
        panel: rect('#story-roleplay-panel'),
        contextToggle: rect('#mobile-context-toggle'),
        rightDrawer: rect('#right-panel'),
        rightContent: rect('#right-panel-content'),
      };
    });
    const beforeFixRules = await touchPage.evaluate(() => {
      const sheets = Array.from(document.styleSheets);
      const sheetIndex = sheets.findIndex((sheet) => sheet.href?.includes('styles.css'));
      const sheet = sheets[sheetIndex];
      if (!sheet) throw new Error('same-origin stylesheet not found for baseline geometry');
      const first = sheet.cssRules.length;
      sheet.insertRule('.workspace-layout[data-story-mode="roleplay"] > .right-panel { width: 400px !important; }', first);
      sheet.insertRule('.workspace-layout[data-story-mode="roleplay"] #story-controls { min-height: 300px !important; }', first + 1);
      return { sheetIndex, indexes: [first, first + 1] };
    });
    await touchPage.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    touchPortraitBeforeFixGeometry = await measurePortraitGeometry();
    await touchPage.screenshot({ path: path.join(evidenceDir, 'ipad-portrait-889x1360-before-fix.png'), fullPage: false });
    await touchPage.evaluate(({ sheetIndex, indexes }) => {
      const sheet = document.styleSheets[sheetIndex];
      for (const index of indexes.slice().reverse()) sheet.deleteRule(index);
    }, beforeFixRules);
    await touchPage.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const portraitGeometry = await measurePortraitGeometry();
    touchPortraitGeometry = portraitGeometry;
    assert.equal(portraitGeometry.touchPortrait, true, JSON.stringify(portraitGeometry));
    assert.notEqual(portraitGeometry.navDisplay, 'none', JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.location && portraitGeometry.transcript && portraitGeometry.composer && portraitGeometry.panel, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.location.bottom <= portraitGeometry.transcript.top + 1, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.transcript.bottom <= portraitGeometry.composer.top + 1, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.transcript.height >= 500, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.composer.height <= 240, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.firstMessage && portraitGeometry.firstMessage.bottom > portraitGeometry.transcript.top, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.firstMessageText?.length > 100, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.composer.bottom <= portraitGeometry.panel.bottom + 1, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.rightDrawer.width >= 460, JSON.stringify(portraitGeometry));
    assert.ok(portraitGeometry.rightContent.width >= 450, JSON.stringify(portraitGeometry));
    assert.ok(touchPortraitBeforeFixGeometry.composer.height >= portraitGeometry.composer.height + 20, JSON.stringify({ before: touchPortraitBeforeFixGeometry, after: portraitGeometry }));
    assert.ok(touchPortraitBeforeFixGeometry.rightDrawer.width < portraitGeometry.rightDrawer.width, JSON.stringify({ before: touchPortraitBeforeFixGeometry, after: portraitGeometry }));
    assert.ok(portraitGeometry.transcriptScroll.scrollHeight > portraitGeometry.transcriptScroll.clientHeight, JSON.stringify(portraitGeometry));
    const touchScroll = await touchPage.evaluate(() => {
      const main = document.querySelector('.main-panel');
      const list = document.querySelector('#story-message-list');
      const location = document.querySelector('#story-location-bar');
      const mainBefore = main.scrollTop;
      const mainRect = main.getBoundingClientRect();
      const locationRect = location.getBoundingClientRect();
      const start = { x: mainRect.left + 8, y: locationRect.top + locationRect.height * .55 };
      return { mainBefore, start, mainScrollHeight: main.scrollHeight, mainClientHeight: main.clientHeight,
        listScrollHeight: list.scrollHeight, listClientHeight: list.clientHeight };
    });
    const touchClient = await touchContext.newCDPSession(touchPage);
    const dispatchSwipe = async ({ x, y, distance = 260 }) => {
      await touchClient.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
      await touchPage.waitForTimeout(30);
      for (const fraction of [.1, .2, .35, .5, .65, .8, 1]) {
        await touchClient.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance * fraction, id: 1 }] });
        await touchPage.waitForTimeout(25);
      }
      await touchClient.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await touchPage.waitForTimeout(200);
    };
    const readTouchScrollState = () => touchPage.evaluate(() => {
      const main = document.querySelector('.main-panel');
      const controls = document.querySelector('#story-controls');
      const list = document.querySelector('#story-message-list');
      const selected = document.querySelector('#right-panel-content .roster-selected-scroll');
      const mainRect = main.getBoundingClientRect();
      const controlsRect = controls.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const lastMessageRect = list.lastElementChild?.getBoundingClientRect();
      const selectedRect = selected.getBoundingClientRect();
      const lastSelectedRect = selected.lastElementChild?.getBoundingClientRect();
      return {
        main: { scrollTop: main.scrollTop, maxScrollTop: main.scrollHeight - main.clientHeight, overflowY: getComputedStyle(main).overflowY },
        controls: { bottom: controlsRect.bottom, viewportBottom: innerHeight, visible: controlsRect.top >= mainRect.top - 1 && controlsRect.bottom <= mainRect.bottom + 1 },
        transcript: { scrollTop: list.scrollTop, maxScrollTop: list.scrollHeight - list.clientHeight, lastMessageVisible: Boolean(lastMessageRect && lastMessageRect.bottom <= listRect.bottom + 1) },
        roster: { scrollTop: selected.scrollTop, maxScrollTop: selected.scrollHeight - selected.clientHeight, lastFieldVisible: Boolean(lastSelectedRect && lastSelectedRect.bottom <= selectedRect.bottom + 1) },
      };
    });
    const swipeContainerToBottom = async (start, area, distance) => {
      let state = await readTouchScrollState();
      for (let attempt = 0; attempt < 8 && state[area].scrollTop < state[area].maxScrollTop - 2; attempt += 1) {
        await dispatchSwipe({ ...start, distance });
        state = await readTouchScrollState();
      }
      return state;
    };
    const gestureReads = {};

    await touchPage.evaluate(() => {
      document.querySelector('.main-panel').scrollTop = 0;
      document.querySelector('#story-message-list').scrollTop = 0;
      document.querySelector('#right-panel-content .roster-selected-scroll').scrollTop = 0;
    });
    const outerBefore = await readTouchScrollState();
    gestureReads.outerPage = await swipeContainerToBottom(touchScroll.start, 'main', 260);
    if (outerBefore.main.maxScrollTop > 2) {
      assert.ok(gestureReads.outerPage.main.scrollTop > outerBefore.main.scrollTop, JSON.stringify({ before: outerBefore, after: gestureReads.outerPage }));
    } else {
      assert.equal(gestureReads.outerPage.main.scrollTop, outerBefore.main.scrollTop, '无溢出外层不应滚动');
      assert.equal(gestureReads.outerPage.main.maxScrollTop, 0);
    }
    assert.ok(gestureReads.outerPage.main.scrollTop >= gestureReads.outerPage.main.maxScrollTop - 2, JSON.stringify(gestureReads.outerPage));
    assert.ok(gestureReads.outerPage.controls.visible && gestureReads.outerPage.controls.bottom <= gestureReads.outerPage.controls.viewportBottom, JSON.stringify(gestureReads.outerPage));

    await touchPage.evaluate(() => {
      document.querySelector('.main-panel').scrollTop = 0;
      document.querySelector('#story-message-list').scrollTop = 0;
    });
    const transcriptStart = await touchPage.locator('#story-message-list').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const x = rect.left + Math.min(80, rect.width * .2);
      const y = rect.top + Math.min(rect.height - 30, rect.height * .8);
      const el = document.elementFromPoint(x, y);
      console.log(`[touch-debug] transcriptStart at (${x}, ${y}): tag=${el?.tagName}, class=${el?.className}, id=${el?.id}`);
      return { x, y };
    });
    await touchPage.locator('#mobile-context-toggle').click();
    await touchPage.locator('#right-panel.is-open').waitFor({ state: 'hidden' });
    gestureReads.transcript = await swipeContainerToBottom(transcriptStart, 'transcript', 260);
    assert.ok(gestureReads.transcript.transcript.scrollTop >= gestureReads.transcript.transcript.maxScrollTop - 2, JSON.stringify(gestureReads.transcript));
    assert.ok(gestureReads.transcript.transcript.lastMessageVisible, JSON.stringify(gestureReads.transcript));

    await touchPage.locator('#mobile-context-toggle').click();
    await touchPage.locator('#right-panel.is-open').waitFor({ state: 'visible' });
    await touchPage.evaluate(()=>{const selected=document.querySelector("#right-panel-content .roster-selected-scroll");for(let index=0;index<30;index++){const row=document.createElement("p");row.textContent=`可滚动角色资料 ${index+1}。用于验证抽屉底部内容能够到达。`;selected.append(row);}selected.scrollTop=0;});
    // Visibility can change at the start of the drawer transition. Sample the gesture only after layout settles.
    await touchPage.locator('#right-panel').evaluate(panel=>Promise.all(panel.getAnimations().map(a=>a.finished)));
    const rosterStart = await touchPage.locator('#right-panel-content .roster-selected-scroll').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const x = rect.left + Math.min(80, rect.width * .2);
      const y = rect.top + rect.height * .8;
      const el = document.elementFromPoint(x, y);
      console.log(`[touch-debug] rosterStart at (${x}, ${y}): tag=${el?.tagName}, class=${el?.className}, id=${el?.id}`);
      return { x, y };
    });
    gestureReads.roster = await swipeContainerToBottom(rosterStart, 'roster', 260);
    assert.ok(gestureReads.roster.roster.scrollTop >= gestureReads.roster.roster.maxScrollTop - 2, JSON.stringify(gestureReads.roster));
    assert.ok(gestureReads.roster.roster.lastFieldVisible, JSON.stringify(gestureReads.roster));

    await touchPage.waitForTimeout(80);
    const touchScrollResult = await touchPage.evaluate(() => {
      const main = document.querySelector('.main-panel');
      const selected = document.querySelector('#right-panel-content .roster-selected-scroll');
      const list = document.querySelector('#story-message-list');
      const controls = document.querySelector('#story-controls');
      const mainRect = main.getBoundingClientRect();
      main.scrollTop = main.scrollHeight;
      selected.scrollTop = selected.scrollHeight;
      list.scrollTop = list.scrollHeight;
      const controlsRect = controls.getBoundingClientRect();
      const selectedRect = selected.getBoundingClientRect();
      const lastSelectedRect = selected.lastElementChild.getBoundingClientRect();
      return {
        mainScrollTop: main.scrollTop, mainMaxScrollTop: main.scrollHeight - main.clientHeight,
        mainOverflowY: getComputedStyle(main).overflowY,
        controlsVisible: controlsRect.top >= mainRect.top - 1 && controlsRect.bottom <= mainRect.bottom + 1,
        transcriptScrollTop: list.scrollTop, transcriptMaxScrollTop: list.scrollHeight - list.clientHeight,
        selectedScrollTop: selected.scrollTop, selectedMaxScrollTop: selected.scrollHeight - selected.clientHeight,
        selectedLastVisible: lastSelectedRect.top >= selectedRect.top - 1 && lastSelectedRect.bottom <= selectedRect.bottom + 1,
      };
    });
    touchScrollGestures = gestureReads;
    touchScrollBottomReadback = touchScrollResult;
    await touchClient.detach();
    if (touchScroll.mainScrollHeight > touchScroll.mainClientHeight) {
      assert.ok(touchScrollResult.mainScrollTop > 0, JSON.stringify({ touchScroll, touchScrollResult }));
    } else {
      assert.equal(touchScrollResult.mainScrollTop, 0, "固定外层不滚动，内部消息和角色列表独立滚动");
    }
    assert.equal(touchScrollResult.mainScrollTop, touchScrollResult.mainMaxScrollTop, JSON.stringify(touchScrollResult));
    assert.ok(touchScrollResult.controlsVisible, JSON.stringify(touchScrollResult));
    assert.ok(touchScrollResult.transcriptMaxScrollTop > 0, JSON.stringify(touchScrollResult));
    assert.equal(touchScrollResult.transcriptScrollTop, touchScrollResult.transcriptMaxScrollTop, JSON.stringify(touchScrollResult));
    assert.ok(touchScrollResult.selectedMaxScrollTop > 0, JSON.stringify(touchScrollResult));
    assert.equal(touchScrollResult.selectedScrollTop, touchScrollResult.selectedMaxScrollTop, JSON.stringify(touchScrollResult));
    assert.ok(touchScrollResult.selectedLastVisible, JSON.stringify(touchScrollResult));
    await touchPage.screenshot({ path: path.join(evidenceDir, 'ipad-portrait-889x1360-role-sidebar.png'), fullPage: false });
    await touchPage.locator('#mobile-context-toggle').click();
    await touchPage.locator('#right-panel.is-open').waitFor({ state: 'hidden' });
    await touchPage.screenshot({ path: path.join(evidenceDir, 'ipad-portrait-889x1360-roleplay.png'), fullPage: false });

    await touchPage.setViewportSize({ width: 1024, height: 768 });
    const landscapeGeometry = await touchPage.evaluate(() => {
      const rect = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const { top, right, bottom, left, height, width } = element.getBoundingClientRect();
        return { top, right, bottom, left, height, width };
      };
      return {
        touchLandscape: matchMedia('(any-pointer: coarse) and (orientation: landscape)').matches,
        location: rect('#story-location-bar > .story-location-bar'),
        transcript: rect('#story-message-list'),
        composer: rect('#story-controls'),
        panel: rect('#story-roleplay-panel'),
        rightPanel: rect('#right-panel'),
      };
    });
    touchLandscapeGeometry = landscapeGeometry;
    assert.equal(landscapeGeometry.touchLandscape, true, JSON.stringify(landscapeGeometry));
    assert.ok(landscapeGeometry.location && landscapeGeometry.transcript && landscapeGeometry.composer && landscapeGeometry.panel && landscapeGeometry.rightPanel, JSON.stringify(landscapeGeometry));
    assert.ok(landscapeGeometry.location.bottom <= landscapeGeometry.transcript.top + 1, JSON.stringify(landscapeGeometry));
    assert.ok(landscapeGeometry.transcript.bottom <= landscapeGeometry.composer.top + 1, JSON.stringify(landscapeGeometry));
    assert.ok(landscapeGeometry.transcript.height >= 120, JSON.stringify(landscapeGeometry));
    assert.ok(landscapeGeometry.composer.bottom <= landscapeGeometry.panel.bottom + 1, JSON.stringify(landscapeGeometry));
    assert.ok(landscapeGeometry.rightPanel.width >= 360, JSON.stringify(landscapeGeometry));
    assert.deepEqual(browserErrors, [], `browser errors or failed local requests: ${browserErrors.join('\n')}`);

    await touchPage.setViewportSize({ width: 834, height: 1112 });
    await touchPage.locator('#mobile-context-toggle').click();
    await touchPage.locator('#right-panel.is-open').waitFor({ state: 'visible' });
    mobileDrawerLayering = await touchPage.evaluate(() => {
      const panel = document.querySelector('#right-panel');
      const location = document.querySelector('#story-location-bar .story-location-bar');
      const composer = document.querySelector('#story-controls');
      const sampleOverlap = (element) => {
        const panelRect = panel.getBoundingClientRect();
        const elementRect = element.getBoundingClientRect();
        const left = Math.max(panelRect.left, elementRect.left);
        const top = Math.max(panelRect.top, elementRect.top);
        const right = Math.min(panelRect.right, elementRect.right);
        const bottom = Math.min(panelRect.bottom, elementRect.bottom);
        if (right <= left || bottom <= top) return null;
        const point = { x: (left + right) / 2, y: (top + bottom) / 2 };
        return { overlaps: true, drawerOwnsHit: panel.contains(document.elementFromPoint(point.x, point.y)) };
      };
      return {
        contextOpen: panel.classList.contains('is-open'),
        drawerZ: Number(getComputedStyle(panel).zIndex),
        locationZ: Number(getComputedStyle(location).zIndex) || 0,
        composerZ: Number(getComputedStyle(composer).zIndex),
        locationOverlap: sampleOverlap(location),
        composerOverlap: sampleOverlap(composer),
      };
    });
    assert.equal(mobileDrawerLayering.contextOpen, true);
    assert.ok(mobileDrawerLayering.locationOverlap?.overlaps, JSON.stringify(mobileDrawerLayering));
    assert.ok(mobileDrawerLayering.composerOverlap?.overlaps, JSON.stringify(mobileDrawerLayering));
    assert.ok(mobileDrawerLayering.drawerZ > mobileDrawerLayering.locationZ, JSON.stringify(mobileDrawerLayering));
    assert.ok(mobileDrawerLayering.drawerZ > mobileDrawerLayering.composerZ, JSON.stringify(mobileDrawerLayering));
    assert.equal(mobileDrawerLayering.locationOverlap.drawerOwnsHit, true, JSON.stringify(mobileDrawerLayering));
    assert.equal(mobileDrawerLayering.composerOverlap.drawerOwnsHit, true, JSON.stringify(mobileDrawerLayering));
    await touchPage.screenshot({ path: path.join(evidenceDir, 'mobile-character-drawer-layering.png'), fullPage: true });

    // Two distinct synthetic candidates share a frozen revision. Both clicks precede the first response.
    const beforeQueue=await jsonCall(baseUrl,'/api/v1/stories/'+storyId);
    const names=['连点甲','连点乙'];
    for(const name of names){
      const data=structuredClone(readyCandidate.data);
      data.character.id='roster-'+name;
      data.character.fixed.name=name;
      data.logical_key='character:'+name;
      await runtime.db.run("INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at) SELECT ?,owner_id,document_id,source_revision,request_hash,'ready',?,created_at FROM generation_candidates WHERE id=?",['qa-'+name,JSON.stringify(data),readyCandidateId]);
    }
    const questions=[];
    touchPage.on('dialog',async dialog=>{questions.push(dialog.message());await dialog.dismiss();});
    await touchPage.locator('#close-right-panel').click();
    await touchPage.locator('#open-story-candidate-depot').evaluate(el=>el.click());
    await touchPage.locator('#depot-search-input').fill('连点');
    const buttons=touchPage.locator('#depot-candidates-list').getByRole('button',{name:'加入当前故事',exact:true});
    await buttons.nth(1).waitFor({timeout:6000});
    const arrivals=[];
    touchPage.on('response',r=>{if(r.url().includes('/candidates/qa-')&&r.url().endsWith('/apply'))arrivals.push(r.status());});
    await buttons.evaluateAll(items=>items.forEach(button=>button.click()));
    await touchPage.waitForFunction(()=>document.querySelector('#depot-candidates-list').textContent.split('已在名册中').length===3,undefined,{timeout:8000})
      .catch(err=>{throw new Error('Rapid roster clicks: '+JSON.stringify({arrivals,questions})+' '+err.message);});
    assert.deepEqual(questions,[]);
    assert.deepEqual(arrivals,[200,200]);
    const afterQueue=await jsonCall(baseUrl,'/api/v1/stories/'+storyId);
    assert.equal(afterQueue.revision,beforeQueue.revision+2);
    for(const name of names)assert.equal(afterQueue.state.world.characters.find(c=>c.fixed.name===name)?.present,true);

    testPassed = true;
    console.log(JSON.stringify({
      case_id: 'B19.browser-assistant-character-generation',
      browser: browserName, browser_version: browserVersion,
      touch_portrait_before_fix_geometry: touchPortraitBeforeFixGeometry,
      touch_portrait_geometry: portraitGeometry,
      touch_landscape_geometry: landscapeGeometry,
      mobile_drawer_viewport: { width: 834, height: 1112 },
      mobile_drawer_layering: mobileDrawerLayering,
      touch_scroll_gestures: touchScrollGestures,
      touch_scroll_bottom_readback: touchScrollBottomReadback,
      story_revision: finalStory.revision, character_id: addedCharacter.id,
      assistant_provider_calls: providerCounts.assistant,
      assistant_record_query_tools: providerCounts.recordQueries,
      archive_crud_and_fixed_card_edit_verified: true,
      generation_provider_calls: providerCounts.generation,
      operation_status: operation.status, child_job_status: operation.job.status,
      evidence_dir: evidenceDir,
    }));
  } finally {
    let assistantOperationDebug = [];
    if (!testPassed && storyId) {
      assistantOperationDebug = await runtime.db.all('SELECT assistant_operations.assistant_turn_id,assistant_responses.round,assistant_operations.tool_name,assistant_operations.status,assistant_operations.args_json,assistant_operations.error_json,assistant_operations.receipt_json FROM assistant_operations LEFT JOIN assistant_responses USING(response_id) WHERE assistant_operations.owner_id=? AND assistant_operations.session_id=? ORDER BY assistant_operations.created_at,assistant_operations.action_ordinal', [runtime.ownerId, storyId]).catch(() => []);
    }
    if (coverageStarted && page) {
      rawCoverage = await page.coverage.stopJSCoverage().catch((error) => [{ error: error.message }]);
      await writeFile(path.join(evidenceDir, 'chromium-v8-coverage.json'), JSON.stringify(rawCoverage, null, 2));
    }
    if (page && !testPassed) await page.screenshot({ path: path.join(evidenceDir, 'assistant-character-generation-failure.png'), fullPage: true }).catch(() => {});
    if (context && traceStarted) await context.tracing.stop({ path: path.join(evidenceDir, 'playwright-trace.zip') }).catch(() => {});
    await browser?.close().catch(() => {});
    await runtimeContext.cleanup();
    await writeFile(path.join(evidenceDir, 'browser-result.json'), JSON.stringify({
      case_id: 'B19.browser-assistant-character-generation',
      passed: testPassed,
      browser_version: browserVersion,
      provider_counts: providerCounts,
      provider_trace: providerTrace,
      touch_portrait_before_fix_geometry: touchPortraitBeforeFixGeometry,
      touch_portrait_geometry: touchPortraitGeometry,
      touch_landscape_geometry: touchLandscapeGeometry,
      mobile_drawer_layering: mobileDrawerLayering,
      touch_scroll_gestures: touchScrollGestures,
      touch_scroll_bottom_readback: touchScrollBottomReadback,
      assistant_operations_on_failure: assistantOperationDebug,
      story_id: storyId,
      assistant_message_id: assistantMessageId,
      operation: operationResult?.operations?.find((item) => item.tool_name === 'generate_character_cards') || null,
      story_revision: finalStory?.revision || null,
      browser_errors: browserErrors,
    }, null, 2));
  }
});

test('browser tablet character editor fits portrait and landscape, cancels and persists edits', { timeout: 180_000 }, async () => {
  assert.equal(process.env.CHUANSHU_TEST_BROWSER, 'chromium', 'set CHUANSHU_TEST_BROWSER=chromium explicitly');
  const playwrightModulePath = process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE;
  assert.ok(playwrightModulePath && path.isAbsolute(playwrightModulePath), 'CHUANSHU_TEST_PLAYWRIGHT_MODULE must be an absolute module path');
  const evidenceDir = await createEvidenceDirectory();
  const runtimeContext = await startBrowserTestRuntime();
  const { runtime, baseUrl } = runtimeContext;
  const providerPurposes = [];
  const browserErrors = [];
  let browser;
  let context;
  let page;
  let traceStarted = false;
  let testPassed = false;
  let browserVersion = '';
  let storyId = '';
  let editorEvidence = null;

  try {
    const workspace = await jsonCall(baseUrl, '/api/v1/workspaces', { method: 'POST', body: { name: '平板角色资料编辑器回归' } });
    const imported = await jsonCall(baseUrl, '/api/v1/documents/imports', {
      method: 'POST',
      body: { workspace_id: workspace.id, title: '平板角色资料编辑器原文', source: 'browser-tablet-editor-fixture', text: '第一章\n阿青住在旧城，正在窗边整理线索。' },
    });
    const story = await jsonCall(baseUrl, '/api/v1/stories', {
      method: 'POST',
      body: {
        workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0,
        characters: [{
          id: 'tablet-editor-aqing',
          fixed: {
            name: '阿青', gender: '女', age: '24岁', role: '旅人', description: '细心观察线索。',
            background: '来自旧城的旅人。', firstMessage: '你好。', mbti: 'ISFJ',
            personalityKeywords: ['细心'], identityKeywords: ['旅人'], hairColor: '黑色',
            appearance: '眉眼清秀，神情专注。', body: '身形匀称，站姿端正。',
          },
          temporary: { location: { path: ['旧城', '窗边'] }, behavior: '整理线索', expression: '专注', psychology: '留意周围', pose: { upper: '整理纸页', lower: '站立' }, effects: [] },
          variable: { relationship: { affection: 0, trust: 0, familiarity: 0 }, clothing: {}, memories: [], intimacy: {} },
          extra: {},
        }],
      },
    });
    storyId = story.id;

    const connection = await runtime.connections.save(runtime.ownerId, {
      name: 'synthetic-tablet-editor-provider', provider: 'test',
      base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-tablet-editor', api_key: 'synthetic-tablet-editor-key',
    });
    await runtime.connections.setActive(runtime.ownerId, connection.id);
    runtime.provider.request = async ({ purpose }) => {
      providerPurposes.push(purpose);
      if (purpose !== 'chapter_preparation') throw new Error(`Unexpected provider purpose in tablet editor test: ${purpose}`);
      return {
        content: JSON.stringify({
          synopsis: { text: '阿青在旧城窗边整理线索。', citations: [{ source_id: 'S1', quote: '阿青住在旧城，正在窗边整理线索。' }] },
          route_beats: [{ phase: '推进', summary: '阿青整理线索', citations: [{ source_id: 'S1', quote: '整理线索' }] }],
          people: [], scenes: [], events: [], facts: [], sentence_cards: [],
        }),
        model: 'synthetic-tablet-preparation', finish_reason: 'stop',
        usage: { input_tokens: 8, output_tokens: 6, total_tokens: 14 }, attempt_id: 'synthetic-tablet-preparation',
      };
    };

    const { chromium } = await import(pathToFileURL(playwrightModulePath).href);
    browser = await chromium.launch({ headless: true, ...(process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE } : {}) });
    browserVersion = browser.version();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, hasTouch: true });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    traceStarted = true;
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
    page.on('requestfailed', (request) => browserErrors.push(`requestfailed: ${request.method()} ${request.url()} ${request.failure()?.errorText || ''}`));
    page.on('response', (response) => {
      if (response.url().startsWith(baseUrl) && response.status() >= 400) browserErrors.push(`local response ${response.status()}: ${response.url()}`);
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const storyView = page.locator('#story-view:not(.hidden)');
    await page.locator('#workspace-current-name').filter({hasText:workspace.name}).waitFor({state:'attached'});
    await storyView.waitFor({state:'visible'});
    assert.equal(await page.locator('#current-document-label').textContent(), imported.document.title, 'the isolated runtime already opened this test story');
    await page.locator('button[data-story-mode="roleplay"]').click();
    await page.locator('#story-roleplay-panel').waitFor({ state: 'visible' });
    await page.locator('.right-panel-tabs button[data-right-tab="characters"]').click();
    await page.locator('#right-panel-content .roster-selected-name').filter({ hasText: '阿青' }).waitFor({ state: 'visible' });

    const readCharacterEditorGeometry = () => page.evaluate(() => {
      const rect = (element) => {
        if (!element) return null;
        const { top, right, bottom, left, height, width } = element.getBoundingClientRect();
        return { top, right, bottom, left, height, width };
      };
      const describe = (element) => {
        if (!element) return null;
        const style = getComputedStyle(element);
        return {
          rect: rect(element),
          computed: {
            display: style.display, width: style.width, height: style.height,
            overflow: style.overflow, overflowX: style.overflowX, overflowY: style.overflowY,
            position: style.position, visibility: style.visibility,
          },
        };
      };
      const describeAncestors = (element) => {
        const ancestors = [];
        for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          ancestors.push({
            tag: parent.tagName.toLowerCase(), id: parent.id || null,
            classes: typeof parent.className === 'string' ? parent.className.trim().split(/\s+/).filter(Boolean) : [],
            display: style.display, visibility: style.visibility, hidden: parent.hidden,
          });
        }
        return ancestors;
      };
      const dialog = document.querySelector('#character-card-dialog');
      const form = dialog?.querySelector('#character-card-form');
      const scroll = dialog?.querySelector('.character-dialog-scroll');
      const dialogsContentBin = document.querySelector('.dialogs-content-bin');
      const controls = Array.from(dialog?.querySelectorAll('input:not([type="hidden"]), textarea, select') || [])
        .filter((element) => element.getClientRects().length > 0);
      return {
        viewport: { width: innerWidth, height: innerHeight, landscape: matchMedia('(orientation: landscape)').matches },
        open: Boolean(dialog?.open), dialog: describe(dialog),
        form: describe(form), scroll: describe(scroll),
        dom: {
          dialogParents: describeAncestors(dialog),
          formParents: describeAncestors(form),
          scrollParents: describeAncestors(scroll),
          dialogsContentBin: dialogsContentBin ? {
            present: true, containsDialog: dialogsContentBin.contains(dialog),
            ...describe(dialogsContentBin),
          } : { present: false, containsDialog: false },
        },
        header: rect(dialog?.querySelector('.character-dialog-header')),
        footer: rect(dialog?.querySelector('.character-dialog-footer')),
        scrollMetrics: { clientHeight: scroll?.clientHeight, scrollHeight: scroll?.scrollHeight, scrollTop: scroll?.scrollTop, overflowY: scroll ? getComputedStyle(scroll).overflowY : null },
        controls: {
          visibleCount: controls.length,
          zeroSizeIds: controls.filter((element) => {
            const bounds = element.getBoundingClientRect();
            return bounds.width <= 0 || bounds.height <= 0;
          }).map((element) => element.id || element.name || element.tagName.toLowerCase()),
        },
      };
    });
    const scrollCharacterEditorToBottom = () => page.locator('#character-card-dialog .character-dialog-scroll').evaluate(async (element) => {
      element.scrollTop = element.scrollHeight;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const controls = Array.from(element.querySelectorAll('input:not([type="hidden"]), textarea, select'))
        .filter((control) => control.getClientRects().length > 0);
      const lastControl = controls.at(-1);
      const scrollRect = element.getBoundingClientRect();
      const lastControlRect = lastControl?.getBoundingClientRect();
      return {
        scrollTop: element.scrollTop, maxScrollTop: element.scrollHeight - element.clientHeight,
        lastControl: lastControl?.id || lastControl?.name || lastControl?.tagName.toLowerCase() || null,
        lastControlVisible: Boolean(lastControlRect && lastControlRect.top >= scrollRect.top - 1 && lastControlRect.bottom <= scrollRect.bottom + 1),
      };
    });
    const assertCharacterEditorGeometry = (geometry, viewport) => {
      assert.deepEqual(geometry.viewport, viewport, JSON.stringify(geometry));
      assert.equal(geometry.open, true, JSON.stringify(geometry));
      const minExpectedHeight = viewport.width <= 560 ? 500 : 600;
      assert.ok(geometry.dialog?.rect?.height >= minExpectedHeight, JSON.stringify(geometry));
      assert.ok(geometry.dialog.rect.left >= 0 && geometry.dialog.rect.right <= viewport.width + 1, JSON.stringify(geometry));
      assert.ok(geometry.dialog.rect.top >= 0 && geometry.dialog.rect.bottom <= viewport.height + 1, JSON.stringify(geometry));
      assert.ok(geometry.form?.rect?.width > 0 && geometry.form.rect.height > 0, JSON.stringify(geometry));
      assert.ok(geometry.scroll?.rect?.width > 0 && geometry.scroll.rect.height >= 260, JSON.stringify(geometry));
      assert.ok(geometry.header?.height > 0 && geometry.footer?.height > 0, JSON.stringify(geometry));
      assert.ok(geometry.scrollMetrics.clientHeight > 0 && geometry.scrollMetrics.scrollHeight > geometry.scrollMetrics.clientHeight, JSON.stringify(geometry));
      assert.equal(geometry.scroll.computed.overflowY, 'auto', JSON.stringify(geometry));
      assert.equal(geometry.dom.dialogParents[0]?.tag, 'body', JSON.stringify(geometry.dom));
      assert.equal(geometry.dom.dialogsContentBin.containsDialog, false, JSON.stringify(geometry.dom));
      assert.equal(geometry.dom.dialogsContentBin.computed.display, 'none', JSON.stringify(geometry.dom));
      assert.ok(geometry.controls.visibleCount >= 20, JSON.stringify(geometry));
      assert.deepEqual(geometry.controls.zeroSizeIds, [], JSON.stringify(geometry));
    };
    const assertEditableField = async (selector) => {
      const field = page.locator(selector);
      const bounds = await field.boundingBox();
      assert.ok(bounds && bounds.width > 0 && bounds.height > 0, `${selector} should have a visible non-zero box: ${JSON.stringify(bounds)}`);
      assert.equal(await field.isEditable(), true, `${selector} should be editable`);
      return field;
    };
    const openCharacterEditor = async () => {
      const contextToggle = page.locator('#mobile-context-toggle');
      const rightPanel = page.locator('#right-panel');
      if (await contextToggle.isVisible() && !(await rightPanel.evaluate((element) => element.classList.contains('is-open')))) {
        await contextToggle.click();
        await page.locator('#right-panel.is-open').waitFor({ state: 'visible' });
      }
      await page.locator('#right-panel-content').getByRole('button', { name: '完整角色资料', exact: true }).click();
      await page.locator('#character-card-dialog[open]').waitFor({ state: 'visible' });
    };

    await page.setViewportSize({ width: 834, height: 1112 });
    await openCharacterEditor();
    const portraitGeometry = await readCharacterEditorGeometry();
    assertCharacterEditorGeometry(portraitGeometry, { width: 834, height: 1112, landscape: false });
    await page.screenshot({ path: path.join(evidenceDir, 'character-editor-834x1112.png'), fullPage: false });
    await assertEditableField('#character-card-name');
    const portraitBackground = await assertEditableField('#character-card-background');
    const portraitScroll = await scrollCharacterEditorToBottom();
    assert.ok(portraitScroll.maxScrollTop > 0 && portraitScroll.scrollTop === portraitScroll.maxScrollTop, JSON.stringify(portraitScroll));
    assert.equal(portraitScroll.lastControlVisible, true, JSON.stringify(portraitScroll));
    await page.screenshot({ path: path.join(evidenceDir, 'character-editor-834x1112-bottom.png'), fullPage: false });
    const originalStory = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    const originalBackground = originalStory.state.world.characters.find((character) => character.id === 'tablet-editor-aqing')?.fixed?.background;
    await portraitBackground.fill('平板竖屏取消草稿。');
    await page.locator('#character-card-cancel').click();
    await page.locator('#character-card-dialog').waitFor({ state: 'hidden' });
    const afterCancel = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(afterCancel.revision, originalStory.revision, 'cancel does not create a story revision');
    assert.equal(afterCancel.state.world.characters.find((character) => character.id === 'tablet-editor-aqing')?.fixed?.background, originalBackground);

    await page.setViewportSize({ width: 1180, height: 834 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await openCharacterEditor();
    const landscapeGeometry = await readCharacterEditorGeometry();
    assertCharacterEditorGeometry(landscapeGeometry, { width: 1180, height: 834, landscape: true });
    await page.screenshot({ path: path.join(evidenceDir, 'character-editor-1180x834.png'), fullPage: false });
    const landscapeBackground = await assertEditableField('#character-card-background');
    const landscapeScroll = await scrollCharacterEditorToBottom();
    assert.ok(landscapeScroll.maxScrollTop > 0 && landscapeScroll.scrollTop === landscapeScroll.maxScrollTop, JSON.stringify(landscapeScroll));
    assert.equal(landscapeScroll.lastControlVisible, true, JSON.stringify(landscapeScroll));
    await page.screenshot({ path: path.join(evidenceDir, 'character-editor-1180x834-bottom.png'), fullPage: false });
    const beforeSave = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    await landscapeBackground.fill('平板横屏保存回归。');
    await page.locator('#character-card-form').getByRole('button', { name: '保存到当前故事', exact: true }).click();
    await page.locator('#character-card-dialog').waitFor({ state: 'hidden' });
    const afterSave = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.ok(afterSave.revision > beforeSave.revision, 'saving the tablet edit creates a story revision');
    assert.equal(afterSave.state.world.characters.find((character) => character.id === 'tablet-editor-aqing')?.fixed?.background, '平板横屏保存回归。');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#story-view:not(.hidden)').waitFor({ state: 'visible', timeout: 20_000 });
    await page.locator('button[data-story-mode="roleplay"]').click();
    await page.locator('#story-roleplay-panel').waitFor({ state: 'visible' });
    await page.locator('.right-panel-tabs button[data-right-tab="characters"]').click();
    await page.locator('#right-panel-content .roster-selected-name').filter({ hasText: '阿青' }).waitFor({ state: 'visible' });
    await openCharacterEditor();
    assert.equal(await page.locator('#character-card-background').inputValue(), '平板横屏保存回归。', 'the saved value is visible after reopening the story after reload');
    await page.screenshot({ path: path.join(evidenceDir, 'character-editor-1180x834-readback.png'), fullPage: false });
    await page.locator('#character-card-cancel').click();
    await page.locator('#character-card-dialog').waitFor({ state: 'hidden' });

    // Narrow phone (390x844) viewport test
    // Note: this test runs in Chromium and verifies CSS/layout logic; it does not verify physical iPad Safari.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await openCharacterEditor();
    const phoneGeometry = await readCharacterEditorGeometry();
    assertCharacterEditorGeometry(phoneGeometry, { width: 390, height: 844, landscape: false });
    await page.screenshot({ path: path.join(evidenceDir, 'character-editor-390x844.png'), fullPage: false });
    await assertEditableField('#character-card-name');
    await assertEditableField('#character-card-background');
    const phoneScroll = await scrollCharacterEditorToBottom();
    assert.ok(phoneScroll.maxScrollTop > 0 && phoneScroll.scrollTop === phoneScroll.maxScrollTop, JSON.stringify(phoneScroll));
    assert.equal(phoneScroll.lastControlVisible, true, JSON.stringify(phoneScroll));
    await page.screenshot({ path: path.join(evidenceDir, 'character-editor-390x844-bottom.png'), fullPage: false });
    await page.locator('#character-card-cancel').click();
    await page.locator('#character-card-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(browserErrors, [], `browser errors or failed local requests: ${browserErrors.join('\n')}`);
    assert.deepEqual(providerPurposes, [], 'editing the story must not invoke any provider');
    const reloadedStory = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(reloadedStory.state.world.characters.find((character) => character.id === 'tablet-editor-aqing')?.fixed?.background, '平板横屏保存回归。');
    editorEvidence = {
      portrait: { geometry: portraitGeometry, scroll: portraitScroll },
      cancel: { before_revision: originalStory.revision, after_revision: afterCancel.revision, background: originalBackground },
      landscape: { geometry: landscapeGeometry, scroll: landscapeScroll },
      save: { before_revision: beforeSave.revision, after_revision: afterSave.revision, background: '平板横屏保存回归。' },
      reload_readback: { revision: reloadedStory.revision, background: reloadedStory.state.world.characters.find((character) => character.id === 'tablet-editor-aqing')?.fixed?.background },
      phone_narrow: { geometry: phoneGeometry, scroll: phoneScroll },
      synthetic_provider_purposes: providerPurposes,
    };
    testPassed = true;
    console.log(JSON.stringify({ case_id: 'B19.browser-tablet-character-editor', browser_version: browserVersion, ...editorEvidence, evidence_dir: evidenceDir }));
  } finally {
    if (page && !testPassed) await page.screenshot({ path: path.join(evidenceDir, 'tablet-character-editor-failure.png'), fullPage: false }).catch(() => {});
    if (context && traceStarted) await context.tracing.stop({ path: path.join(evidenceDir, 'playwright-trace.zip') }).catch(() => {});
    await browser?.close().catch(() => {});
    await runtimeContext.cleanup();
    await writeFile(path.join(evidenceDir, 'tablet-character-editor-result.json'), JSON.stringify({
      case_id: 'B19.browser-tablet-character-editor', passed: testPassed, browser_version: browserVersion,
      story_id: storyId, editor: editorEvidence, synthetic_provider_purposes: providerPurposes, browser_errors: browserErrors,
    }, null, 2));
  }
});

test('browser assistant character JSON preview and download payload keep exact age and omit metadata', { timeout: 180_000 }, async () => {
  assert.equal(process.env.CHUANSHU_TEST_BROWSER, 'chromium', 'set CHUANSHU_TEST_BROWSER=chromium explicitly');
  const playwrightModulePath = process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE;
  assert.ok(playwrightModulePath && path.isAbsolute(playwrightModulePath), 'CHUANSHU_TEST_PLAYWRIGHT_MODULE must be an absolute module path');
  const evidenceDir = await createEvidenceDirectory();
  const runtimeContext = await startBrowserTestRuntime();
  const { runtime, baseUrl } = runtimeContext;
  const providerPurposes = [];
  const providerTrace = [];
  const browserErrors = [];
  let browser;
  let context;
  let page;
  let traceStarted = false;
  let testPassed = false;
  let browserVersion = '';
  let storyId = '';
  let assistantActionEvidence = null;
  let downloadEventObserved = false;

  try {
    const workspace = await jsonCall(baseUrl, '/api/v1/workspaces', { method: 'POST', body: { name: '助手角色 JSON 预览回归' } });
    const imported = await jsonCall(baseUrl, '/api/v1/documents/imports', {
      method: 'POST',
      body: {
        workspace_id: workspace.id, title: '助手 JSON 预览原文', source: 'browser-assistant-character-json-fixture',
        text: '第一章\n阿青站在窗边，手里握着一张旧车票。',
      },
    });
    const story = await jsonCall(baseUrl, '/api/v1/stories', {
      method: 'POST',
      body: { workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0, characters: [], world: { title: '助手角色 JSON 预览回归' } },
    });
    storyId = story.id;

    const connection = await runtime.connections.save(runtime.ownerId, {
      name: 'synthetic-assistant-character-json-provider', provider: 'test',
      base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-assistant-character-json', api_key: 'synthetic-assistant-character-json-key',
    });
    await runtime.connections.setActive(runtime.ownerId, connection.id);
    runtime.provider.request = async ({ purpose, messages = [] }) => {
      providerPurposes.push(purpose);
      if (purpose !== 'chat') throw new Error(`Unexpected provider purpose in assistant JSON test: ${purpose}`);
      const latestUser = messages.filter((message) => message.role === 'user').at(-1)?.content || '';
      if (!latestUser.includes('浏览器验收 JSON 预览与下载')) throw new Error(`Unexpected synthetic assistant prompt: ${latestUser}`);
      const toolResult = messages.filter((message) => message.role === 'tool').at(-1);
      providerTrace.push({ latestUser, hasToolResult: Boolean(toolResult), roles: messages.map((message) => message.role) });
      if (!toolResult) return {
        content: '', tool_calls: [{
          id: `assistant-json-source-${providerTrace.length}`, type: 'function',
          function: { name: 'read_source_chapter', arguments: JSON.stringify({ chapter_index: 0, start: 0, length: 200 }) },
        }],
        model: 'synthetic-assistant-character-json', finish_reason: 'tool_calls',
        usage: { input_tokens: 9, output_tokens: 6, total_tokens: 15 }, attempt_id: `assistant-json-source-${providerTrace.length}`,
      };

      const toolPayload = JSON.parse(toolResult.content || '{}');
      const citationId = toolPayload.citation_id;
      if (!/^T\d+$/u.test(citationId || '')) throw new Error(`Synthetic source tool returned no citation id: ${toolResult.content}`);
      const candidate = completeSyntheticCharacterCandidate().candidates[0].character;
      candidate.fixed.age = 24;
      const claimFields = [
        'fixed.gender', 'fixed.role', 'fixed.description', 'fixed.background', 'fixed.mbti',
        'fixed.personalityKeywords', 'fixed.identityKeywords', 'fixed.hairColor', 'fixed.appearance', 'fixed.body',
        'temporary.holdingItem', 'temporary.location',
        'variable.hairStyle', 'variable.clothing', 'variable.socialIdentity', 'variable.residentLocation',
      ];
      return {
        content: JSON.stringify({
          reply: '我已核对原文，并整理出完整角色卡 JSON 预览。',
          actions: [{
            type: 'draft_character_card', summary: '预览阿青角色 JSON 下载', character: candidate,
            citations: [{ id: citationId }],
            field_evidence: [{ field: 'fixed.name', citation_ids: [citationId] }],
            inferred_fields: claimFields.map((field) => ({
              field, rationale: '合成浏览器用例的完整字段补充，用于验证预览与导出时来源元数据的隔离。', citation_ids: [citationId],
            })),
          }],
        }),
        model: 'synthetic-assistant-character-json', finish_reason: 'stop',
        usage: { input_tokens: 14, output_tokens: 18, total_tokens: 32 }, attempt_id: 'assistant-json-draft-card',
      };
    };

    const { chromium } = await import(pathToFileURL(playwrightModulePath).href);
    browser = await chromium.launch({ headless: true, ...(process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE } : {}) });
    browserVersion = browser.version();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    traceStarted = true;
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
    page.on('requestfailed', (request) => browserErrors.push(`requestfailed: ${request.method()} ${request.url()} ${request.failure()?.errorText || ''}`));
    page.on('download', () => { downloadEventObserved = true; });
    page.on('response', (response) => {
      if (response.url().startsWith(baseUrl) && response.status() >= 400) browserErrors.push(`local response ${response.status()}: ${response.url()}`);
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#open-workspace-picker').click();
    await page.locator(`#workspace-picker-grid button[data-workspace-id="${workspace.id}"]`).click();
    await page.locator('#story-view:not(.hidden)').waitFor({ state: 'visible' });
    await page.locator('button[data-story-mode="assistant"]').click();
    await page.locator('#story-assistant-input').fill('浏览器验收 JSON 预览与下载：请根据本章原文给阿青制作完整角色卡。');
    await page.locator('#send-assistant-message').click();

    const actionCard = page.locator('#assistant-message-list .archive-action-card').filter({ hasText: '预览阿青角色 JSON 下载' }).last();
    await actionCard.waitFor({ state: 'visible', timeout: 30_000 });
    await page.waitForFunction(() => {
      const pre = document.querySelector('#assistant-message-list .archive-action-card .archive-action-preview pre');
      try {
        const value = JSON.parse(pre?.textContent || 'null');
        return value?.cardVersion === 2 && value?.fixed?.age != null && value?.temporary && value?.variable;
      } catch { return false; }
    }, null, { timeout: 30_000 });
    await actionCard.locator('.archive-action-preview summary').click();
    await actionCard.locator('.archive-action-preview pre').waitFor({ state: 'visible' });
    const previewText = await actionCard.locator('.archive-action-preview pre').textContent();
    const previewCard = JSON.parse(previewText || 'null');
    assert.equal(previewCard.cardVersion, 2);
    assert.equal(previewCard.schemaVersion, 'rumu-parity-v1');
    assert.equal(typeof previewCard.id, 'string');
    assert.ok(previewCard.id.length > 0);
    for (const group of ['fixed', 'temporary', 'variable']) assert.ok(previewCard[group] && typeof previewCard[group] === 'object' && !Array.isArray(previewCard[group]), `${group} must be present in the JSON export`);
    const ageMatch = String(previewCard.fixed.age).match(/^\s*(\d{1,3})\s*(?:周岁|岁)?\s*$/u);
    assert.ok(ageMatch && Number(ageMatch[1]) === 24, `fixed.age should preserve the exact integer age 24, got ${JSON.stringify(previewCard.fixed.age)}`);
    assert.equal(Object.hasOwn(previewCard, 'extra'), false, 'the exported preview omits the extra object');
    assert.doesNotMatch(previewText || '', /field_evidence|inferred_fields|provenance|推断|推测|推定/u, 'the exported preview omits source and inference metadata');
    const storyBeforeDownload = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.deepEqual(storyBeforeDownload.state.world.characters, [], 'previewing the candidate does not add it to the story roster');
    await page.screenshot({ path: path.join(evidenceDir, 'assistant-character-json-preview.png'), fullPage: false });

    const downloadButton = actionCard.getByRole('button', { name: '下载 JSON', exact: true });
    await downloadButton.waitFor({ state: 'visible' });
    assert.equal(await downloadButton.isEnabled(), true);
    await downloadButton.scrollIntoViewIfNeeded();
    const downloadButtonGeometry = await downloadButton.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        rect: { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height },
        disabled: element.disabled, hasClickHandler: typeof element.onclick === 'function',
        hitTag: hit?.tagName.toLowerCase() || null, hitText: hit?.textContent?.trim().slice(0, 80) || '',
        visibleViewport: rect.top >= 0 && rect.bottom <= innerHeight,
      };
    });
    assistantActionEvidence = { preview_card: previewCard, download_button: downloadButtonGeometry };
    await page.screenshot({ path: path.join(evidenceDir, 'assistant-character-json-download-button.png'), fullPage: false });
    await page.evaluate(() => {
      window.__assistantJsonDownloadCapture = { filename: '', blobText: Promise.resolve('') };
      const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        if (blob instanceof Blob && blob.type.includes('application/json')) {
          window.__assistantJsonDownloadCapture.blobText = blob.text();
        }
        return nativeCreateObjectURL(blob);
      };
      const nativeClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function captureAssistantJsonDownload() {
        if (this.download && this.href.startsWith('blob:')) window.__assistantJsonDownloadCapture.filename = this.download;
        return nativeClick.call(this);
      };
    });
    const downloadEvent = page.waitForEvent('download', { timeout: 10_000 });
    await downloadButton.click();
    const download = await downloadEvent;
    const capturedDownload = await page.evaluate(async () => ({
      filename: window.__assistantJsonDownloadCapture.filename,
      blobText: await window.__assistantJsonDownloadCapture.blobText,
    }));
    assert.equal(download.suggestedFilename(), capturedDownload.filename);
    assert.match(capturedDownload.filename, /角色卡\.json$/u);
    const downloadedPath = path.join(evidenceDir, 'assistant-character-json-download.json');
    await download.saveAs(downloadedPath);
    const downloadedText = await readFile(downloadedPath, 'utf8');
    const downloadedCard = JSON.parse(downloadedText);
    assert.equal(capturedDownload.blobText, previewText, 'the Blob text must match the visible preview byte for byte');
    assert.equal(downloadedText, previewText, 'the browser-downloaded file must match the visible preview byte for byte');
    assert.deepEqual(downloadedCard, previewCard, 'the JSON Blob created by the download button must match the visible preview exactly');
    assert.doesNotMatch(downloadedText, /field_evidence|inferred_fields|provenance|推断|推测|推定/u);

    const finalStory = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(finalStory.revision, storyBeforeDownload.revision, 'downloading the preview does not add a story revision');
    assert.deepEqual(finalStory.state.world.characters, [], 'preview and download do not add a role to the story roster');
    assert.deepEqual(providerPurposes, ['chat', 'chat'], 'only the local synthetic assistant provider handled the two tool rounds');
    assert.deepEqual(browserErrors, [], `browser errors or failed local requests: ${browserErrors.join('\n')}`);
    assistantActionEvidence = {
      preview_card: previewCard, downloaded_payload_path: downloadedPath,
      suggested_filename: capturedDownload.filename, download_event_observed: downloadEventObserved,
      story_revision_before_download: storyBeforeDownload.revision,
      story_revision_after: finalStory.revision, story_character_count: finalStory.state.world.characters.length,
      provider_purposes: providerPurposes, provider_trace: providerTrace,
    };
    testPassed = true;
    console.log(JSON.stringify({ case_id: 'B19.browser-assistant-character-json', browser_version: browserVersion, ...assistantActionEvidence, evidence_dir: evidenceDir }));
  } finally {
    if (page && !testPassed) await page.screenshot({ path: path.join(evidenceDir, 'assistant-character-json-failure.png'), fullPage: false }).catch(() => {});
    if (context && traceStarted) await context.tracing.stop({ path: path.join(evidenceDir, 'playwright-trace.zip') }).catch(() => {});
    await browser?.close().catch(() => {});
    await runtimeContext.cleanup();
    await writeFile(path.join(evidenceDir, 'assistant-character-json-result.json'), JSON.stringify({
      case_id: 'B19.browser-assistant-character-json', passed: testPassed, browser_version: browserVersion,
      story_id: storyId, assistant_action: assistantActionEvidence, provider_purposes: providerPurposes,
      provider_trace: providerTrace, browser_errors: browserErrors,
    }, null, 2));
  }
});

test('browser character generation sends one-run supplemental age instructions without persisting them to the card', { timeout: 180_000 }, async () => {
  assert.equal(process.env.CHUANSHU_TEST_BROWSER, 'chromium', 'set CHUANSHU_TEST_BROWSER=chromium explicitly');
  const playwrightModulePath = process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE;
  assert.ok(playwrightModulePath && path.isAbsolute(playwrightModulePath), 'CHUANSHU_TEST_PLAYWRIGHT_MODULE must be an absolute module path');
  const evidenceDir = await createEvidenceDirectory();
  const runtimeContext = await startBrowserTestRuntime();
  const { runtime, baseUrl } = runtimeContext;
  const promptPurposes = [];
  const generationMessages = [];
  const browserErrors = [];
  const supplementalPrompt = '阿青年龄设为24岁；角色资料字段只写明确内容，不写推测或来源说明。';
  let browser;
  let context;
  let page;
  let traceStarted = false;
  let testPassed = false;
  let browserVersion = '';
  let documentId = '';
  let storyId = '';
  let resultEvidence = null;

  try {
    const workspace = await jsonCall(baseUrl, '/api/v1/workspaces', { method: 'POST', body: { name: '本次生成补充要求验收' } });
    const imported = await jsonCall(baseUrl, '/api/v1/documents/imports', {
      method: 'POST',
      body: { workspace_id: workspace.id, title: '补充要求年龄来源原文', source: 'browser-generation-supplement-fixture', text: '第一章\n阿青站在窗边，手里握着一张旧车票。' },
    });
    documentId = imported.document.id;
    const story = await jsonCall(baseUrl, '/api/v1/stories', {
      method: 'POST',
      body: { workspace_id: workspace.id, document_id: documentId, start_chapter_index: 0, characters: [], world: { title: '本次生成补充要求验收' } },
    });
    storyId = story.id;

    const connection = await runtime.connections.save(runtime.ownerId, {
      name: 'synthetic-generation-supplement-provider', provider: 'test',
      base_url: 'http://127.0.0.1:9/v1', chat_model: 'synthetic-generation-supplement', api_key: 'synthetic-generation-supplement-key',
    });
    await runtime.connections.setActive(runtime.ownerId, connection.id);
    runtime.provider.request = async ({ purpose, messages = [] }) => {
      promptPurposes.push(purpose);
      if (purpose !== 'character_generation') throw new Error(`Unexpected provider purpose in supplemental-age browser test: ${purpose}`);
      generationMessages.push(messages.map((message) => `${message.role}: ${message.content || ''}`).join('\n'));
      const candidate = completeSyntheticCharacterCandidate();
      candidate.candidates[0].character.fixed.age = 37;
      return {
        content: JSON.stringify(candidate), model: 'synthetic-generation-supplement', finish_reason: 'stop',
        usage: { input_tokens: 18, output_tokens: 32, total_tokens: 50 }, attempt_id: `generation-supplement-${generationMessages.length}`,
      };
    };

    const { chromium } = await import(pathToFileURL(playwrightModulePath).href);
    browser = await chromium.launch({ headless: true, ...(process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE } : {}) });
    browserVersion = browser.version();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    traceStarted = true;
    page = await context.newPage();
    page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
    page.on('requestfailed', (request) => browserErrors.push(`requestfailed: ${request.method()} ${request.url()} ${request.failure()?.errorText || ''}`));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#open-workspace-picker').click();
    await page.locator(`#workspace-picker-grid button[data-workspace-id="${workspace.id}"]`).click();
    await page.locator('#story-view:not(.hidden)').waitFor({ state: 'visible' });
    await page.locator('#open-character-generation').click();
    await page.locator('#character-generation-dialog[open]').waitFor({ state: 'visible' });
    const supplementalInput = page.locator('#generation-extra-prompt');
    assert.equal(await supplementalInput.evaluate((element) => element.maxLength), 4000);
    await page.locator('#generation-target-names').fill('阿青');
    await page.locator('#generation-terms').fill('阿青');
    await supplementalInput.fill(supplementalPrompt);
    const storyBeforeGeneration = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    await page.locator('#start-character-generation').click();
    await page.locator('#generation-status').filter({ hasText: /完整候选可以审核并应用/u }).waitFor({ state: 'visible', timeout: 45_000 });
    assert.equal(generationMessages.length, 1, 'a successful first response needs one synthetic provider request');
    assert.ok(generationMessages[0].includes(supplementalPrompt), 'the user supplemental text is sent to the generation provider');
    assert.deepEqual(promptPurposes, ['character_generation']);
    const candidatePanel = page.locator('#generation-candidates');
    await candidatePanel.getByRole('button', { name: /展开候选/u }).click();
    const candidateCard = candidatePanel.locator('.generation-candidate').filter({ hasText: '阿青' }).last();
    await candidateCard.waitFor({ state: 'visible' });
    const candidateId = await candidateCard.getAttribute('data-generation-candidate-id');
    assert.ok(candidateId);
    const candidate = await jsonCall(baseUrl, `/api/v1/candidates/${encodeURIComponent(candidateId)}`);
    assert.equal(candidate.status, 'ready', 'the generated card remains a reviewable candidate until explicit application');
    assert.equal(candidate.data.character.fixed.age, '24岁', 'the named user age overrides the model value 37');
    assert.equal(candidate.data.inferred_fields.some((item) => item.field === 'fixed.age'), false, 'the age has no inference rationale metadata');
    assert.equal(candidate.data.field_evidence.some((item) => item.field === 'fixed.age'), false, 'an author age does not carry a fabricated source citation');
    assert.doesNotMatch(JSON.stringify(candidate.data.character), /推断|推测|推定/u);
    const storyAfterGeneration = await jsonCall(baseUrl, `/api/v1/stories/${encodeURIComponent(storyId)}`);
    assert.equal(storyAfterGeneration.revision, storyBeforeGeneration.revision, 'generation preview does not write to the story');
    assert.deepEqual(storyAfterGeneration.state.world.characters, []);
    await page.screenshot({ path: path.join(evidenceDir, 'generation-supplement-candidate.png'), fullPage: false });
    resultEvidence = {
      document_id: documentId, story_id: storyId, candidate_id: candidateId,
      provider_purposes: promptPurposes, supplemental_prompt_seen: generationMessages[0].includes(supplementalPrompt),
      candidate_age: candidate.data.character.fixed.age, age_has_rationale: false,
      story_revision_before: storyBeforeGeneration.revision, story_revision_after: storyAfterGeneration.revision,
    };
    assert.deepEqual(browserErrors, [], `browser errors or failed local requests: ${browserErrors.join('\n')}`);
    testPassed = true;
    console.log(JSON.stringify({ case_id: 'B19.browser-generation-supplement-age', browser_version: browserVersion, ...resultEvidence, evidence_dir: evidenceDir }));
  } finally {
    if (page && !testPassed) await page.screenshot({ path: path.join(evidenceDir, 'generation-supplement-failure.png'), fullPage: false }).catch(() => {});
    if (context && traceStarted) await context.tracing.stop({ path: path.join(evidenceDir, 'playwright-trace.zip') }).catch(() => {});
    await browser?.close().catch(() => {});
    await runtimeContext.cleanup();
    await writeFile(path.join(evidenceDir, 'generation-supplement-result.json'), JSON.stringify({
      case_id: 'B19.browser-generation-supplement-age', passed: testPassed, browser_version: browserVersion,
      result: resultEvidence, provider_purposes: promptPurposes, generation_messages: generationMessages,
      browser_errors: browserErrors,
    }, null, 2));
  }
});
