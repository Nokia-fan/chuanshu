import os from 'node:os';
import path from 'node:path';
import { mkdirSync, chmodSync } from 'node:fs';

const dataDir = path.resolve(process.env.CHUANSHU_WEB_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'chuanshu-web'));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
chmodSync(dataDir, 0o700);

export const config = Object.freeze({
  host: process.env.CHUANSHU_WEB_HOST || '127.0.0.1',
  port: Number.parseInt(process.env.CHUANSHU_WEB_PORT || '4177', 10),
  dataDir,
  databasePath: path.join(dataDir, 'chuanshu.sqlite'),
  blobDir: path.join(dataDir, 'blobs'),
  tempDir: path.join(dataDir, 'tmp'),
  secretKeyPath: path.join(dataDir, 'secret.key'),
  publicDir: new URL('../public/', import.meta.url),
  publicOrigin: process.env.CHUANSHU_WEB_PUBLIC_ORIGIN || '',
  trustedProxy: process.env.CHUANSHU_WEB_TRUSTED_PROXY === '1',
  secureCookies: process.env.CHUANSHU_WEB_SECURE_COOKIES === '1',
  maxJsonBytes: 4 * 1024 * 1024,
  maxDocumentBytes: 256 * 1024 * 1024,
  maxBundleBytes: Number.parseInt(process.env.CHUANSHU_WEB_MAX_BUNDLE_BYTES || String(1024 * 1024 * 1024), 10),
  maxBundleManifestBytes: 64 * 1024 * 1024,
  maxUrlRedirects: 5,
  urlTimeoutMs: 45000
});
