import { readStoryInstructions, rejectInstructionEcho } from './story-instructions.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';
import { normalizeProviderUsage, unsettledProviderUsage } from './token-usage.mjs';
import { chatThinkingAdapter, useResponsesForOff, responsesPayload, responsesResult, readResponsesStream } from './provider-responses.mjs';
import { buildThinkingOptions } from './provider-thinking-options.mjs';

const safeError = (status, payload = {}) => {
  const message = String(payload.error?.message || payload.message || '');
  if (/HTTP\s*403\b/i.test(message) && /account|11140/i.test(message)) {
    return new HttpError(502, 'provider_account_rejected', '当前 AI 网关的上游服务拒绝了账号请求（HTTP 403）。请检查此连接的账户状态或权限；本次没有返回生成结果。', { retryable: false, upstream_http_status: status, nested_http_status: 403 });
  }
  const code=String(payload.error?.code || payload.error?.type || payload.code || '');
  if ([400,413,422].includes(status) && (status===413 ||
      /context_length_exceeded|context_window_exceeded|prompt_too_long|input_too_long|maximum context length|exceeds? (?:the )?(?:model.s )?(?:context|input token)|(?:context|input|prompt) (?:length |size )?(?:is )?too (?:long|large)|上下文.{0,12}(?:超出|超过|过长)/i.test(code+' '+message))) {
    const match=message.match(/(?:maximum context length|context window|maximum input length)(?:\s+is|\s+of|:)?\s*([0-9][0-9,]*)\s*tokens/i);
    const limit=Number(match?.[1]?.replaceAll(',',''));
    return new HttpError(422,'provider_context_length_exceeded','模型明确拒绝了过长的输入。请核对上下文与输出上限。',{
      upstream_http_status:status,retryable:false,...(Number.isSafeInteger(limit)&&limit>0?{context_window:limit}:{})});
  }
  const retryable = status === 429 || status >= 500;
  return new HttpError(502, retryable ? 'provider_retryable_error' : 'provider_request_rejected', `AI 服务返回 HTTP ${status}。`, { retryable, upstream_http_status: status });
};

function normalizeEndpointUrl(baseUrl, subpath) {
  const clean = String(baseUrl || '').replace(/\/$/, '').replace(/\/(?:chat\/completions|responses)\/?$/i, '').replace(/\/models\/?$/i, '');
  return new URL(`${clean}/${subpath.replace(/^\//, '')}`);
}

const providerProtocolMarkerPattern = /<\s*\/?\s*(?:[｜|]+\s*DSML(?=\s|[｜|]|>|$)|tool_call(?=\s|>|$))/i;

