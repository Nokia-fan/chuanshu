import { parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

function decodeWith(label, bytes) {
  try { return new TextDecoder(label, { fatal: true }).decode(bytes); }
  catch { throw Object.assign(new Error('文档包含与声明编码不匹配的无效字节。'), { code: 'invalid_encoding' }); }
}

function decode(bytes, contentType) {
  let encoding = '';
  let text;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    encoding = 'utf-8-bom';
    text = decodeWith('utf-8', bytes.subarray(3));
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'utf-16le';
    text = decodeWith('utf-16le', bytes.subarray(2));
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = 'utf-16be';
    text = decodeWith('utf-16be', bytes.subarray(2));
  } else {
    const declared = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType)?.[1]?.toLowerCase() || '';
    if (/^(gbk|gb2312|gb18030|cp936)$/i.test(declared)) {
      encoding = declared;
      try { text = decodeWith('gbk', bytes); }
      catch { throw Object.assign(new Error('文件编码声明为 GBK，但包含无效字节。'), { code: 'invalid_encoding' }); }
    } else {
      try {
        text = decodeWith('utf-8', bytes);
        encoding = 'utf-8';
      } catch {
        try {
          text = decodeWith('gbk', bytes);
          encoding = 'gbk';
        } catch {
          throw Object.assign(new Error('无法识别文档编码；请转换为 UTF-8 或有效 GBK 后重试。'), { code: 'invalid_encoding' });
        }
      }
    }
  }
  if (text.includes('\u0000')) throw Object.assign(new Error('文件内容似乎是二进制格式。'), { code: 'binary_file' });
  return { text, encoding };
}

function decodeEntities(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|nbsp|amp|lt|gt|quot|apos|#39);/gi, (whole, entity) => {
    const key = entity.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos' || key === '#39') return "'";
    if (key === 'nbsp') return ' ';
    const code = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number.parseInt(key.slice(1), 10);
    try { return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole; } catch { return whole; }
  });
}

function htmlToText(html) {
  let clean = html;
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(clean)?.[1] || '';
  for (const tag of ['script', 'style', 'noscript', 'head', 'svg', 'iframe', 'object', 'template']) {
    clean = clean.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '');
  }
  clean = clean.replace(/<\/?(?:br|p|div|section|article|h[1-6]|li|tr|blockquote|pre|main|header|footer|ul|ol)\b[^>]*>/gi, '\n');
  clean = clean.replace(/<[^>]*>/g, '');
  clean = decodeEntities(clean).replace(/\r\n?/g, '\n');
  return { text: clean.split('\n').map((line) => line.trim()).join('\n'), title: decodeEntities(title.replace(/<[^>]*>/g, '')).trim() };
}

import { sliceDocumentChapters } from '../services/document-chapter-migration.mjs';

try {
  const bytes = await readFile(workerData.path);
  const { text: decoded, encoding } = decode(bytes, workerData.contentType || '');
  const mimeType = workerData.contentType?.split(';')[0].trim()
    || (workerData.filename?.toLowerCase().match(/\.(html?|xhtml)$/) ? 'text/html' : 'text/plain');
  const html = /html/i.test(mimeType) || /\.html?$/i.test(workerData.filename || '');
  const extracted = html ? htmlToText(decoded) : { text: decoded, title: '' };
  const normalized = extracted.text.replace(/\r\n?/g, '\n');
  const chapters = sliceDocumentChapters(normalized);
  const bodyHash = createHash('sha256').update(normalized).digest('hex');
  parentPort.postMessage({ ok: true, encoding, mime_type: html ? 'text/html' : mimeType.split(';')[0], title: extracted.title, chapters, normalized, content_hash: bodyHash, byte_hash: createHash('sha256').update(bytes).digest('hex') });
} catch (error) {
  parentPort.postMessage({ ok: false, error: { code: error.code || 'decode_failed', message: error.message } });
}
