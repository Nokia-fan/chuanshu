const asTokenCount = (value) => Number.isInteger(value) && value >= 0 ? value : null;

function valueAt(root, path) {
  let value = root;
  for (const part of path) value = value?.[part];
  return asTokenCount(value);
}

function hasNumericAt(root, path) {
  let value = root;
  for (const part of path) value = value?.[part];
  return Number.isInteger(value) && value >= 0;
}

function estimateTextTokens(text) {
  const value = String(text || '');
  let count = 0;
  let latinLength = 0;
  const flushLatin = () => {
    if (latinLength) count += Math.ceil(latinLength / 4);
    latinLength = 0;
  };
  for (const character of value) {
    if (/^[\u3400-\u9fff\uf900-\ufaff]$/u.test(character)) {
      flushLatin();
      count += 1;
    } else if (/^[\p{L}\p{N}_]$/u.test(character)) latinLength += 1;
    else flushLatin();
  }
  flushLatin();
  return count;
}

function estimateMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list.reduce((sum, message) => {
    const content = typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
    return sum + estimateTextTokens(`${message?.role || ''} ${content}`) + 4;
  }, 0);
}

function isDeepseekCompatible(provider, baseUrl) {
  const identity = `${provider || ''} ${baseUrl || ''}`.toLowerCase();
  return /deepseek|siliconflow/.test(identity);
}

function cacheCount(raw, deepseekCompatible) {
  const candidates = deepseekCompatible
    ? [
      ['prompt_cache_hit_tokens', ['prompt_cache_hit_tokens']],
      ['prompt_tokens_details.cached_tokens', ['prompt_tokens_details', 'cached_tokens']],
      ['cached_tokens', ['cached_tokens']],
      ['input_tokens_details.cached_tokens', ['input_tokens_details', 'cached_tokens']],
      ['cache_read_input_tokens', ['cache_read_input_tokens']],
      ['cachedContentTokenCount', ['cachedContentTokenCount']],
      ['usageMetadata.cachedContentTokenCount', ['usageMetadata', 'cachedContentTokenCount']]
    ]
    : [
      ['prompt_tokens_details.cached_tokens', ['prompt_tokens_details', 'cached_tokens']],
      ['input_tokens_details.cached_tokens', ['input_tokens_details', 'cached_tokens']],
      ['cached_tokens', ['cached_tokens']],
      ['cached_input_tokens', ['cached_input_tokens']],
      ['cache_read_input_tokens', ['cache_read_input_tokens']],
      ['prompt_cache_hit_tokens', ['prompt_cache_hit_tokens']],
      ['cachedContentTokenCount', ['cachedContentTokenCount']],
      ['usageMetadata.cachedContentTokenCount', ['usageMetadata', 'cachedContentTokenCount']]
    ];
  const found = candidates.filter(([, path]) => hasNumericAt(raw, path)).map(([field, path]) => ({ field, value: valueAt(raw, path) }));
  return { selected: found[0] || null, conflict: found.some((entry) => entry.value !== found[0]?.value), invalid: candidates.some(([, path]) => {
    let value = raw;
    for (const part of path) value = value?.[part];
    return value != null && (typeof value !== 'number' || !Number.isInteger(value) || value < 0);
  }) };
}