export function parseDsmlToolCalls(rawContent) {
  if (!rawContent || typeof rawContent !== 'string') return { content: '', toolCalls: [] };
  const calls = [];
  const content = [];
  const markerDetected = providerProtocolMarkerPattern.test(rawContent);
  const tokenPattern = /<\s*(\/?)\s*[｜|]+\s*DSML\s*[｜|]+\s*(calls|invoke|parameter)\b([^>]*)>|<\s*(\/?)\s*tool_call\s*>/gi;
  const stack = [];
  let cursor = 0;
  let invalid = false;
  let tokenCount = 0;

  const makeCall = (name, args) => ({
    id: `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  });
  const parseAttributes = (raw) => {
    const values = {};
    let rest = raw.trim();
    while (rest) {
      const match = /^([a-z_][a-z0-9_-]*)\s*=\s*(["'])(.*?)\2\s*/i.exec(rest);
      if (!match || Object.hasOwn(values, match[1].toLowerCase())) return null;
      values[match[1].toLowerCase()] = match[3];
      rest = rest.slice(match[0].length);
    }
    return values;
  };
  const parseParameter = (value, asString) => {
    const text = value.trim();
    if (asString) return text;
    try { return JSON.parse(text); } catch {
      if (/^\d+$/.test(text)) return parseInt(text, 10);
      if (/^\d+\.\d+$/.test(text)) return parseFloat(text);
      if (text === 'true') return true;
      if (text === 'false') return false;
      return text;
    }
  };

  let match;
  while ((match = tokenPattern.exec(rawContent)) !== null) {
    tokenCount += 1;
    const between = rawContent.slice(cursor, match.index);
    const top = stack.at(-1);
    if (!top) content.push(between);
    else if (top.kind === 'parameter' || top.kind === 'tool_call') top.value += between;
    else if (between.trim()) invalid = true;

    if (match[2]) {
      const closing = Boolean(match[1]);
      const kind = match[2].toLowerCase();
      const attributes = match[3] || '';
      if (!closing) {
        const parsed = parseAttributes(attributes);
        if (!parsed) invalid = true;
        if (kind === 'calls') {
          if (stack.length || attributes.trim()) invalid = true;
          stack.push({ kind, invokeCount: 0 });
        } else if (kind === 'invoke') {
          if (stack.length && stack.at(-1).kind !== 'calls') invalid = true;
          if (!parsed || typeof parsed.name !== 'string' || !parsed.name.trim()) invalid = true;
          stack.push({ kind, name: parsed?.name?.trim() || '', args: {}, paramNames: new Set() });
        } else {
          if (stack.at(-1)?.kind !== 'invoke' || !parsed || typeof parsed.name !== 'string' || !parsed.name.trim()) invalid = true;
          const parent = stack.at(-1);
          stack.push({ kind, name: parsed?.name?.trim() || '', asString: parsed?.string === 'true', value: '', parent });
        }
      } else {
        const frame = stack.pop();
        if (!frame || frame.kind !== kind) {
          invalid = true;
          if (frame) stack.push(frame);
        } else if (kind === 'parameter') {
          const parent = stack.at(-1);
          if (!parent || parent.kind !== 'invoke' || parent.paramNames.has(frame.name)) invalid = true;
          else {
            parent.paramNames.add(frame.name);
            parent.args[frame.name] = parseParameter(frame.value, frame.asString);
          }
        } else if (kind === 'invoke') {
          const parent = stack.at(-1);
          if (parent && parent.kind !== 'calls') invalid = true;
          else if (!frame.name) invalid = true;
          else {
            calls.push(makeCall(frame.name, frame.args));
            if (parent) parent.invokeCount += 1;
          }
        } else if (kind === 'calls' && frame.invokeCount === 0) invalid = true;
      }
    } else {
      const closing = Boolean(match[4]);
      if (!closing) {
        if (stack.length) invalid = true;
        stack.push({ kind: 'tool_call', value: '' });
      } else {
        const frame = stack.pop();
        if (!frame || frame.kind !== 'tool_call') {
          invalid = true;
          if (frame) stack.push(frame);
        } else {
          try {
            const parsed = JSON.parse(frame.value.trim());
            if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' || typeof parsed.name !== 'string' || !parsed.name.trim()) throw new Error('invalid tool_call');
            const args = parsed.arguments ?? {};
            if (typeof args !== 'string' && (!args || typeof args !== 'object' || Array.isArray(args))) throw new Error('invalid tool_call arguments');
            calls.push({
              id: `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
              type: 'function',
              function: { name: parsed.name.trim(), arguments: typeof args === 'string' ? args : JSON.stringify(args) }
            });
          } catch { invalid = true; }
        }
      }
    }
    cursor = tokenPattern.lastIndex;
  }

  const tail = rawContent.slice(cursor);
  if (!stack.length) content.push(tail);
  else if (stack.at(-1).kind === 'parameter' || stack.at(-1).kind === 'tool_call') stack.at(-1).value += tail;
  if (stack.length) invalid = true;

  const cleanedContent = content.join('').trim();
  const leftoverProtocol = providerProtocolMarkerPattern.test(cleanedContent);
  const valid = !markerDetected || (tokenCount > 0 && !invalid && calls.length > 0 && !leftoverProtocol);
  return { content: valid && markerDetected ? cleanedContent : rawContent.trim(), toolCalls: calls, protocolDetected: markerDetected, valid };
}

