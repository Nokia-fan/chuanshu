const maxLength = 500;

export function excerptKey(workspace, book) {
  return 'cs-excerpts-v1:' + JSON.stringify([workspace, book]);
}

function validExcerpt(item) {
  return item && typeof item.chapterId === 'string' && item.chapterId &&
    typeof item.revision === 'string' && item.revision && typeof item.title === 'string' &&
    Number.isSafeInteger(item.start) && item.start >= 0 &&
    typeof item.quote === 'string' && item.quote.trim() && Array.from(item.quote).length <= maxLength;
}

export function readExcerpts(key) {
  try {
    const items = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(items) && items.every(validExcerpt)) return items;
  } catch {}
  throw new Error('无法读取本地摘录，请检查浏览器存储设置和数据。');
}

export function updateExcerpts(key, item, remove = false) {
  const items = readExcerpts(key);
  const others = items.filter(row => row.chapterId !== item.chapterId || row.revision !== item.revision ||
    row.start !== item.start || row.quote !== item.quote);
  if (!remove) {
    if (!validExcerpt(item)) throw new Error('请选择有效的原文片段。');
    if (others.length !== items.length) return false;
    others.unshift(item);
  }
  try {
    if (others.length) localStorage.setItem(key, JSON.stringify(others));
    else localStorage.removeItem(key);
  } catch {
    throw new Error('未能更新摘录，请检查浏览器存储权限和剩余空间。');
  }
  return true;
}

// Reader paragraphs contain a single text node. DOM offsets use UTF-16, chapter offsets use code points.
function boundary(article, element, index, end) {
  if (element === article) {
    element = article.children[index - Number(end)];
    index = Number(end);
  }
  const text = element?.nodeType === 3 ? element : element?.firstChild;
  if (!text || text.parentNode.parentNode !== article) return null;
  const units = element === text ? index : index ? text.length : 0;
  return Number(text.parentNode.dataset.offset) + Array.from(text.data.slice(0, units)).length;
}

export function selectedPassage(article, range, raw, base) {
  if (!range || range.collapsed || !article.contains(range.commonAncestorContainer)) return null;
  const start = boundary(article, range.startContainer, range.startOffset, false);
  const end = boundary(article, range.endContainer, range.endOffset, true);
  if (start == null || end == null || end <= start) return null;
  const selection = Array.from(raw).slice(start, end).join('');
  const quote = selection.trim();
  if (!quote) return null;
  if (Array.from(quote).length > maxLength) throw new Error('一次最多摘录 500 字，请缩小选区。');
  return { start: base + start + selection.length - selection.trimStart().length, quote };
}

export function matchesExcerpt(item, page) {
  const offset = item.start - page.start;
  return page.chapter_id === item.chapterId && page.source_revision === item.revision && offset >= 0 &&
    Array.from(page.text).slice(offset, offset + Array.from(item.quote).length).join('') === item.quote;
}

export function selectExcerpt(article, item, base) {
  const range = document.createRange();
  const start = item.start - base;
  const end = start + Array.from(item.quote).length;
  for (const p of article.children) {
    const from = Number(p.dataset.offset);
    const points = Array.from(p.textContent);
    const to = from + points.length;
    if (from <= start && start < to) range.setStart(p.firstChild, points.slice(0, start - from).join('').length);
    if (from < end && end <= to) {
      range.setEnd(p.firstChild, points.slice(0, end - from).join('').length);
      article.focus({ preventScroll: true });
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
  }
}
