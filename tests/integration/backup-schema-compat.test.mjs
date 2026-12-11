import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../server.mjs';
import { createBundleManifest, createJsonBundleFile } from '../../shared/domain/bundle-format.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { WEB_SCHEMA_VERSION } from '../../shared/schema/versions.mjs';

const CONTAINER_MAGIC = Buffer.from('CHUANSHU-WEB-BUNDLE\n', 'ascii');
const CONTAINER_VERSION = 'chuanshu-web-container-v1';
const DATA_FORMAT = 'chuanshu-web-data-v1';
const TABLE_INTRODUCED_VERSION = Object.freeze({
  authoring_command_receipts: 2,
  story_lifecycle_receipts: 2,
  artifact_alias_lifecycle_receipts: 3,
  template_lifecycle_receipts: 3,
  assistant_responses: 4,
  assistant_operations: 4,
  checkpoint_create_receipts: 5,
  checkpoint_operation_receipts: 7,
  checkpoint_provenance: 9,
  story_turn_undo_receipts: 10
});

function runtimeConfig(dataDir) {
  return {
    host: '127.0.0.1', port: 0, dataDir,
    databasePath: path.join(dataDir, 'db.sqlite'),
    blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
    secretKeyPath: path.join(dataDir, 'secret.key'),
    publicOrigin: '', trustedProxy: false, secureCookies: false,
    maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
    maxBundleBytes: 8 * 1024 * 1024, maxBundleManifestBytes: 1024 * 1024,
    maxUrlRedirects: 2, urlTimeoutMs: 3000
  };
}

async function start(dataDir) {
  const runtime = await createRuntime(runtimeConfig(dataDir));
  runtime.server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    runtime.server.once('listening', resolve);
    runtime.server.once('error', reject);
  });
  return runtime;
}

async function stop(runtime) {
  if (!runtime) return;
  if (runtime.server.listening) await new Promise((resolve) => runtime.server.close(resolve));
  await runtime.db.checkpoint().catch(() => {});
  await runtime.db.close().catch(() => {});
}

async function jsonCall(base, route, { method = 'GET', body } = {}) {
  const headers = { origin: base };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${route}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, payload: await response.json().catch(() => null) };
}

function unpackBundle(bytes) {
  assert.ok(bytes.subarray(0, CONTAINER_MAGIC.length).equals(CONTAINER_MAGIC));
  const headerLength = bytes.readUInt32BE(CONTAINER_MAGIC.length);
  const bodyStart = CONTAINER_MAGIC.length + 4 + headerLength;
  const header = JSON.parse(bytes.subarray(CONTAINER_MAGIC.length + 4, bodyStart).toString('utf8'));
  const files = new Map();
  let offset = bodyStart;
  for (const entry of header.manifest.entries) {
    const end = offset + entry.byteLength;
    files.set(entry.path, bytes.subarray(offset, end));
    offset = end;
  }
  return { header, files };
}

function packRecords(data, sourceManifest) {
  const file = createJsonBundleFile('data/records.json', data);
  const objectCounts = Object.fromEntries(Object.entries(data.tables).map(([name, rows]) => [name, rows.length]));
  objectCounts.blobs = 0;
  const manifest = createBundleManifest({
    source: sourceManifest.source,
    files: [file],
    objectCounts,
    dependencies: sourceManifest.dependencies,
    recoverability: sourceManifest.recoverability,
    sensitiveFieldsExcluded: sourceManifest.exclusions.sensitiveFields,
    createdAt: sourceManifest.createdAt
  });
  const header = Buffer.from(canonicalJson({ container: CONTAINER_VERSION, manifest }), 'utf8');
  const headerLength = Buffer.allocUnsafe(4);
  headerLength.writeUInt32BE(header.length);
  return Buffer.concat([CONTAINER_MAGIC, headerLength, header, file.bytes]);
}