export function buildChatCompletionPayload({
  connection,
  messages,
  maxTokens = 0,
  temperature = 0.2,
  topP = null,
  jsonOutput = false,
  enableThinking = null,
  reasoningEffort = null,
  thinkingBudget = null,
  tools = null,
  toolChoice = null,
  onDelta = null
}) {
  const requestPayload = {
    model: connection.model,
    messages,
    temperature: Math.max(0, Math.min(2, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2)),
    stream: Boolean(onDelta)
  };
  const requiresMaxTokens = connection.provider === 'anthropic' || connection.options?.requires_max_tokens;
  const requestedMaxTokens = maxTokens == null || maxTokens === '' ? null : Number(maxTokens);
  let outputLimit = null;
  if (requestedMaxTokens != null && requestedMaxTokens > 0 && Number.isFinite(requestedMaxTokens)) {
    outputLimit = requestedMaxTokens;
  } else if (requestedMaxTokens == null || requestedMaxTokens === 0) {
    if (requiresMaxTokens) {
      const configuredLimit = connection.options?.model_max_output_tokens;
      if (!Number.isSafeInteger(configuredLimit) || configuredLimit <= 0) {
        throw new HttpError(400, 'provider_output_limit_required', '该供应商协议要求输出上限；请显式设置正整数 model_max_output_tokens，或为本次请求提供正数 max_tokens。');
      }
      outputLimit = configuredLimit;
    }
  } else {
    throw new HttpError(400, 'provider_output_limit_invalid', 'max_tokens 必须是非负数。');
  }
  if (outputLimit != null) requestPayload.max_tokens = outputLimit;
  if (topP !== null && Number.isFinite(Number(topP))) {
    requestPayload.top_p = Math.max(0, Math.min(1, Number(topP)));
  }
  if (jsonOutput) {
    requestPayload.response_format = { type: 'json_object' };
    // Some compatible gateways require the literal word JSON even if a
    // schema/example is present. Cover custom and previously frozen prompts.
    if (!messages.some(m=>typeof m.content==='string' && /json/i.test(m.content))) {
      const note='只输出一个有效的 JSON 对象。';
      const index=messages.findLastIndex(m=>m.role==='system' && typeof m.content==='string');
      requestPayload.messages=index<0
        ? [{role:'system',content:note}, ...messages]
        : messages.map((m,i)=>i===index ? {...m,content:m.content+'\n'+note} : m);
    }
  }

  Object.assign(requestPayload, buildThinkingOptions({
    adapter: chatThinkingAdapter(connection, enableThinking),
    enableThinking,
    reasoningEffort,
    thinkingBudget,
    jsonOutput
  }));

  if (Array.isArray(tools) && tools.length) requestPayload.tools = tools;
  if (toolChoice) requestPayload.tool_choice = toolChoice;
  if (onDelta) requestPayload.stream_options = { include_usage: true };
  return requestPayload;
}

function prepareRequest(options) {
  const {connection,enableThinking}=options;
  const chat=buildChatCompletionPayload(options);
  const endpoint=normalizeEndpointUrl(connection.base_url, 'chat/completions');
  const responses=useResponsesForOff(connection,endpoint,chat,enableThinking);
  return responses
    ? {url:normalizeEndpointUrl(connection.base_url,'responses'),requestPayload:responsesPayload(chat),responses}
    : {url:endpoint,requestPayload:chat,responses};
}

export class ProviderClient {
  constructor({ db, timeoutMs = 45000, prompts = null }) { this.db = db; this.timeoutMs = timeoutMs; this.prompts = prompts; }

  async snapshotPrompts(ownerId) { return this.prompts ? this.prompts.get(ownerId) : null; }

