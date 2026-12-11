import { createServer } from 'node:http';

const mode = process.argv[2] || '503';
const port = Number.parseInt(process.argv[3] || '4189', 10);
if (!['503', 'timeout'].includes(mode)) throw new Error('Mode must be 503 or timeout.');
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Port must be a valid TCP port.');

const server = createServer((request, response) => {
  const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
  request.resume();
  if (request.method === 'GET' && pathname === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'fixture-failure', object: 'model' }] }));
    return;
  }
  if (request.method !== 'POST' || pathname !== '/v1/chat/completions') {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Fixture route not found.' } }));
    return;
  }
  if (mode === 'timeout') return;
  response.writeHead(503, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: { message: 'Controlled provider fixture failure.' } }));
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`OpenAI-compatible failure fixture listening on 127.0.0.1:${port} (${mode}).\n`);
});
process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
