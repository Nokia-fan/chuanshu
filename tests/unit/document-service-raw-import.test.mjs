import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { DocumentService } from '../../server/services/document-service.mjs';

test('raw import continues to reject empty and whitespace-only files', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-service-import-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const service = new DocumentService({
    db: { get: async () => ({ id: 'workspace' }) },
    blobs: {},
    tempDir
  });

  for (const content of ['', ' \r\n\t']) {
    const request = Readable.from([Buffer.from(content)]);
    request.headers = { 'content-type': 'text/plain' };
    await assert.rejects(
      () => service.importRaw('owner', 'workspace', request, 'empty.txt'),
      (error) => error.status === 422 && error.code === 'document_has_no_text'
    );
  }
});
