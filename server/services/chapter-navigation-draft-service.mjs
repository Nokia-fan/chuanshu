import { HttpError } from '../http/errors.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { normalizeNavigationRules } from '../../shared/domain/chapter-segment-navigation.mjs';

const CONNECTION_KEYS = ['id', 'name', 'provider', 'base_url', 'model', 'chat_model', 'revision', 'secret_ref', 'purpose', 'options'];

function sanitizeConnectionSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return {};
  const entries = [];
  for (const k of CONNECTION_KEYS) {
    if (snap[k] !== undefined) {
      entries.push([k, snap[k]]);
    }
  }
  return Object.fromEntries(entries);
}

function resolveOffset(cursor) {
  return cursor?.active_window?.consumption_range?.start ?? cursor?.next_offset ?? 0;
}

export class ChapterNavigationDraftService {
  constructor({ db, stories, jobs, connections, provider }) {
    this.db = db;
    this.stories = stories;
    this.jobs = jobs;
    this.connections = connections;
    this.provider = provider;
  }

  async enqueue(ownerId, storyId, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HttpError(400, 'invalid_payload', 'Payload must be a non-null object.');
    }

    const { base_revision, artifact_id, target_segment_id, natural_language, request_id } = payload;

    if (typeof base_revision !== 'number' || !Number.isSafeInteger(base_revision) || base_revision < 0) {
      throw new HttpError(400, 'invalid_revision', 'Invalid revision.');
    }
    if (typeof request_id !== 'string') {
      throw new HttpError(400, 'invalid_request_id', 'request_id must be a string.');
    }
    const trimmedRequestId = request_id.trim();
    if (!trimmedRequestId || trimmedRequestId.length > 200) {
      throw new HttpError(400, 'invalid_request_id', 'Invalid request_id.');
    }

    if (typeof natural_language !== 'string') {
      throw new HttpError(400, 'invalid_natural_language', 'natural_language must be a string.');
    }
    const trimmedNaturalLanguage = natural_language.trim();
    if (!trimmedNaturalLanguage || trimmedNaturalLanguage.length > 500) {
      throw new HttpError(400, 'invalid_natural_language', 'Invalid natural_language.');
    }

    if (typeof artifact_id !== 'string' || !artifact_id) {
      throw new HttpError(400, 'invalid_artifact_id', 'artifact_id must be a non-empty string.');
    }
    if (typeof target_segment_id !== 'string' || !target_segment_id) {
      throw new HttpError(400, 'invalid_target_segment_id', 'target_segment_id must be a non-empty string.');
    }

    const story = await this.stories.get(ownerId, storyId);
    if (!story) {
      throw new HttpError(404, 'story_not_found', 'Story not found.');
    }

    const scope = 'chapter-navigation:' + storyId;
    const binding = {
      story_id: storyId,
      base_revision,
      artifact_id,
      target_segment_id,
      natural_language: trimmedNaturalLanguage,
      request_id: trimmedRequestId
    };

    const existing = await this.db.get(
      "SELECT * FROM jobs WHERE owner_id=? AND kind='chapter_navigation_draft' AND idempotency_scope=? AND idempotency_key=?",
      [ownerId, scope, trimmedRequestId]
    );

    if (existing) {
      const existingReq = existing.request || (existing.request_json ? JSON.parse(existing.request_json) : null);
      const existingBinding = existingReq?.binding;
      if (canonicalJson(binding) === canonicalJson(existingBinding)) {
        return { job_id: existing.id, status: existing.status, request_id: trimmedRequestId };
      }
      throw new HttpError(409, 'request_id_conflict', 'Conflict on existing job with different binding.');
    }

    const nav = await this.stories.chapterNavigation(ownerId, storyId);
    if (!nav || !Array.isArray(nav.segments)) {
      throw new HttpError(400, 'invalid_navigation', 'Navigation data missing.');
    }

    const target = nav.segments.find(s => s.id === target_segment_id);
    const offset = resolveOffset(story.state?.cursor);
    if (!target || typeof target.source_ref?.start !== 'number' || target.source_ref.start <= offset) {
      throw new HttpError(400, 'invalid_target', 'Target segment does not exist or is not forward.');
    }

    if (base_revision !== story.revision || nav.base_revision !== story.revision || artifact_id !== nav.artifact_id) {
      throw new HttpError(409, 'stale_revision', 'Stale revision.');
    }