export function normalizeProviderUsage({ raw, model, provider, baseUrl, messages = [], completion = '', outputApplicable = true }) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const inputPaths = [
    ['prompt_tokens', ['prompt_tokens']], ['input_tokens', ['input_tokens']], ['promptTokenCount', ['promptTokenCount']],
    ['prompt_tokens', ['usageMetadata', 'promptTokenCount']], ['input_tokens', ['usageMetadata', 'input_tokens']]
  ];
  const outputPaths = [
    ['completion_tokens', ['completion_tokens']], ['output_tokens', ['output_tokens']], ['candidatesTokenCount', ['candidatesTokenCount']],
    ['completion_tokens', ['usageMetadata', 'candidatesTokenCount']], ['output_tokens', ['usageMetadata', 'output_tokens']]
  ];
  const reportedInput = inputPaths.find(([, path]) => hasNumericAt(source, path));
  const reportedOutput = outputApplicable ? outputPaths.find(([, path]) => hasNumericAt(source, path)) : null;
  const deepseekCompatible = isDeepseekCompatible(provider, baseUrl);
  const cache = cacheCount(source, deepseekCompatible);
  const cacheMiss = deepseekCompatible && hasNumericAt(source, ['prompt_cache_miss_tokens']) ? valueAt(source, ['prompt_cache_miss_tokens']) : null;
  const cachedTokens = cache.selected?.value ?? null;
  const cacheRead = valueAt(source, ['cache_read_input_tokens']) ?? 0;
  const cacheWrite = valueAt(source, ['cache_creation_input_tokens']) ?? valueAt(source, ['cache_write_input_tokens']) ?? 0;
  const anthropicUsage = source.input_tokens != null && (source.cache_read_input_tokens != null || source.cache_creation_input_tokens != null);
  const inputTokens = reportedInput ? valueAt(source, reportedInput[1]) + (anthropicUsage ? cacheRead + cacheWrite : 0) : cache.selected && cacheMiss != null ? cachedTokens + cacheMiss : estimateMessages(messages);
  const outputTokens = outputApplicable ? reportedOutput ? valueAt(source, reportedOutput[1]) : estimateTextTokens(completion) : null;
  const estimatedInput = !reportedInput && !(cache.selected && cacheMiss != null);
  const estimatedOutput = outputApplicable && !reportedOutput;
  const inputSource = reportedInput ? anthropicUsage ? 'api_derived' : 'api' : cache.selected && cacheMiss != null ? 'api_derived' : 'estimate';
  const outputSource = outputApplicable ? reportedOutput ? 'api' : 'estimate' : 'not_applicable';
  const inputExact = Boolean(reportedInput || (cache.selected && cacheMiss != null));
  const invalidCache = cache.invalid || (cachedTokens != null && inputExact && cachedTokens > inputTokens);
  const cacheHitAvailable = Boolean(cache.selected) && !invalidCache;
  const cacheRateAvailable = cacheHitAvailable && inputExact && inputTokens > 0;
  const reportedTotal = valueAt(source, ['total_tokens']) ?? valueAt(source, ['totalTokenCount']) ?? valueAt(source, ['usageMetadata', 'totalTokenCount']);
  const totalTokens = reportedTotal ?? (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : null);
  const estimated = estimatedInput || estimatedOutput;
  const reasoningTokens = valueAt(source, ['completion_tokens_details', 'reasoning_tokens']) ?? valueAt(source, ['output_tokens_details', 'reasoning_tokens']) ?? valueAt(source, ['reasoning_tokens']) ?? valueAt(source, ['usageMetadata', 'thoughtsTokenCount']);
  return {
    usage_version: 1,
    provider: String(provider || 'compatible'), model: String(model || ''),
    input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens,
    reasoning_tokens: reasoningTokens,
    visible_output_chars: outputApplicable ? Array.from(String(completion || '')).length : null,
    cached_tokens: cacheHitAvailable ? cachedTokens : null,
    cache_hit_available: cacheHitAvailable,
    cache_known_records: cacheHitAvailable ? 1 : 0,
    cache_unknown_records: cacheHitAvailable ? 0 : 1,
    cache_field: cacheHitAvailable ? cache.selected.field : '',
    cache_conflict: cache.conflict,
    cache_invalid: invalidCache,
    cache_rate_available: cacheRateAvailable,
    cache_hit_rate: cacheRateAvailable ? Number((cachedTokens / inputTokens).toFixed(6)) : null,
    cache_write_tokens: valueAt(source, ['cache_creation_input_tokens']) ?? valueAt(source, ['cache_write_input_tokens']) ?? null,
    input_source: inputSource, output_source: outputSource,
    estimated, settlement_status: estimated ? 'estimated' : 'reported'
  };
}

export function unsettledProviderUsage({ model, provider, messages = [], settlementStatus = 'unsettled' }) {
  return {
    usage_version: 1,
    provider: String(provider || 'compatible'), model: String(model || ''),
    input_tokens: estimateMessages(messages), output_tokens: null, total_tokens: null,
    cached_tokens: null, cache_hit_available: false, cache_known_records: 0, cache_unknown_records: 1,
    cache_field: '', cache_conflict: false, cache_invalid: false, cache_rate_available: false,
    cache_hit_rate: null, cache_write_tokens: null, input_source: 'estimate', output_source: 'unknown',
    estimated: true, settlement_status: settlementStatus
  };
}

