import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { INLINE_CHARACTER_SOURCE_TEXT, makeInlineCharacterCardAction } from '../fixtures/assistant-inline-character-card.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function draftCharacterCardAction() {
  const action = { ...makeInlineCharacterCardAction('阿青'), type: 'draft_character_card' };
  action.citations = [{ id: 'T1' }];
  action.field_evidence = action.field_evidence.map((item) => ({ ...item, citation_ids: ['T1'] }));
  return action;
}

test('explicit full-card requests get at most one source-tool round and a tool-free final JSON round', { timeout: 30_000 }, async (t) => {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const runtime = ctx.runtime;
  const ownerId = runtime.ownerId;
  const workspace = await runtime.library.createWorkspace(ownerId, { name: '角色卡最终 JSON 隔离验收' });
  const imported = await runtime.documents.importText(ownerId, workspace.id, {
    title: '角色卡最终 JSON 原文', source: 'synthetic-fixture', text: INLINE_CHARACTER_SOURCE_TEXT,
  });
  const story = await runtime.stories.create(ownerId, {
    workspace_id: workspace.id, document_id: imported.document.id, start_chapter_index: 0, characters: [],
  });
  const source = await runtime.library.previewSourceScope(ownerId, {
    document_id: imported.document.id,
    document_revision: imported.document.source_revision,
    mode: 'chapter',
    selected_chapter_indices: [0],
    input_budget: 1_000_000,
  });
  const sourceText = source.ranges[0].text;
  const connection = await runtime.connections.save(ownerId, {
    name: 'synthetic-card-final-json', provider: 'test', base_url: 'http://127.0.0.1:9/v1',
    chat_model: 'synthetic-card-final-json', api_key: 'local-only-test-key',
  });
  await runtime.connections.setActive(ownerId, connection.id);

  const providerCalls = [];
  runtime.provider.request = async (request) => {
    providerCalls.push(request);
    if (providerCalls.length === 1) {
      assert.ok(request.tools?.some((item) => item.function?.name === 'read_source_chapter'));
      return {
        content: '',
        tool_calls: [{
          id: 'read-card-source', type: 'function',
          function: { name: 'read_source_chapter', arguments: JSON.stringify({ chapter_index: 0, start: 0, length: 6000 }) },
        }],
        model: 'synthetic-card-final-json', finish_reason: 'tool_calls',
        usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 }, attempt_id: 'card-source-read',
      };
    }
    if (providerCalls.length === 2) {
      assert.equal(request.tools, null, 'the final JSON round does not send function schemas');
      assert.equal(request.toolChoice, null, 'the final JSON round has no tool choice');
      const toolMessage = request.messages.find((message) => message.role === 'tool' && message.name === 'read_source_chapter');
      assert.ok(toolMessage, 'the final round receives the completed source lookup');
      const readback = JSON.parse(toolMessage.content);
      assert.equal(readback.citation_id, 'T1');
      assert.equal(readback.text, sourceText);
      return {
        content: JSON.stringify({
          reply: '我已依据第一章原文整理完整角色卡，请先预览，再确认加入候选。',
          actions: [draftCharacterCardAction()],
        }),
        model: 'synthetic-card-final-json', finish_reason: 'stop',
        usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 }, attempt_id: 'card-final-json',
      };
    }
    if (providerCalls.length === 3) {
      assert.equal(request.tools, null, 'an explicit zero-tool request stays at zero rounds');
      assert.equal(request.toolChoice, null);
      return {
        content: '',
        tool_calls: [{
          id: 'must-not-read-card-source', type: 'function',
          function: { name: 'read_source_chapter', arguments: JSON.stringify({ chapter_index: 0, start: 0, length: 6000 }) },
        }],
        model: 'synthetic-card-final-json', finish_reason: 'tool_calls',
        usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 }, attempt_id: 'zero-round-card-response',
      };
    }
    assert.fail(`unexpected provider call ${providerCalls.length}`);
  };

  async function ask(requestId, { maxToolRounds } = {}) {
    const current = await runtime.stories.get(ownerId, story.id);
    const queued = await runtime.queries.queueStoryAssistantMessage(ownerId, story.id, {
      content: '请依据第一章原文生成阿青的完整角色卡，先预览，再确认加入候选。',
      base_revision: current.revision,
      request_id: requestId,
      ...(maxToolRounds !== undefined ? { max_tool_rounds: maxToolRounds } : {}),
    });
    runtime.queue.wake();
    let job;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      job = await runtime.jobs.get(ownerId, queued.job_id);
      if (['ready', 'failed', 'cancelled', 'interrupted_unknown'].includes(job.status)) return job;
      await delay(25);
    }
    throw new Error(`assistant job ${queued.job_id} did not finish`);
  }

  const job = await ask('card-final-json-two-rounds');
  assert.equal(job.status, 'ready', JSON.stringify(job.error));
  const reply = job.result.story.state.world.messages.find((message) =>
    message.type === 'assistant_response' && message.metadata?.assistant_turn_id === 'card-final-json-two-rounds');
  assert.ok(reply);
  assert.equal(reply.metadata.actions[0].type, 'draft_character_card');
  assert.equal(providerCalls.length, 2, 'one source lookup and one final JSON response are sufficient');

  const preview = await runtime.queries.previewStoryAssistantAction(ownerId, story.id, reply.id, 0, {});
  assert.equal(preview.action_type, 'draft_character_card');
  assert.equal(preview.character.fixed.name, '阿青');
  assert.deepEqual(preview.source_refs.map(({ chapter_index, start, end, offset_basis, quote }) => ({ chapter_index, start, end, offset_basis, quote })), [{
    chapter_index: 0,
    start: 0,
    end: Array.from(sourceText).length,
    offset_basis: 'unicode_codepoint',
    quote: Array.from(sourceText).slice(0, 500).join(''),
  }]);
  assert.equal(providerCalls.length, 2, 'preview does not invoke the provider again');

  const zeroRoundJob = await ask('card-final-json-zero-rounds', { maxToolRounds: 0 });
  assert.equal(zeroRoundJob.status, 'failed', JSON.stringify(zeroRoundJob.error));
  assert.equal(zeroRoundJob.error.code, 'story_assistant_tool_limit');
  assert.equal(providerCalls.length, 3, 'a request with max_tool_rounds=0 does not gain a source-tool round');
});
