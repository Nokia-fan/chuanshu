/**
 * Unified calculation and formatting for request elapsed durations.
 */

export function computeDurationMs(startedAt, finishedAt = null) {
  if (startedAt == null || startedAt === '') return null;
  const start = typeof startedAt === 'number' ? startedAt : Date.parse(String(startedAt));
  const end = finishedAt == null
    ? Date.now()
    : (typeof finishedAt === 'number' ? finishedAt : Date.parse(String(finishedAt)));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.max(0, Math.round(end - start));
}

export function formatDurationSeconds(durationMs, { prefix = '用时 ', fallback = '未记录' } = {}) {
  if (durationMs == null || durationMs === '') return `${prefix}${fallback}`;
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms < 0) return `${prefix}${fallback}`;
  const seconds = (ms / 1000).toFixed(1);
  return `${prefix}${seconds}秒`;
}
