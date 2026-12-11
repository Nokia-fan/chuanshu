const ADAPTERS = new Set(['thinking', 'deepseek', 'enable_thinking', 'reasoning_effort', 'none']);
const REASONING_EFFORTS = new Set(['low', 'medium', 'high']);
const DEEPSEEK_EFFORTS = new Set(['low', 'high', 'max']);

function shouldConfigureThinking({ enableThinking, reasoningEffort, jsonOutput }) {
  return enableThinking === true || enableThinking === false || reasoningEffort === 'none'
    || (enableThinking == null && typeof reasoningEffort === 'string' && reasoningEffort !== 'auto')
    || (enableThinking == null && jsonOutput);
}

function isThinkingEnabled({ enableThinking, reasoningEffort }) {
  return enableThinking === true || (enableThinking == null && typeof reasoningEffort === 'string' && reasoningEffort !== 'none' && reasoningEffort !== 'auto');
}

function resolveThinkingBudget(thinkingBudget, reasoningEffort) {
  return Number.isInteger(Number(thinkingBudget)) && Number(thinkingBudget) >= 1024
    ? Number(thinkingBudget)
    : (reasoningEffort === 'high' ? 4096 : reasoningEffort === 'low' ? 1024 : 2048);
}

function buildLegacyThinkingOptions({ enableThinking, reasoningEffort, thinkingBudget, jsonOutput }) {
  const enabled = isThinkingEnabled({ enableThinking, reasoningEffort });
  if (enabled) {
    const options = {};
    if (reasoningEffort && REASONING_EFFORTS.has(reasoningEffort)) options.reasoning_effort = reasoningEffort;
    options.enable_thinking = true;
    const budget = resolveThinkingBudget(thinkingBudget, reasoningEffort);
    options.thinking = { type: 'enabled', budget_tokens: budget };
    options.max_thinking_tokens = budget;
    return options;
  }
  if (enableThinking === false || reasoningEffort === 'none' || (enableThinking == null && jsonOutput)) {
    return {
      enable_thinking: false,
      thinking: { type: 'disabled' },
      reasoning_effort: 'none'
    };
  }
  return {};
}

export function buildThinkingOptions({
  adapter = null,
  enableThinking = null,
  reasoningEffort = null,
  thinkingBudget = null,
  jsonOutput = false
} = {}) {
  if (adapter == null || adapter === 'legacy') return buildLegacyThinkingOptions({ enableThinking, reasoningEffort, thinkingBudget, jsonOutput });
  if (!ADAPTERS.has(adapter)) throw new TypeError(`Unsupported thinking adapter: ${String(adapter)}.`);

  if (!shouldConfigureThinking({ enableThinking, reasoningEffort, jsonOutput })) return {};
  const enabled = isThinkingEnabled({ enableThinking, reasoningEffort });
  if (adapter === 'none') return {};
  if (adapter === 'thinking') return { thinking: { type: enabled ? 'enabled' : 'disabled' } };
  if (adapter === 'deepseek') {
    const options = { thinking: { type: enabled ? 'enabled' : 'disabled' } };
    if (enabled && DEEPSEEK_EFFORTS.has(reasoningEffort)) options.reasoning_effort = reasoningEffort;
    else if (enabled && reasoningEffort === 'medium') options.reasoning_effort = 'high';
    return options;
  }
  if (adapter === 'enable_thinking') {
    const options = { enable_thinking: enabled };
    if (enabled) options.thinking_budget = resolveThinkingBudget(thinkingBudget, reasoningEffort);
    return options;
  }

  if (!enabled) return { reasoning_effort: 'none' };
  return { reasoning_effort: REASONING_EFFORTS.has(reasoningEffort) ? reasoningEffort : 'high' };
}