    const snap = await this.connections.snapshot(ownerId, '', 'chat');
    const connection_snapshot = sanitizeConnectionSnapshot(snap);

    const request = {
      binding,
      branch_id: story.current_branch_id,
      revision_id: story.current_revision_id,
      source_revision: story.state?.source_binding?.document_revision,
      connection_snapshot
    };

    const job = await this.jobs.enqueue(ownerId, 'chapter_navigation_draft', scope, trimmedRequestId, request);
    const enqueuedReq = job.request || (job.request_json ? JSON.parse(job.request_json) : null);
    const enqueuedBinding = enqueuedReq?.binding;
    if (canonicalJson(binding) !== canonicalJson(enqueuedBinding)) {
      throw new HttpError(409, 'request_id_conflict', 'Conflict on enqueued job with different binding.');
    }

    return { job_id: job.id, status: job.status, request_id: trimmedRequestId };
  }

  async execute(job) {
    const request = job.request || JSON.parse(job.request_json);
    const { binding, connection_snapshot } = request;

    const story = await this.stories.get(job.owner_id, binding.story_id);
    const nav = await this.stories.chapterNavigation(job.owner_id, binding.story_id);

    const offset = resolveOffset(story?.state?.cursor);
    const target = nav?.segments?.find(s => s.id === binding.target_segment_id);

    const isTargetValid = target && typeof target.source_ref?.start === 'number' && target.source_ref.start > offset;

    if (
      !story ||
      !nav ||
      request.revision_id !== story.current_revision_id ||
      request.branch_id !== story.current_branch_id ||
      request.source_revision !== story.state?.source_binding?.document_revision ||
      binding.base_revision !== story.revision ||
      nav.base_revision !== story.revision ||
      binding.artifact_id !== nav.artifact_id ||
      !isTargetValid
    ) {
      throw new HttpError(409, 'stale_revision', 'Stale revision or invalid target segment.');
    }

    const connection = await this.connections.fromSnapshot(job.owner_id, connection_snapshot);

    const sanitizedEvents = (() => {
      const events = story.state?.world?.events || {};
      const eventList = Array.isArray(events) ? events : Object.entries(events).map(([id, event]) => ({ ...event, id }));
      return eventList.map(ev => ({ id: ev.id, status: ev.status }));
    })();

    const messages = [
      {
        role: 'system',
        content: 'JSON {condition,explanation,time_cost_minutes}. Conditions: event_status, chapter_elapsed_gte, segment_elapsed_gte, at_story_time, all, any.'
      },
      {
        role: 'user',
        content: JSON.stringify({
          natural_language: binding.natural_language,
          events: sanitizedEvents,
          target_id: binding.target_segment_id
        })
      }
    ];

    const response = await this.provider.request({
      ownerId: job.owner_id,
      jobId: job.id,
      connection,
      purpose: 'chat',
      messages,
      maxTokens: 0,
      maxRetries: 0
    });

    if (response.finish_reason === 'length') {
      return { status: 'needs_manual_judgment', message: '生成内容超出最大长度限制，需人工判断。' };
    }

    let parsed;
    try {
      parsed = JSON.parse(response.content);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Parsed response is not an object');
      }
    } catch {
      return { status: 'needs_manual_judgment', message: '大模型返回格式不是合法JSON，需人工判断。' };
    }

    try {
      const rule = {
        id: 'draft',
        enabled: false,
        condition: parsed.condition,
        target_segment_id: binding.target_segment_id,
        mode: 'suggest',
        priority: 0,
        once: true,
        time_cost_minutes: parsed.time_cost_minutes ?? 0
      };

      const normalized = normalizeNavigationRules([rule], nav.segments, sanitizedEvents);
      if (!normalized || normalized.length === 0 || !normalized[0]) {
        return { status: 'needs_manual_judgment', message: '导航规则校验未通过，需人工判断。' };
      }

      return {
        status: 'draft',
        draft: normalized[0],
        explanation: String(parsed.explanation || '').slice(0, 2000),
        usage: response.usage ?? null,
        attempt_id: response.attempt_id ?? null,
        binding
      };
    } catch {
      return { status: 'needs_manual_judgment', message: '导航规则规范化失败，需人工判断。' };
    }
  }
}
