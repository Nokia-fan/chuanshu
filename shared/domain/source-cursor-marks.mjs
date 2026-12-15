export function sourceCursorSegments(text, current = [], preview = [], model = []) {
  const points = Array.from(String(text || ''));
  const bounds = new Set([0, points.length]);
  const normalize = (ranges) => ranges.map((range) => ({ start: Math.max(0, Math.min(points.length, Number(range.start) || 0)), end: Math.max(0, Math.min(points.length, Number(range.end) || 0)) })).filter((range) => range.end > range.start);
  const active = normalize(current), future = normalize(preview), supplied = normalize(model);
  for (const range of [...active, ...future, ...supplied]) { bounds.add(range.start); bounds.add(range.end); }
  const edges = [...bounds].sort((a, b) => a - b);
  return edges.slice(0, -1).map((start, index) => {
    const end = edges[index + 1];
    const covers = range => start >= range.start && end <= range.end;
    return { start, end, text: points.slice(start, end).join(''), kind: active.some(covers) ? 'current' : supplied.some(covers) ? 'model' : future.some(covers) ? 'preview' : 'plain' };
  });
}