  async previewRequest({ ownerId, connection, purpose, messages, maxTokens = 0, temperature = 0.2, topP = null, jsonOutput = false, enableThinking = null, reasoningEffort = null, thinkingBudget = null, tools = null, toolChoice = null, promptSnapshot = null, localPrompt = '', promptVariables = {} }) {
    if (this.prompts) {
      promptSnapshot ||= await this.prompts.get(ownerId);
      messages = this.prompts.apply(messages, { snapshot: promptSnapshot, purpose, localPrompt, variables: promptVariables });
    }
    const {url:endpoint,requestPayload}=prepareRequest({connection,messages,maxTokens,temperature,topP,jsonOutput,enableThinking,reasoningEffort,thinkingBudget,tools,toolChoice});
    return {
      endpoint: `${endpoint.origin}${endpoint.pathname}`,
      body: requestPayload,
      prompt_revision: promptSnapshot?.revision ?? null
    };
  }

  async request({ ownerId, connection, purpose, jobId, messages, maxTokens = 0, timeoutMs = this.timeoutMs, temperature = 0.2, topP = null, jsonOutput = false, enableThinking = null, reasoningEffort = null, thinkingBudget = null, tools = null, toolChoice = null, onDelta = null, promptSnapshot = null, localPrompt = '', promptVariables = {}, instructionVersion = null }) {
    if (this.prompts) {
      promptSnapshot ||= await this.prompts.get(ownerId);
      messages = this.prompts.apply(messages, { snapshot: promptSnapshot, purpose, localPrompt, variables: promptVariables });
    }
    const instructions = purpose === 'story_turn' ? (await readStoryInstructions(instructionVersion)).text : '';
    if (instructions) messages = [{role:'system',content:instructions},...messages];
    const deliver = instructions ? onDelta : null;
    if (deliver) onDelta = null; // Never stream an unvalidated echo into a browser.
    const {url,requestPayload,responses}=prepareRequest({ connection, messages, maxTokens, temperature, topP, jsonOutput, enableThinking, reasoningEffort, thinkingBudget, tools, toolChoice, onDelta });
    const requestFingerprint = createHash('sha256').update(JSON.stringify({ url: url.href, model: connection.model, messages, requestPayload })).digest('hex');
    const attemptId = randomUUID();
    const startedAt = new Date().toISOString();
    const pendingUsage=unsettledProviderUsage({model:connection.model,provider:connection.provider,messages,settlementStatus:'in_progress'});
    await this.db.run('INSERT INTO provider_attempts(id,owner_id,job_id,connection_id,purpose,provider,model,status,request_fingerprint,started_at,diagnostics_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [attemptId,ownerId,jobId,connection.id,purpose,connection.provider,connection.model,'running',requestFingerprint,startedAt,JSON.stringify({usage_state:'in_progress'})]);
    await this.db.run('INSERT INTO usage_records(id,owner_id,job_id,attempt_id,purpose,provider,model,usage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)', [randomUUID(),ownerId,jobId,attemptId,purpose,connection.provider,connection.model,JSON.stringify(pendingUsage),startedAt]);
    let settledUsage = null;
    let actualModel = connection.model;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${connection.api_key}`, 'content-type': 'application/json', accept: requestPayload.stream ? 'text/event-stream' : 'application/json' },
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(Math.max(1_000, Number(timeoutMs) || this.timeoutMs))
      });
      if (!response.ok) {
        const text = (await response.text()).slice(0,8000);
        let payload = {};
        try { payload = JSON.parse(text); } catch {}
        throw safeError(response.status, payload);
      }
      let result;
      if (responses) result = requestPayload.stream
        ? await readResponsesStream(response,onDelta) : responsesResult(await response.json());
      else if (requestPayload.stream) result = await this.#readSse(response, onDelta);
      else result = await response.json();
      const choice = result.choices?.[0] || {};
      let content = typeof choice.message?.content === 'string'
        ? choice.message.content
        : Array.isArray(choice.message?.content) ? choice.message.content.map((part) => part.text || '').join('') : '';
      let toolCalls = Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls.map((item) => ({
        id: String(item.id || ''),
        type: String(item.type || 'function'),
        function: { name: String(item.function?.name || ''), arguments: String(item.function?.arguments || '{}') }
      })) : [];
      let protocolError = result.responses_error
        ? new HttpError(502,'provider_invalid_response','模型接口未返回完整的 Responses 结果，请检查连接的协议设置。',{retryable:false}) : null;
      if (providerProtocolMarkerPattern.test(content)) {
        const parsedDsml = parseDsmlToolCalls(content);
        if (parsedDsml.valid) toolCalls = toolCalls.length ? toolCalls : parsedDsml.toolCalls;
        else protocolError = new HttpError(502, 'provider_tool_protocol_invalid', 'AI 服务返回了不完整的工具调用协议，没有生成可用回复。', { retryable: false, protocol: 'dsml_tool_call', upstream_http_status: response.status });
        content = parsedDsml.content;
      }
      actualModel = String(result.model || connection.model);
      const usage = normalizeProviderUsage({ raw: result.usage, model: actualModel, provider: connection.provider, baseUrl: connection.base_url, messages, completion: content });
      const finishedAt = new Date().toISOString();
      const durationMs = Math.max(0, Math.round(new Date(finishedAt).getTime() - new Date(startedAt).getTime()));
      usage.duration_ms = durationMs;
      const off=enableThinking===false || requestPayload.thinking?.type==='disabled' ||
        requestPayload.reasoning_effort==='none' || requestPayload.enable_thinking===false;
      if (off && (usage.reasoning_tokens>0 || result.reasoning_seen ||
          choice.message?.reasoning_content?.trim?.() || /<think>\s*\S/i.test(content))) usage.thinking_ignored=true;
      if (instructions) {
        try {
          let decoded;
          try { decoded=JSON.parse(content); } catch { decoded=content; }
          rejectInstructionEcho(instructions,JSON.stringify({content:decoded,toolCalls}));
        }
        catch (error) { settledUsage=usage; throw error; }
        if (deliver) deliver(content);
      }
      if (protocolError) {
        settledUsage = usage;
        throw protocolError;
      }
      const responseFingerprint = createHash('sha256').update(JSON.stringify({ content, tool_calls: toolCalls })).digest('hex');
      await this.db.run('UPDATE provider_attempts SET status=?,response_fingerprint=?,finished_at=?,diagnostics_json=? WHERE id=?', ['succeeded',responseFingerprint,finishedAt,JSON.stringify({ finish_reason: choice.finish_reason || result.finish_reason || 'unknown', http_status: response.status, usage_state: usage.settlement_status, visible_output_chars: Array.from(content).length, reasoning_content_chars: typeof choice.message?.reasoning_content === 'string' ? Array.from(choice.message.reasoning_content).length : null, reasoning_tokens: usage.reasoning_tokens, duration_ms: durationMs }),attemptId]);
      await this.db.run('UPDATE usage_records SET provider=?,model=?,usage_json=? WHERE attempt_id=?', [connection.provider,actualModel,JSON.stringify(usage),attemptId]);
      settledUsage = usage;
      return { content, tool_calls: toolCalls, model: actualModel, finish_reason: choice.finish_reason || 'unknown', usage, attempt_id: attemptId, started_at: startedAt, finished_at: finishedAt, duration_ms: durationMs, ...(promptSnapshot ? { prompt_revision: promptSnapshot.revision } : {}) };
    } catch (error) {
      const failedAt = new Date().toISOString();
      const durationMs = Math.max(0, Math.round(new Date(failedAt).getTime() - new Date(startedAt).getTime()));
      const status = error.name === 'TimeoutError' || error.name === 'AbortError' ? 'unknown' : 'failed';
      const errorCode = typeof error.code === 'string' && error.code ? error.code : error.name || 'provider_error';
      await this.db.run('UPDATE provider_attempts SET status=?,finished_at=?,diagnostics_json=? WHERE id=?', [status,failedAt,JSON.stringify({ code: errorCode, ...(Number.isInteger(error.details?.upstream_http_status) ? { http_status: error.details.upstream_http_status } : {}), usage_state: settledUsage?.settlement_status || 'unsettled', duration_ms: durationMs }),attemptId]);
      if (!settledUsage) {
        const usage = unsettledProviderUsage({ model: connection.model, provider: connection.provider, messages });
        usage.duration_ms = durationMs;
        await this.db.run('UPDATE usage_records SET usage_json=? WHERE attempt_id=?', [JSON.stringify(usage),attemptId]);
      } else {
        settledUsage.duration_ms = durationMs;
        await this.db.run('UPDATE usage_records SET provider=?,model=?,usage_json=? WHERE attempt_id=?', [connection.provider,actualModel||connection.model,JSON.stringify(settledUsage),attemptId]);
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, status === 'unknown' ? 'provider_result_unknown' : 'provider_unavailable', status === 'unknown' ? 'AI 请求超时，供应商是否已处理未知。请先查询原任务状态。' : 'AI 服务连接失败。', { retryable: false });
    }
  }

  async testConnection({ ownerId, connection, jobId }) {
    const url = normalizeEndpointUrl(connection.base_url, 'models');
    const attemptId = randomUUID();
    const startedAt = new Date().toISOString();
    await this.db.run('INSERT INTO provider_attempts(id,owner_id,job_id,connection_id,purpose,provider,model,status,request_fingerprint,started_at) VALUES(?,?,?,?,?,?,?,?,?,?)', [attemptId,ownerId,jobId,connection.id,'connection_test',connection.provider,connection.chat_model,'running',createHash('sha256').update(url.href).digest('hex'),startedAt]);
    try {
      const response = await fetch(url, { headers: { authorization: `Bearer ${connection.api_key}`, accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
      const text = (await response.text()).slice(0,1024 * 1024);
      if (!response.ok) {
        let payload = {};
        try { payload = JSON.parse(text); } catch {}
        throw safeError(response.status, payload);
      }
      let parsed = {};
      try { parsed = JSON.parse(text); } catch { throw new HttpError(502, 'provider_invalid_json', 'AI 服务没有返回有效 JSON。'); }
      const models = Array.isArray(parsed.data) ? parsed.data.map((item) => String(item.id || '')).filter(Boolean).slice(0,100) : [];
      await this.db.run('UPDATE provider_attempts SET status=?,finished_at=?,diagnostics_json=? WHERE id=?', ['succeeded',new Date().toISOString(),JSON.stringify({ http_status: response.status, model_count: models.length, usage_state: 'not_applicable' }),attemptId]);
      return { success: true, provider: connection.provider, endpoint: url.origin, configured_model: connection.chat_model, models, hasKey: true, attempt_id: attemptId };
    } catch (error) {
      await this.db.run('UPDATE provider_attempts SET status=?,finished_at=?,diagnostics_json=? WHERE id=?', ['failed',new Date().toISOString(),JSON.stringify({ code: error.code || error.name || 'provider_error', usage_state: 'not_applicable' }),attemptId]);
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'provider_unavailable', 'AI 服务连接失败。');
    }
  }

  async #readSse(response, onDelta) {
    if (!response.body) throw new HttpError(502, 'provider_empty_stream', 'AI 服务没有返回数据流。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let usage = null;
    let model = '';
    let finishReason = '';
    let reasoningSeen = false;
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        model ||= String(event.model || '');
        if (event.usage) usage = event.usage;
        const choice = event.choices?.[0] || {};
        if (choice.delta?.reasoning_content?.trim?.()) reasoningSeen=true;
        const delta = choice.delta?.content;
        if (typeof delta === 'string') { content += delta; onDelta(delta); }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
      if (done) break;
    }
    return { model, usage, reasoning_seen:reasoningSeen, choices: [{ message: { content }, finish_reason: finishReason }] };
  }

}
