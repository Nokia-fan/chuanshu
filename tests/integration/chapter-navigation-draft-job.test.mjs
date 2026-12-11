import test from 'node:test';
import assert from 'node:assert/strict';
import { ChapterNavigationDraftService } from '../../server/services/chapter-navigation-draft-service.mjs';
import { HttpError } from '../../server/http/errors.mjs';

test('ChapterNavigationDraftService Integration Tests', async (t) => {
  let dbRows = {};
  let providerCalls = [];
  let providerHandler = async () => ({
    finish_reason: 'stop',
    content: JSON.stringify({ condition: { type: 'chapter_elapsed_gte', minutes: 10 }, explanation: 'Valid rule', time_cost_minutes: 5 }),
    usage: { tokens: 10 },
    attempt_id: 'att_1'
  });

  const fakeDependencies = {
    db: { get: async (sql, params) => dbRows[params[params.length - 1]] || null },
    stories: {
      get: async (ownerId, storyId) => ({ 
        revision: 1, current_branch_id: 'b1', current_revision_id: 'r1', 
        state: { source_binding: { document_revision: 1 }, cursor: { next_offset: 0 }, world: { events: [{ id: 'e1', status: 'done' }] } } 
      }),
      chapterNavigation: async (ownerId, storyId) => ({
        base_revision: 1, artifact_id: 'art1',
        segments: [{ id: 'seg2', source_ref: { start: 200 } }]
      })
    },
    jobs: {
      enqueue: async (ownerId, kind, scope, requestId, req) => {
        const job = { id: 'job_' + requestId, status: 'queued', owner_id: ownerId, request: req, request_json: JSON.stringify(req) };
        dbRows[requestId] = job;
        return job;
      }
    },
    connections: {
      snapshot: async () => ({ id: 'conn1', name: 'chat', provider: 'mock', revision: 1, purpose: 'chat', api_key: 'secret' }),
      fromSnapshot: async () => ({ id: 'conn1' })
    },
    provider: { request: async (req) => { providerCalls.push(req); return await providerHandler(req); } }
  };

  const service = new ChapterNavigationDraftService(fakeDependencies);

  await t.test('1. Valid enqueue and idempotency check', async () => {
    const payload = { base_revision: 1, request_id: 'req_1', natural_language: 'go', artifact_id: 'art1', target_segment_id: 'seg2' };
    const res1 = await service.enqueue('owner1', 'story1', payload);
    assert.equal(res1.status, 'queued');
    const res2 = await service.enqueue('owner1', 'story1', payload);
    assert.equal(res2.job_id, res1.job_id);
    const diff = { ...payload, natural_language: 'bad' };
    await assert.rejects(service.enqueue('owner1', 'story1', diff), (err) => err.status === 409);
  });

  await t.test('2. Stale execution check', async () => {
    const job = { 
      owner_id: 'owner1', 
      id: 'j1', 
      request: { 
        binding: { story_id: 's1', base_revision: 99, artifact_id: 'art1', target_segment_id: 'seg2' }, 
        revision_id: 'r1', branch_id: 'b1', source_revision: 1, connection_snapshot: {} 
      } 
    };
    await assert.rejects(service.execute(job), (err) => err.status === 409);
  });

  await t.test('3. Provider interface check', async () => {
    providerCalls = [];
    const job = { 
      owner_id: 'owner1', 
      id: 'j1', 
      request: { 
        binding: { story_id: 's1', base_revision: 1, artifact_id: 'art1', natural_language: 'go', target_segment_id: 'seg2' }, 
        revision_id: 'r1', branch_id: 'b1', source_revision: 1, connection_snapshot: {} 
      } 
    };
    await service.execute(job);
    assert.equal(providerCalls.length, 1);
    assert.equal(providerCalls[0].maxTokens, 0);
    assert.equal(providerCalls[0].maxRetries, 0);
    assert.equal(providerCalls[0].ownerId, 'owner1');
  });

  await t.test('5. Object events support', async () => {
    const serviceWithObjEvents = new ChapterNavigationDraftService({
      ...fakeDependencies,
      stories: {
        ...fakeDependencies.stories,
        get: async () => ({
          revision: 1, current_branch_id: 'b1', current_revision_id: 'r1',
          state: { source_binding: { document_revision: 1 }, cursor: { next_offset: 0 }, world: { events: { e1: { status: 'done' } } } }
        })
      }
    });
    const job = {
      owner_id: 'owner1',
      id: 'j2',
      request: {
        binding: { story_id: 's1', base_revision: 1, artifact_id: 'art1', target_segment_id: 'seg2' },
        revision_id: 'r1', branch_id: 'b1', source_revision: 1, connection_snapshot: {}
      }
    };
    await serviceWithObjEvents.execute(job);
    assert.equal(providerCalls.length, 2);
    assert.equal(providerCalls[1].messages[1].content.includes('e1'), true);
  });

  await t.test('6. Enqueue re-read job check', async () => {
    const payload = { base_revision: 1, request_id: 'req_3', natural_language: 'hello', artifact_id: 'art1', target_segment_id: 'seg2' };
    const res = await service.enqueue('owner1', 'story1', payload);
    assert.equal(res.status, 'queued');
    const job = dbRows['req_3'];
    assert.ok(job.request_json);
  });
});
