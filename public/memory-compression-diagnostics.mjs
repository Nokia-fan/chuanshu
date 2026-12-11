const memoryText = (entry) => typeof entry === 'string'
  ? entry
  : typeof entry?.text === 'string' ? entry.text
    : typeof entry?.content === 'string' ? entry.content
      : typeof entry?.summary === 'string' ? entry.summary
        : '';
const codepointLength = (value) => Array.from(String(value || '')).length;

export function formatAutoMemoryTailThreshold(tailChars, triggerChars, enabled = true) {
  const tail = Number.isSafeInteger(Number(tailChars)) ? Math.max(0, Number(tailChars)) : 0;
  const trigger = Number.isSafeInteger(Number(triggerChars)) && Number(triggerChars) > 0 ? Number(triggerChars) : 0;
  return `${tail} / ${trigger || '未设置'} 字${enabled && trigger > 0 && tail >= trigger ? '（已达触发量）' : ''}`;
}

export function diagnoseMemoryCompressionScope({ entries = [], saved = null, check = null, config = {} } = {}) {
  const sourceEntries = Array.isArray(entries) ? entries : [];
  const rawChars = sourceEntries.reduce((sum, entry) => sum + codepointLength(memoryText(entry)), 0);
  const sourceCount = Number.isSafeInteger(saved?.source_count) ? Math.max(0, Math.min(sourceEntries.length, saved.source_count)) : 0;
  const hasSummary = typeof saved?.source_hash === 'string' && Array.isArray(saved?.summary) && saved.summary.length > 0;
  const prefixMatches = hasSummary && check?.prefixMatches === true;
  const coveredCount = prefixMatches ? sourceCount : 0;
  const coveredChars = prefixMatches
    ? sourceEntries.slice(0, sourceCount).reduce((sum, entry) => sum + codepointLength(memoryText(entry)), 0)
    : 0;
  const summaryChars = hasSummary ? saved.summary.reduce((sum, text) => sum + codepointLength(text), 0) : 0;
  const tail = prefixMatches ? sourceEntries.slice(sourceCount) : sourceEntries;
  const tailChars = tail.reduce((sum, entry) => sum + codepointLength(memoryText(entry)), 0);
  const configTrigger = Number(config.trigger_chars);
  return {
    rawCount: sourceEntries.length,
    rawChars,
    hasSummary,
    sourceCount,
    summaryChars,
    coveredCount,
    coveredChars,
    tailCount: tail.length,
    tailChars,
    prefixState: !hasSummary ? 'none' : !check ? 'checking' : check.prefixMatches === true ? 'matched' : check.prefixMatches === false ? 'changed' : 'unknown',
    autoEnabled: config.enabled !== false,
    autoTrigger: Number.isSafeInteger(configTrigger) && configTrigger > 0 ? configTrigger : 0,
  };
}