test('schema 10 preserves undo receipts and accepts historical table sets for schemas 1 through 9', async (t) => {
  assert.equal(WEB_SCHEMA_VERSION, 10);
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-backup-v10-source-'));
  const targetDir = await mkdtemp(path.join(os.tmpdir(), 'chuanshu-backup-v10-target-'));
  let source;
  let target;
  t.after(async () => {
    await stop(source);
    await stop(target);
    await rm(sourceDir, { recursive: true, force: true });
    await rm(targetDir, { recursive: true, force: true });
  });

  source = await start(sourceDir);
  target = await start(targetDir);
  const sourceBase = `http://127.0.0.1:${source.server.address().port}`;
  const workspace = await jsonCall(sourceBase, '/api/v1/workspaces', {
    method: 'POST', body: { name: 'synthetic backup schema compatibility' }
  });
  assert.equal(workspace.response.status, 201, JSON.stringify(workspace.payload));
  const upload = await fetch(`${sourceBase}/api/v1/documents/imports`, {
    method: 'POST',
    headers: {
      origin: sourceBase,
      'content-type': 'text/markdown; charset=utf-8',
      'x-workspace-id': workspace.payload.id,
      'x-file-name': 'story.md',
      'x-title': 'Synthetic backup story',
      'x-content-sha256': 'skip'
    },
    body: Buffer.from('# Chapter\n\nSynthetic original.\n')
  });
  assert.equal(upload.status, 201, await upload.clone().text());
  const imported = await upload.json();
  const document = imported.document || imported;
  const created = await jsonCall(sourceBase, '/api/v1/stories', {
    method: 'POST', body: {
      workspace_id: workspace.payload.id,
      document_id: document.id,
      start_chapter_index: 0,
      characters: [{
        id: 'backup-char-a', name: 'A',
        fixed: { name: 'A', gender: '', age: '20', appearance: '', description: '' },
        variable: { clothing: {}, attitude: '', relationship: { affection: 0, trust: 0, familiarity: 0 }, memories: [] },
        temporary: { behavior: 'standing', expression: 'calm', psychology: 'thinking' }
      }]
    }
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.payload));

  const storyId = created.payload.id;
  const initial = await source.stories.get(source.ownerId, storyId);
  const baseRevision = await source.db.get(
    'SELECT id FROM session_revisions WHERE session_id=? AND revision=?',
    [storyId, initial.revision]
  );
  const turnRevisionId = 'backup-synthetic-turn-revision';
  const state = structuredClone(initial.state);
  state.revision = initial.revision + 1;
  state.branch_id = initial.current_branch_id;
  state.generation_epoch = initial.state.generation_epoch + 1;
  state.world.turn = (Number(state.world.turn) || 0) + 1;
  state.turn_navigation = {
    version: 1,
    active_turn_id: 'backup-synthetic-turn',
    active_turn_revision_id: turnRevisionId
  };
  const stateJson = canonicalJson(state);
  const stateHash = createHash('sha256').update(stateJson).digest('hex');
  const stamp = new Date().toISOString();
  const turnReceipt = {
    base_revision_id: baseRevision.id,
    previous_active_turn_id: null,
    previous_active_turn_revision_id: null
  };
  await source.db.batch([
    {
      sql: 'INSERT INTO session_revisions(id,session_id,branch_id,revision,parent_revision_id,kind,state_json,canonical_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      params: [turnRevisionId, storyId, initial.current_branch_id, state.revision, initial.current_revision_id, 'turn_advance', stateJson, stateHash, stamp]
    },
    {
      sql: 'UPDATE sessions SET current_revision_id=?,generation_epoch=?,updated_at=? WHERE id=? AND owner_id=?',
      params: [turnRevisionId, state.generation_epoch, stamp, storyId, source.ownerId]
    },
    {
      sql: 'INSERT INTO turn_receipts(owner_id,session_id,turn_id,request_hash,status,job_id,revision_id,receipt_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      params: [source.ownerId, storyId, 'backup-synthetic-turn', 'synthetic', 'committed', null, turnRevisionId, JSON.stringify(turnReceipt), stamp, stamp]
    }
  ]);
  const beforeUndo = await source.stories.get(source.ownerId, storyId);
  await source.stories.undoTurn(source.ownerId, storyId, {
    request_id: 'backup-schema-compat-undo',
    base_revision: beforeUndo.revision
  });
  const sourceUndoReceipt = await source.db.get(
    'SELECT * FROM story_turn_undo_receipts WHERE owner_id=? AND story_id=? AND request_id=?',
    [source.ownerId, storyId, 'backup-schema-compat-undo']
  );
  assert.ok(sourceUndoReceipt);

  const exported = await source.backups.exportBundle(source.ownerId);
  const validation = await target.backups.dryRunImport(exported.bytes, { ownerId: target.ownerId });
  assert.equal(validation.valid, true, JSON.stringify(validation.conflicts));
  assert.equal(validation.counts.story_turn_undo_receipts, 1);
  const restored = await target.backups.restoreBundle(exported.bytes, { ownerId: target.ownerId });
  assert.equal(restored.status, 'restored');
  assert.equal(restored.importedCounts.story_turn_undo_receipts, 1);
  const restoredUndoReceipt = await target.db.get(
    'SELECT * FROM story_turn_undo_receipts WHERE owner_id=? AND story_id=? AND request_id=?',
    [target.ownerId, storyId, 'backup-schema-compat-undo']
  );
  assert.ok(restoredUndoReceipt);
  assert.deepEqual(
    { ...restoredUndoReceipt, owner_id: sourceUndoReceipt.owner_id },
    sourceUndoReceipt
  );

  const { header, files } = unpackBundle(exported.bytes);
  const currentData = JSON.parse(files.get('data/records.json').toString('utf8'));
  for (let version = 1; version <= 9; version += 1) {
    const historicalTables = Object.fromEntries(
      Object.keys(currentData.tables)
        .filter((table) => (TABLE_INTRODUCED_VERSION[table] ?? 1) <= version)
        .map((table) => [table, []])
    );
    const historicalBundle = packRecords({
      format: DATA_FORMAT,
      schemaVersion: version,
      tables: historicalTables
    }, header.manifest);
    const historicalValidation = await target.backups.dryRunImport(historicalBundle, { ownerId: target.ownerId });
    assert.equal(historicalValidation.valid, true, `schema ${version}: ${JSON.stringify(historicalValidation.conflicts)}`);
  }

  const unsupportedBundle = packRecords({
    format: DATA_FORMAT,
    schemaVersion: WEB_SCHEMA_VERSION + 1,
    tables: Object.fromEntries(Object.keys(currentData.tables).map((table) => [table, []]))
  }, header.manifest);
  await assert.rejects(
    target.backups.dryRunImport(unsupportedBundle, { ownerId: target.ownerId }),
    (error) => error.code === 'unsupported_data_schema'
  );
});
