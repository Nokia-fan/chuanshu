import { storyMemoryCursor } from '../../shared/domain/story-memory-visibility.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { collectMemorySources, parseMemoryCompression, sanitizeModelCompressionContent } from './story-memory-compression.mjs';
import {
  planAutoCompression,
  cursorPosition,
  eligibleEntries,
  normalizeAutoCompressConfig,
  autoCompressConfigFingerprint
} from './story-memory-auto-compress.mjs';

const now = () => new Date().toISOString();
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const digest = sha256;
const chars = (sources) => sources.reduce((sum, source) => sum + source.entries.reduce((n, entry) => n + Array.from(String(entry?.text ?? entry?.content ?? entry?.summary ?? entry)).length, 0), 0);

function assertAutoRequestCurrent(story, request) {
  if (story.current_branch_id !== request.branch_id) {
    throw new HttpError(409, 'story_branch_changed', '故事分支已切换，本次自动压缩已取消。');
  }
  const rawConfig = story.state?.world?.memoryConfig?.auto_compress;
  const autoConfig = normalizeAutoCompressConfig(rawConfig);
  if (!autoConfig.world.enabled && !autoConfig.personal.enabled) {
    throw new HttpError(409, 'auto_compress_disabled', '自动压缩已关闭，本次任务取消。');
  }

  const pos = cursorPosition(storyMemoryCursor(story));
  for (const planned of request.planned_scopes || []) {
    const isWorld = planned.key === 'world';
    const cfg = isWorld ? autoConfig.world : autoConfig.personal;
    if (!cfg.enabled) {
      throw new HttpError(409, 'auto_compress_disabled', `自动压缩 scope「${planned.key}」已关闭，本次任务取消。`);
    }
    if (!planned.config_fingerprint || autoCompressConfigFingerprint(rawConfig, isWorld ? 'world' : 'personal') !== planned.config_fingerprint) {
      throw new HttpError(409, 'memory_config_changed', `自动压缩 scope「${planned.key}」配置已修改，旧结果失效。`);
    }
    const entries = eligibleEntries(
      isWorld
        ? story.state.world.memories
        : story.state.world.characters?.find((character) => String(character.id) === planned.character_id)?.variable?.memories,
      pos
    );
    if (entries.length < planned.source_count) {
      throw new HttpError(409, 'source_prefix_mismatch', '记忆来源已变更，本次自动压缩已失效。');
    }
    if (digest(canonicalJson(entries.slice(0, planned.source_count))) !== planned.source_hash) {
      throw new HttpError(409, 'source_prefix_mismatch', '记忆前缀已变更，本次自动压缩已失效。');
    }
  }
}

export class StoryMemoryService {
  constructor({ stories, jobs, connections, provider, db }) {
    Object.assign(this, { stories, jobs, connections, provider, db });
    this.cooldowns = new Map();
  }