export function mergeProviderUsage(usages = []) {
  const attempted = Array.isArray(usages) ? usages.length : 0;
  const rows = usages.filter((item) => item && typeof item === 'object');
  const sumIfComplete = (field) => rows.length && rows.every((item) => Number.isFinite(item[field]))
    && rows.length === attempted
    ? rows.reduce((sum, item) => sum + item[field], 0)
    : null;
  const cacheKnown = rows.reduce((sum, item) => sum + (Number(item.cache_known_records) || (item.cache_hit_available ? 1 : 0)), 0);
  const cacheUnknown = rows.reduce((sum, item) => sum + (Number(item.cache_unknown_records) || (item.cache_hit_available ? 0 : 1)), 0) + attempted - rows.length;
  const cacheValues = rows.filter((item) => item.cache_hit_available && Number.isFinite(item.cached_tokens));
  const cachedTokens = cacheValues.reduce((sum, item) => sum + item.cached_tokens, 0);
  const inputTokens = sumIfComplete('input_tokens');
  const cacheHitAvailable = cacheKnown > 0 && cacheUnknown === 0;
  const cacheRateAvailable = cacheHitAvailable && inputTokens > 0 && cachedTokens <= inputTokens;
  const models = [...new Set(rows.map((item) => item.model).filter(Boolean))];
  const providers = [...new Set(rows.map((item) => item.provider).filter(Boolean))];
  const durationValues = rows.map((item) => [item.duration_ms, item.provider_duration_ms]
    .find((value) => Number.isFinite(value) && value >= 0));
  const providerDurationMs = attempted > 0 && rows.length === attempted
    && durationValues.every((value) => Number.isFinite(value) && value >= 0)
    ? durationValues.reduce((sum, value) => sum + value, 0)
    : null;
  const callCount = Array.isArray(usages)
    ? usages.reduce((sum, item) => sum + (Number.isSafeInteger(item?.call_count) && item.call_count >= 0 ? item.call_count : 1), 0)
    : 0;
  return {
    usage_version: 1,
    provider: providers.length === 1 ? providers[0] : providers.length ? 'multiple' : 'compatible',
    model: models.length === 1 ? models[0] : models.length ? 'multiple' : '',
    input_tokens: inputTokens, output_tokens: sumIfComplete('output_tokens'), total_tokens: sumIfComplete('total_tokens'),
    ...(rows.some(item=>item.thinking_ignored===true)?{thinking_ignored:true}:{}),
    reasoning_tokens: sumIfComplete('reasoning_tokens'), visible_output_chars: sumIfComplete('visible_output_chars'),
    provider_duration_ms: providerDurationMs, call_count: callCount,
    cached_tokens: cacheKnown ? cachedTokens : null,
    cache_hit_available: cacheHitAvailable, cache_known_records: cacheKnown, cache_unknown_records: cacheUnknown,
    cache_field: [...new Set(cacheValues.map((item) => item.cache_field).filter(Boolean))].join(', '),
    cache_conflict: rows.some((item) => item.cache_conflict), cache_invalid: rows.some((item) => item.cache_invalid),
    cache_rate_available: cacheRateAvailable,
    cache_hit_rate: cacheRateAvailable ? Number((cachedTokens / inputTokens).toFixed(6)) : null,
    cache_write_tokens: rows.every((item) => Number.isFinite(item.cache_write_tokens)) ? rows.reduce((sum, item) => sum + item.cache_write_tokens, 0) : null,
    input_source: [...new Set(rows.map((item) => item.input_source).filter(Boolean))].join(', '),
    output_source: [...new Set(rows.map((item) => item.output_source).filter(Boolean))].join(', '),
    estimated: rows.some((item) => item.estimated),
    settlement_status: rows.every((item) => item.settlement_status === 'reported') ? 'reported' : rows.some((item) => item.settlement_status === 'unsettled') ? 'unsettled' : 'estimated'
  };
}
