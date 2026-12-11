export function sendJson(response, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders
  });
  response.end(body);
}

export function sendEmpty(response, status, extraHeaders = {}) {
  response.writeHead(status, { 'cache-control': 'no-store', ...extraHeaders });
  response.end();
}

export async function readJson(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('请求内容超过限制。'), { status: 413, code: 'request_too_large' });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('请求不是有效 JSON。'), { status: 400, code: 'invalid_json' }); }
}

export async function readBytes(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      chunks.length = 0;
      throw Object.assign(new Error('请求内容超过限制。'), { status: 413, code: 'request_too_large' });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function sendBytes(response, status, bytes, contentType, filename) {
  const headers = {
    'content-type': contentType,
    'content-length': bytes.byteLength,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  };
  if (filename) headers['content-disposition'] = `attachment; filename="${filename}"`;
  response.writeHead(status, headers);
  response.end(bytes);
}
