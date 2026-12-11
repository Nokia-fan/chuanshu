import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BundleFormatError,
  createBundleManifest,
  createJsonBundleFile,
  redactSensitiveFields,
  validateArchiveLimits,
  validateBundleManifest,
  validateBundlePath,
  verifyBundleFiles
} from '../../shared/domain/bundle-format.mjs';

const source = { application: 'chuanshu-web', version: '0.1.0', codec: 'web-schema-v1' };
const recovery = { complete: true, capabilities: ['stories', 'source'], unavailable: [] };

function makeManifest(files, overrides = {}) {
  return createBundleManifest({ source, files, recoverability: recovery, ...overrides });
}

test('creates manifest with UTF-8 byte counts and SHA-256, then verifies members', () => {
  const files = [
    { path: 'data/workspaces.json', bytes: Buffer.from('{"name":"书"}', 'utf8') },
    { path: 'media/cover.bin', bytes: Uint8Array.from([0, 1, 255]) }
  ];
  const manifest = makeManifest(files, { objectCounts: { workspaces: 1, sessions: 0 } });

  assert.equal(manifest.format, 'chuanshu-web-bundle-v1');
  assert.equal(manifest.totals.entryCount, 2);
  assert.equal(manifest.totals.totalBytes, Buffer.byteLength('{"name":"书"}', 'utf8') + 3);
  assert.equal(manifest.exclusions.secrets, true);
  assert.equal(validateBundleManifest(manifest).valid, true);
  assert.equal(verifyBundleFiles(manifest, files).checked.length, 2);
});

test('rejects path traversal, absolute paths, Windows paths, and encoded traversal', () => {
  for (const path of ['../secret', 'data/../../secret', '/etc/passwd', 'C:/secret', 'C:secret', 'a\\..\\secret', 'data/%2e%2e/secret', 'data//file']) {
    assert.throws(() => validateBundlePath(path), (error) => error instanceof BundleFormatError && ['unsafe_path', 'invalid_path'].includes(error.code), path);
  }
});

test('rejects duplicate paths including case and Unicode normalization collisions', () => {
  assert.throws(
    () => makeManifest([{ path: 'Data/a.json', bytes: '1' }, { path: 'data/A.json', bytes: '2' }]),
    (error) => error.code === 'duplicate_path'
  );
  assert.throws(
    () => makeManifest([{ path: 'media/é.png', bytes: '1' }, { path: 'media/e\u0301.png', bytes: '2' }]),
    (error) => error.code === 'duplicate_path'
  );
});

test('rejects symlink members and manifest entries marked as symlinks', () => {
  assert.throws(
    () => makeManifest([{ path: 'link', bytes: 'target', fileType: 'symlink' }]),
    (error) => error.code === 'symlink_rejected'
  );
  const manifest = makeManifest([{ path: 'data/a', bytes: 'a' }]);
  manifest.entries[0].unixMode = 0o120777;
  assert.throws(() => validateBundleManifest(manifest), (error) => error.code === 'symlink_rejected');
});

test('enforces member count and aggregate uncompressed byte limits', () => {
  assert.throws(
    () => makeManifest([{ path: 'a', bytes: '12' }, { path: 'b', bytes: '3' }], { limits: { maxTotalBytes: 2 } }),
    (error) => error.code === 'total_size_limit_exceeded'
  );
  assert.throws(
    () => makeManifest([{ path: 'a', bytes: '' }, { path: 'b', bytes: '' }], { limits: { maxEntries: 1 } }),
    (error) => error.code === 'entry_limit_exceeded'
  );
});

test('verification rejects missing, extra, size-mismatched, and hash-mismatched files', () => {
  const files = [{ path: 'data/a', bytes: 'original' }];
  const manifest = makeManifest(files);
  assert.throws(() => verifyBundleFiles(manifest, []), (error) => error.code === 'entry_count_mismatch');
  assert.throws(() => verifyBundleFiles(manifest, [...files, { path: 'extra', bytes: '' }]), (error) => error.code === 'entry_count_mismatch');
  assert.throws(() => verifyBundleFiles(manifest, [{ path: 'data/a', bytes: 'short' }]), (error) => error.code === 'byte_length_mismatch');
  assert.throws(() => verifyBundleFiles(manifest, [{ path: 'data/a', bytes: 'modified' }]), (error) => error.code === 'hash_mismatch');
});

test('redacts credential fields before JSON serialization and records only field paths', () => {
  const input = {
    connections: [{ id: 'c1', api_key: 'must-not-export', base_url: 'https://example.invalid/v1', secret_ref: 'opaque-ref' }],
    connection_secrets: [{ ciphertext: 'ciphertext', iv: 'nonce', auth_tag: 'tag' }],
    story: { prompt: 'Keep this text', providerOptions: { custom_token: 'also secret' } }
  };
  const file = createJsonBundleFile('connections/data.json', input, {
    sensitiveKeys: ['custom_token', ...[
      'api_key', 'secret_ref', 'ciphertext', 'iv', 'auth_tag'
    ]]
  });
  const encoded = file.bytes.toString('utf8');
  assert.equal(encoded.includes('must-not-export'), false);
  assert.equal(encoded.includes('opaque-ref'), false);
  assert.equal(encoded.includes('ciphertext'), false);
  assert.match(encoded, /Keep this text/);
  assert.deepEqual(file.removedSensitiveFields.slice().sort(), [
    '/connections/0/api_key', '/connections/0/secret_ref', '/connection_secrets/0/ciphertext',
    '/connection_secrets/0/iv', '/connection_secrets/0/auth_tag', '/story/providerOptions/custom_token'
  ].sort());
  const manifest = makeManifest([file]);
  assert.equal(manifest.exclusions.secrets, true);
  assert.deepEqual(manifest.exclusions.sensitiveFields, file.removedSensitiveFields.slice().sort());
});

test('supports exact-path redaction for ambiguous legacy field names without deleting unrelated keys', () => {
  const result = redactSensitiveFields({ key: 'credential', logical_key: 'character', nested: { key: 'also credential' } }, {
    sensitivePaths: ['/key', '/nested/key']
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), { logical_key: 'character', nested: {} });
  assert.deepEqual(result.removedSensitiveFields, ['/key', '/nested/key']);
});

test('requires explicit secret exclusion declaration and enforces archive expansion limits', () => {
  const manifest = makeManifest([{ path: 'a', bytes: '' }]);
  manifest.exclusions.secrets = false;
  assert.throws(() => validateBundleManifest(manifest), (error) => error.code === 'secrets_not_excluded');
  assert.equal(validateArchiveLimits({ compressedBytes: 100, uncompressedBytes: 1000, entryCount: 2 }).valid, true);
  assert.throws(
    () => validateArchiveLimits({ compressedBytes: 1, uncompressedBytes: 101, entryCount: 2 }, { maxCompressionRatio: 100 }),
    (error) => error.code === 'compression_ratio_exceeded'
  );
  assert.throws(
    () => validateArchiveLimits({ compressedBytes: 10, uncompressedBytes: 10, entryCount: 2 }, { maxEntries: 1 }),
    (error) => error.code === 'entry_limit_exceeded'
  );
});
