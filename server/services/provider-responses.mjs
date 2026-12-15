import { HttpError } from '../http/errors.mjs';

// Only auto-select this compatibility path for verified origins and model IDs.
// Other connections can opt in via the adapter. Never change the origin,
// credentials, model, or silently repeat a possibly billable request.
const siteDefaults = [];
const knownOrigins = new Set([...siteDefaults, ...(process.env.CHUANSHU_DEEPSEEK_RESPONSES_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean)]);
const modelName = model => String(model || '').trim().split('/').at(-1);
const isDeepSeek = model => /^deepseek(?:[.-]|$)/i.test(modelName(model));

export function chatThinkingAdapter(connection, enableThinking) {
  const configured = connection.options?.thinking_adapter;
  if (configured === 'deepseek_responses') return 'deepseek';
  if (enableThinking === false && (!configured || configured === 'none')) {
    if (isDeepSeek(connection.model)) return 'deepseek';
    if (/^(?:gpt-[56]|o[1-9])(?:[.-]|$)/i.test(modelName(connection.model))) return 'reasoning_effort';
  }
  return configured;
}

export function useResponsesForOff(connection, endpoint, body, enableThinking) {
  if (enableThinking === true) return false;
  const disabled = enableThinking === false || body.thinking?.type === 'disabled' ||
    body.reasoning_effort === 'none' || body.enable_thinking === false;
  if (!disabled) return false;
  if (connection.options?.thinking_adapter === 'deepseek_responses') return true;
  return knownOrigins.has(endpoint.origin) && /^deepseek-(?:v4\.1-)?flash(?:-1214)?$/i.test(modelName(connection.model));
}

function asInput(messages) {
  const items = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      items.push({ type:'function_call_output', call_id:m.tool_call_id, output:m.content ?? '' });
      continue;
    }
    if (m.content || !m.tool_calls?.length) items.push({role:m.role, content:m.content ?? ''});
    for (const call of m.tool_calls || []) {
      items.push({ type:'function_call', call_id:call.id, name:call.function.name,
        arguments:call.function.arguments || '{}' });
    }
  }
  return items;
}

export function responsesPayload(body) {
  // Some relays only honor the explicit thinking switch on /responses.
  // Include the Responses-native "none" as well. Do not forward saved
  // effort, budget, Chat-only parameters, or provider-side history.
  const data = {
    model:body.model, input:asInput(body.messages), stream:body.stream, store:false,
    thinking:{type:'disabled'}, reasoning:{effort:'none'}
  };
  if (body.max_tokens > 0) data.max_output_tokens=body.max_tokens;
  if (body.temperature != null) data.temperature=body.temperature;
  if (body.top_p != null) data.top_p=body.top_p;
  if (body.response_format) data.text={format:body.response_format};
  if (body.tools) data.tools=body.tools.map(tool=>({type:'function',strict:false,...tool.function}));
  if (body.tool_choice) {
    data.tool_choice=body.tool_choice.function
      ? {type:'function',name:body.tool_choice.function.name} : body.tool_choice;
  }
  return data;
}

export function responsesResult(data) {
  const output = Array.isArray(data?.output) ? data.output : [];
  const content = output.filter(item=>item.type==='message' && item.role!=='user')
    .flatMap(item=>item.content || []).filter(part=>part.type==='output_text').map(part=>part.text).join('');
  const calls = output.filter(item=>item.type==='function_call').map(item=>({
    id:item.call_id, type:'function', function:{name:item.name,arguments:item.arguments}
  }));
  const partial=data?.status==='incomplete';
  const finish=partial ? (data.incomplete_details?.reason==='content_filter'?'content_filter':'length')
    : calls.length ? 'tool_calls' : 'stop';
  const failed = !data || data.error || (data.status && !['completed','incomplete'].includes(data.status))
    || !Array.isArray(data.output) || (!partial && !content && !calls.length);
  return {
    model:data?.model, usage:data?.usage,
    reasoning_seen:output.some(item=>item.type==='reasoning'),
    ...(failed ? {responses_error:true} : {}),
    choices:[{message:{content,tool_calls:calls},finish_reason:finish}]
  };
}

// Require the final event. Do not apply partially streamed JSON as a reply.
export async function readResponsesStream(response, onDelta) {
  if (!response.body) throw new HttpError(502,'provider_empty_stream','AI 服务没有返回数据流。');
  const reader=response.body.getReader(), decoder=new TextDecoder();
  let buffer='', sent=false, reasoning=false;
  try {
    for (;;) {
      const {done,value}=await reader.read();
      buffer+=decoder.decode(value || new Uint8Array(), {stream:!done});
      const lines=buffer.split(/\r?\n/);
      buffer=done ? '' : lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data=line.slice(5).trim();
        if (!data || data==='[DONE]') continue;
        let event;
        try { event=JSON.parse(data); } catch { continue; }
        if (event.type==='response.output_text.delta' && typeof event.delta==='string') {
          sent=true; onDelta(event.delta);
        }
        if (event.type?.startsWith('response.reasoning') || event.item?.type==='reasoning') reasoning=true;
        if (['response.completed','response.incomplete','response.failed','error'].includes(event.type)) {
          const result=responsesResult(event.response);
          if (reasoning) result.reasoning_seen=true;
          if (!sent && !result.responses_error && result.choices[0].message.content) onDelta(result.choices[0].message.content);
          return result;
        }
      }
      if (done) break;
    }
    throw new HttpError(502,'provider_stream_incomplete','模型连接中断，未收到完整结果。',{retryable:false});
  } finally { await reader.cancel().catch(()=>{}); }
}
