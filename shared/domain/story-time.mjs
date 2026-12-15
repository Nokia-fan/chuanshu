import { getCalendarInfo, parseTimestamp } from './world-runtime.mjs';

export function advanceWorldTime(value, elapsedMinutes) {
  const current = String(value || '').trim();
  if (!current) return '';
  const timestamp = parseTimestamp(current);
  if (!Number.isFinite(timestamp)) return current;
  return new Date(timestamp + (Number(elapsedMinutes) || 0) * 60000).toISOString();
}

export function formatStoryTime(value, calendar = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  try {
    const info = calendar?.enabled === false ? { valid: false } : getCalendarInfo(text, calendar);
    if (info.valid) return `${info.year}年${info.month}月${info.date}日 · ${info.dayName} · ${info.clock} · ${info.slotName}${info.holidayName ? ` (${info.holidayName})` : ''}`;
  } catch {}
  return text;
}

export function formatWorldStoryTime(world = {}) {
  const calendar = world.calendar || {};
  const elapsed = Number(world.elapsed_minutes);
  const validElapsed = Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : 0;
  const initialTime = typeof world.initialTime === 'string' ? world.initialTime.trim() : '';
  const time = typeof world.time === 'string' ? world.time.trim() : '';
  const effectiveTime = time || (initialTime ? advanceWorldTime(initialTime, validElapsed) : '');
  if (effectiveTime) {
    const formatted = formatStoryTime(effectiveTime, calendar);
    if (formatted) return formatted;
  }
  const timeNote = typeof world.timeNote === 'string' ? world.timeNote.trim() : '';
  if (validElapsed > 0) {
    const relativeDay = Math.floor(validElapsed / 1440) + 1;
    if (timeNote) return `${timeNote} · 累计 ${validElapsed} 分钟`;
    if (relativeDay > 1) return `第 ${relativeDay} 天 · 累计 ${validElapsed} 分钟`;
    return `累计 ${validElapsed} 分钟`;
  }
  return timeNote || '故事开始';
}

export function snapshotStoryTime(world = {}) {
  const time = typeof world.time === 'string' ? world.time : '';
  const initialTime = typeof world.initialTime === 'string' ? world.initialTime : '';
  const timeNote = typeof world.timeNote === 'string' ? world.timeNote : '';
  const elapsed = Number(world.elapsed_minutes);
  const validElapsed = Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : 0;
  const effectiveTime = time || (initialTime ? advanceWorldTime(initialTime, validElapsed) : '');
  const label = formatWorldStoryTime(world);
  return {
    time: effectiveTime,
    time_note: timeNote,
    elapsed_minutes: validElapsed,
    label
  };
}

export function storyMessageTimeLabel(message = {}) {
  const snapshot = message.story_time;
  if (!snapshot || typeof snapshot !== 'object') return '故事时间未记录';
  const label = typeof snapshot.label === 'string' && snapshot.label.trim()
    ? snapshot.label : formatStoryTime(snapshot.time) || snapshot.time_note || '故事时间未设定';
  const elapsed = Number(snapshot.elapsed_minutes);
  if (label.includes('累计')) {
    return `故事时间：${label}`;
  }
  return `故事时间：${label}${Number.isSafeInteger(elapsed) && elapsed >= 0 ? ` · 累计 ${elapsed} 分钟` : ''}`;
}