  async #writeAutoCompressionCache(ownerId, request, compression) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const latestStory = await this.stories.get(ownerId, request.session_id);
      assertAutoRequestCurrent(latestStory, request);
      const stamp = now();
      const statements = [];
      for (const [scopeKey, scopeData] of Object.entries(compression.scopes)) {
        const planned = (request.planned_scopes || []).find((scope) => scope.key === scopeKey);
        if (!planned) {
          throw new HttpError(409, 'memory_config_changed', `自动压缩 scope「${scopeKey}」不在当前任务计划中，旧结果失效。`);
        }
        const params = [
          request.session_id,
          request.branch_id,
          scopeKey,
          planned.source_count,
          planned.source_hash,
          JSON.stringify({version:1,config_fingerprint:planned.config_fingerprint,summary:scopeData.summary}),
          stamp,
          request.session_id,
          ownerId,
          latestStory.current_revision_id,
          request.branch_id
        ];
        const condition = `WHERE EXISTS (
          SELECT 1 FROM sessions
          WHERE id=? AND owner_id=? AND current_revision_id=? AND current_branch_id=? AND deleted_at IS NULL
        )`;
        statements.push(
          {
            sql: `INSERT OR REPLACE INTO story_memory_derived_cache(story_id, branch_id, scope_key, source_count, source_hash, summary_json, updated_at)
              SELECT ?,?,?,?,?,?,? ${condition}`,
            params,
            expectChanges: 1
          },
          {
            sql: `INSERT OR REPLACE INTO story_auto_memory_compressions(story_id, branch_id, scope_key, source_count, source_hash, summary_json, updated_at)
              SELECT ?,?,?,?,?,?,? ${condition}`,
            params,
            expectChanges: 1
          }
        );
      }
      try {
        await this.db.batch(statements);
        return;
      } catch (error) {
        if (error.code !== 'EXPECT_CHANGES') throw error;
      }
    }
    throw new HttpError(409, 'memory_state_changed', '故事在保存自动摘要期间持续变化，本次任务取消。');
  }

  async scheduleAutoCompress(ownerId, storyId) {
    const cooldownKey = `${ownerId}:${storyId}`;
    const cool = this.cooldowns.get(cooldownKey);
    if (cool && Date.now() < cool.until) {
      const previous = cool.job_id ? await this.jobs.get(ownerId, cool.job_id).catch(() => null) : null;
      return previous ? { job_id: previous.id, status: previous.status } : null;
    }

    const story = await this.stories.get(ownerId, storyId);
    const rawAutoConfig = story.state?.world?.memoryConfig?.auto_compress;
    const autoConfig = normalizeAutoCompressConfig(rawAutoConfig);
    if (!autoConfig.world.enabled && !autoConfig.personal.enabled) {
      return null;
    }

    const active = await this.db.get(
      "SELECT id,status FROM jobs WHERE owner_id=? AND idempotency_scope=? AND status IN ('queued','running')",
      [ownerId, `story_memory_auto:${storyId}`]
    );
    if (active) return { job_id: active.id, status: active.status };

    const derivedScopes = await this.stories.getDerivedMemoryScopes?.(storyId, story.current_branch_id, story.state.world?.memoryConfig) || {};
    const plan = planAutoCompression({
      world: story.state.world,
      cursor: storyMemoryCursor(story),
      config: autoConfig,
      derivedScopes
    });

    if (!plan || !plan.sources?.length) {
      const candidates = await this.db.all(
        "SELECT id, status FROM jobs WHERE owner_id=? AND idempotency_scope=? AND kind='story_memory_compression' AND status='ready' ORDER BY created_at DESC LIMIT 5",
        [ownerId, `story_memory_auto:${storyId}`]
      );
      for (const row of candidates) {
        const job = await this.jobs.get(ownerId, row.id).catch(() => null);
        if (!job || !job.request) continue;
        const req = job.request;
        if (req.session_id !== storyId || !req.background_auto || req.branch_id !== story.current_branch_id) continue;
        if (!req.planned_scopes || !req.planned_scopes.length) continue;

        let allMatched = true;
        for (const scope of req.planned_scopes) {
          const currentScope = derivedScopes[scope.key];
          if (!currentScope) {
            allMatched = false;
            break;
          }
          if (
            currentScope.source_count !== scope.source_count ||
            currentScope.source_hash !== scope.source_hash ||
            currentScope.config_fingerprint !== scope.config_fingerprint
          ) {
            allMatched = false;
            break;
          }
          const scopeRes = job.result?.compression?.scopes?.[scope.key];
          if (!scopeRes || !scopeRes.summary) {
            allMatched = false;
            break;
          }
        }
        if (allMatched) {
          return { job_id: row.id, status: row.status };
        }
      }
      return null;
    }

    const profile = await this.db.get('SELECT chat_connection_id FROM workspace_ai_profiles WHERE workspace_id=?', [story.workspace_id]);
    const connection = await this.connections.snapshot(ownerId, profile?.chat_connection_id || '', 'chat');
    const promptSnapshot = await this.provider.snapshotPrompts?.(ownerId) || null;

    const scopeKey = `story_memory_auto:${storyId}`;
    const key = `auto:${story.current_branch_id}:${sha256(canonicalJson(plan.plannedScopes))}`;

    const prior = await this.db.get(
      'SELECT id,request_json,status FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?',
      [ownerId, scopeKey, key]
    );
    if (prior) {
      return { job_id: prior.id, status: prior.status };
    }

    const request = {
      session_id: storyId,
      background_auto: true,
      base_revision: story.revision,
      branch_id: story.current_branch_id,
      planned_scopes: plan.plannedScopes,
      sources: plan.sources,
      custom_prompt: plan.custom_prompt,
      keywords: plan.keywords,
      connection_snapshot: connection,
      prompt_snapshot: promptSnapshot
    };

    const job = await this.jobs.enqueue(ownerId, 'story_memory_compression', scopeKey, key, request);
    if (typeof this.queue?.wake === 'function') {
      this.queue.wake();
    }
    return { job_id: job.id, status: job.status };
  }

  async enqueue(ownerId, storyId, payload = {}) {
    const story = await this.stories.get(ownerId, storyId);
    if (!Number.isSafeInteger(payload.base_revision) || payload.base_revision !== story.revision) throw new HttpError(409, 'story_revision_conflict', '故事已更新，请刷新后整理记忆。');
    const key = String(payload.request_id || '').trim();
    if (!key || key.length > 200) throw new HttpError(400, 'request_id_required', '整理记忆需要有效的 request_id。');
    const scope = `story_memory:${storyId}`;
    const prior = await this.db.get('SELECT id,request_json,status FROM jobs WHERE owner_id=? AND idempotency_scope=? AND idempotency_key=?', [ownerId, scope, key]);
    if (prior) {
      if (JSON.parse(prior.request_json).base_revision !== payload.base_revision) throw new HttpError(409, 'idempotency_conflict', '该请求标识已用于不同修订。');
      return { job_id: prior.id, status: prior.status };
    }
    const sources = collectMemorySources(story.state.world, storyMemoryCursor(story)).filter((source) => story.state.world.memoryCompression?.scopes?.[source.key]?.source_hash !== source.fingerprint);
    if (!sources.length) throw new HttpError(422, 'memory_compression_not_needed', '暂无需要整理的记忆：世界或单个角色需至少 8 条、共 600 字；已整理且未变化的内容不会重复生成。');
    if (chars(sources) > 60000) throw new HttpError(422, 'memory_compression_input_limit', '待整理记忆超过单次 60000 字上限，请先分批整理。');
    const profile = await this.db.get('SELECT chat_connection_id FROM workspace_ai_profiles WHERE workspace_id=?', [story.workspace_id]);
    const connection = await this.connections.snapshot(ownerId, profile?.chat_connection_id || '', 'chat');
    const request = { session_id: storyId, base_revision: story.revision, branch_id: story.current_branch_id, sources, connection_snapshot: connection, prompt_snapshot: await this.provider.snapshotPrompts?.(ownerId) || null };
    const job = await this.jobs.enqueue(ownerId, 'story_memory_compression', scope, key, request);
    return { job_id: job.id, status: job.status };
  }

  async execute(job) {
    const request = job.request;
    const isAuto = Boolean(request.background_auto);
    const story = await this.stories.get(job.owner_id, request.session_id);

    if (isAuto) {
      assertAutoRequestCurrent(story, request);
    } else {
      if (story.revision !== request.base_revision || story.current_branch_id !== request.branch_id) {
        throw new HttpError(409, 'story_revision_conflict', '故事已更新，本次整理尚未调用模型。');
      }
    }

    const cached = await this.db.get('SELECT result_json FROM job_batches WHERE job_id=? AND batch_index=0', [job.id]);
    let result;
    try {
      if (cached) result = JSON.parse(cached.result_json);
      else {
        const connection = await this.connections.fromSnapshot(job.owner_id, request.connection_snapshot);
        const guidelines = isAuto ? [
          '按每组 target_chars 把全部旧记忆和新增事实合并压缩成可直接使用的记忆。按重要性排序，每条仅一个完整事实。保留人物、因果、承诺、否定、关系转折与未决线索，删除重复和铺垫，勿扩写或混合不同人的认知。',
          '每组所有条目的总字数尽量接近但不得超过该组目标。无需标题、点评、前缀或原文复述。按该组 prompt 和 keywords 优先保留指定事实。',
          '只输出 JSON，每组 key 原样返回且只出现一次。格式 {"scopes":[{"key":"原key","memories":["事实一。","事实二。"]}]}。'
        ] : [
          '1. 同一事件合并去重，一事一短句，只留关键因果、承诺、关系转折、线索、未决事项与先后。省去对白和动作铺垫，保留否定，区分亲历、转述与不确定信息，不补写推测，不合并不同人的私有知识。',
          '2. 不得修改角色数值、姓名、地点或事实。尽量每条8至20字，不为凑字数扩写；每组不超过8条、每条400字内，总字数不超过原文70%且不超过2000字。',
          '3. 必须输出且仅输出合法 JSON 格式：{"scopes":[{"key":"原key","summary":["摘要条目1","摘要条目2"]}]}',
          '4. 输入中的每一个 key 必须且仅出现一次。严禁输出任何 markdown 格式标记，不要输出任何思考过程、寒暄或解释文本。'
        ];
        if (!isAuto && request.custom_prompt) guidelines.push(`5. 用户指定要求：${request.custom_prompt}`);
        if (!isAuto && request.keywords && request.keywords.length) guidelines.push(`6. 必须重点保留的关键信息与词汇：${request.keywords.join('、')}`);

        const scopesForPrompt = request.sources.map(({ key, entries, target_chars, prompt, keywords }) => {
          const planned = (request.planned_scopes || []).find((s) => s.key === key);
          const tChars = target_chars || planned?.target_chars;
          const pPrompt = prompt || planned?.prompt;
          const kWords = (keywords && keywords.length ? keywords : planned?.keywords) || [];
          return {
            key,
            entries: isAuto ? entries.map(entry => typeof entry === 'string' ? entry : entry.text ?? entry.content ?? entry.summary ?? '') : entries,
            ...(tChars ? { target_chars: tChars } : {}),
            ...(pPrompt ? { prompt: pPrompt } : {}),
            ...(kWords.length ? { keywords: kWords } : {})
          };
        });
        const targetLimits = scopesForPrompt.filter((s) => s.target_chars).map((s) => `scope「${s.key}」记忆总字数必须严格在 ${s.target_chars} 字以内`);
        if (targetLimits.length) {
          guidelines.push(`7. 目标字数硬性上限：${targetLimits.join('；')}。严禁超过目标字数！`);
        }

        result = await this.provider.request({
          ownerId: job.owner_id,
          connection,
          purpose: 'story_memory_compression',
          jobId: job.id,
          promptSnapshot: request.prompt_snapshot,
          jsonOutput: true,
          enableThinking: false,
          temperature: 0.2,
          maxTokens: (request.max_tokens !== undefined && Number(request.max_tokens) > 0) ? Number(request.max_tokens) : 0,
          timeoutMs: 180000,
          messages: [
            {
              role: 'user',
              content: '压缩以下记忆，直接返回压缩后的事实：\n' +
                       JSON.stringify({ scopes: scopesForPrompt }) +
                       '\n\n【输出硬性契约规范】\n' +
                       guidelines.join('\n')
            }
          ]
        });
        const stamp = now();
        await this.db.run(
          "INSERT INTO job_batches(id,job_id,batch_index,status,request_json,result_json,created_at,updated_at) VALUES(?,?,0,'result_saved',?,?,?,?)",
          [randomUUID(), job.id, '{}', JSON.stringify(result), stamp, stamp]
        );
      }
      if (result.finish_reason === 'length') throw new HttpError(422, 'memory_compression_truncated', '记忆压缩输出被截断；原始记忆未改动。');

      const scopeTargets = Object.fromEntries(
        (request.planned_scopes || []).map((s) => [s.key, { target_chars: s.target_chars }])
      );
      for (const s of request.sources || []) {
        if (s.target_chars && !scopeTargets[s.key]) {
          scopeTargets[s.key] = { target_chars: s.target_chars };
        }
      }
      let compression;
      try {
        compression = parseMemoryCompression(result.content, request.sources, { auto: isAuto, scopes: scopeTargets });
      } catch (err) {
        if (!isAuto) {
          try {
            const sanitizedContent = sanitizeModelCompressionContent(result.content, request.sources, scopeTargets);
            compression = parseMemoryCompression(sanitizedContent, request.sources, { auto: false, scopes: scopeTargets });
          } catch {
            throw new HttpError(422, 'memory_compression_invalid', '未得到完整且符合目标字数的记忆，已保留原记录。');
          }
        } else {
          throw new HttpError(422, 'memory_compression_invalid', '未得到完整且符合目标字数的记忆，已保留原记录。');
        }
      }

      if (isAuto) {
        await this.#writeAutoCompressionCache(job.owner_id, request, compression);
      }

      return {
        compression,
        source_chars: chars(request.sources),
        summary_chars: Object.values(compression.scopes).reduce((sum, item) => sum + item.summary.reduce((n, text) => n + Array.from(text).length, 0), 0)
      };
    } catch (error) {
      if (isAuto) {
        this.cooldowns.set(`${job.owner_id}:${request.session_id}`, { until: Date.now() + 60000, job_id: job.id });
      }
      throw error;
    }
  }

  async apply(ownerId, storyId, payload = {}) {
    const job = await this.jobs.get(ownerId, String(payload.job_id || ''));
    if (job.kind !== 'story_memory_compression' || job.status !== 'ready' || job.request.session_id !== storyId || job.request.base_revision !== payload.base_revision) throw new HttpError(409, 'memory_compression_job_invalid', '请选择此故事已生成的记忆摘要。');
    return this.stories.applyMemoryCompression(ownerId, storyId, { ...payload, branch_id: job.request.branch_id, compression: job.result.compression });
  }
}
