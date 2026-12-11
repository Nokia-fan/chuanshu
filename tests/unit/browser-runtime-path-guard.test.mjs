import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { isWithinDirectory, safeTemporaryRoot } from '../browser/fixtures/browser-runtime.mjs';

test('isWithinDirectory helper checks directory boundaries correctly', () => {
  const root = '/tmp/chuanshu-root';
  // Same directory
  assert.equal(isWithinDirectory(root, '/tmp/chuanshu-root'), true);
  // Real child directory
  assert.equal(isWithinDirectory(root, '/tmp/chuanshu-root/child'), true);
  assert.equal(isWithinDirectory(root, '/tmp/chuanshu-root/child/grandchild'), true);

  // Escaping with ..
  assert.equal(isWithinDirectory(root, '/tmp/chuanshu-root/../escape'), false);
  assert.equal(isWithinDirectory(root, '/tmp/escape'), false);

  // Scratch evil (prefix match trick)
  const scratchRoot = path.join(os.homedir(), '.hermes/cache/scratch');
  assert.equal(isWithinDirectory(scratchRoot, `${scratchRoot}-evil`), false);

  // Absolute unrelated
  assert.equal(isWithinDirectory(root, '/etc/passwd'), false);
  assert.equal(isWithinDirectory(root, '/var/log'), false);
});

test('safeTemporaryRoot enforces root safely', () => {
  assert.doesNotThrow(() => safeTemporaryRoot('/tmp'));
  assert.doesNotThrow(() => safeTemporaryRoot('/tmp/sub'));
  assert.doesNotThrow(() => safeTemporaryRoot(path.join(os.homedir(), '.hermes/cache/scratch')));
  assert.doesNotThrow(() => safeTemporaryRoot(path.join(os.homedir(), '.hermes/cache/scratch/sub')));

  assert.throws(() => safeTemporaryRoot('/tmp-evil'));
  assert.throws(() => safeTemporaryRoot(`${path.join(os.homedir(), '.hermes/cache/scratch')}-evil`));
  assert.throws(() => safeTemporaryRoot('/etc'));
});

test('the platform temp folder remains isolated across drives', () => {
  if (/^(tmp|temp|t)$/i.test(path.basename(os.tmpdir()))) assert.equal(safeTemporaryRoot(os.tmpdir()), path.resolve(os.tmpdir()));
  assert.throws(() => safeTemporaryRoot('/unrelated-user-data'));
});
