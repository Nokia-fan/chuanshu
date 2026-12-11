import { createHash } from 'node:crypto';
import { canonicalJson } from '../schema/canonical.mjs';
import { BUNDLE_FORMAT } from '../schema/versions.mjs';

export const DEFAULT_BUNDLE_LIMITS = Object.freeze({
  maxTotalBytes: 1024 * 1024 * 1024,
  maxEntries: 100_000,
  maxCompressionRatio: 100
});

// These are fields that can contain credentials or secret-storage material in
// the current schema and common provider configs. `secret_ref` is excluded too:
// it cannot be used after restore and must never imply that a key was restored.
export const DEFAULT_SENSITIVE_FIELD_NAMES = Object.freeze([
  'api_key', 'apikey', 'authorization', 'auth_tag', 'password', 'password_hash',
  'password_salt', 'access_token', 'refresh_token', 'token', 'client_secret',
  'secret', 'secret_ref', 'ciphertext', 'private_key', 'iv'
]);

const SHA256_RE = /^[a-f0-9]{64}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_PATH_RE = /%(?:2e|2f|5c)/i;

export class BundleFormatError extends Error {
  constructor(code, message, path = '') {
    super(message);
    this.name = 'BundleFormatError';
    this.code = code;
    if (path) this.path = path;
  }
}

/**
 * Remove credential-bearing JSON fields before they become bundle bytes.
 * Returns JSON-safe data and JSON Pointer paths only; removed values are never
 * returned or logged. Callers may extend the key/path policy for legacy input.
 */
export function redactSensitiveFields(value, {
  sensitiveKeys = DEFAULT_SENSITIVE_FIELD_NAMES,
  sensitivePaths = []
} = {}) {
  if (!Array.isArray(sensitiveKeys) || !Array.isArray(sensitivePaths) || sensitivePaths.some((path) => typeof path !== 'string')) {
    throw new BundleFormatError('invalid_sensitive_policy', 'Sensitive field policy must use arrays of field names and JSON Pointer paths.');
  }
  const keySet = new Set(sensitiveKeys.map(normalizeFieldName));
  const pathSet = new Set(sensitivePaths);
  const removedSensitiveFields = [];
  const active = new WeakSet();

  function visit(item, pointer, depth) {
    if (depth > 100) throw new BundleFormatError('json_depth_exceeded', 'JSON data exceeds the supported nesting depth.', pointer);
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new BundleFormatError('invalid_json_number', 'Bundle JSON contains a non-finite number.', pointer);
      return Object.is(item, -0) ? 0 : item;
    }
    if (typeof item !== 'object') throw new BundleFormatError('invalid_json_value', 'Bundle data must contain JSON values only.', pointer);
    if (active.has(item)) throw new BundleFormatError('cyclic_json', 'Bundle JSON cannot contain cycles.', pointer);
    active.add(item);
    try {
      if (Array.isArray(item)) return item.map((child, index) => visit(child, `${pointer}/${index}`, depth + 1));
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new BundleFormatError('invalid_json_object', 'Bundle JSON must contain plain objects only.', pointer);
      }
      if (Object.getOwnPropertySymbols(item).length) {
        throw new BundleFormatError('invalid_json_object', 'Bundle JSON cannot contain symbol keys.', pointer);
      }
      const output = Object.create(null);
      for (const key of Object.keys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
          throw new BundleFormatError('invalid_json_object', 'Bundle JSON cannot contain accessor properties.', `${pointer}/${escapePointer(key)}`);
        }
        const childPath = `${pointer}/${escapePointer(key)}`;
        if (keySet.has(normalizeFieldName(key)) || pathSet.has(childPath)) {
          removedSensitiveFields.push(childPath);
          continue;
        }
        output[key] = visit(descriptor.value, childPath, depth + 1);
      }
      return output;
    } finally {
      active.delete(item);
    }
  }

  return { value: visit(value, '', 0), removedSensitiveFields };
}

/** Create safe, deterministic JSON bytes for one bundle member. */
export function createJsonBundleFile(path, value, options = {}) {
  const redacted = redactSensitiveFields(value, options);
  return {
    path: validateBundlePath(path),
    bytes: Buffer.from(canonicalJson(redacted.value), 'utf8'),
    removedSensitiveFields: redacted.removedSensitiveFields
  };
}

/** Build a v1 manifest from file entries shaped as { path, bytes }. */
export function createBundleManifest({
  source,
  files,
  objectCounts = {},
  dependencies = [],
  recoverability = { complete: false, capabilities: [], unavailable: [] },
  sensitiveFieldsExcluded = [],
  createdAt = new Date().toISOString(),
  limits = {}
}) {
  const entries = normalizeInputFiles(files, limits).map(({ path, bytes }) => ({
    path,
    byteLength: bytes.byteLength,
    sha256: sha256(bytes)
  }));
  const removedFields = files.flatMap((file) => file.removedSensitiveFields || []);
  const manifest = {
    format: BUNDLE_FORMAT,
    manifestVersion: 1,
    createdAt,
    source: normalizeSource(source),
    objectCounts: normalizeObjectCounts(objectCounts),
    dependencies: normalizeStringList(dependencies, 'dependencies'),
    recoverability: normalizeRecoverability(recoverability),
    exclusions: {
      secrets: true,
      sensitiveFields: [...new Set([...sensitiveFieldsExcluded, ...removedFields])].sort()
    },
    entries,
    totals: {
      entryCount: entries.length,
      totalBytes: entries.reduce((sum, entry) => sum + entry.byteLength, 0)
    }
  };
  validateBundleManifest(manifest, limits);
  return manifest;
}

/** Validate manifest structure, paths, secret-exclusion declaration, and limits. */
export function validateBundleManifest(manifest, limits = {}) {
  const bounded = resolveLimits(limits);
  if (!isPlainObject(manifest)) fail('invalid_manifest', 'Bundle manifest must be an object.');
  if (manifest.format !== BUNDLE_FORMAT || manifest.manifestVersion !== 1) {
    fail('unsupported_format', `Expected ${BUNDLE_FORMAT} manifest version 1.`);
  }
  if (!isCanonicalIsoDate(manifest.createdAt)) fail('invalid_manifest', 'Manifest createdAt must be an ISO timestamp.');
  normalizeSource(manifest.source);
  normalizeObjectCounts(manifest.objectCounts);
  normalizeStringList(manifest.dependencies, 'dependencies');
  normalizeRecoverability(manifest.recoverability);
  if (!isPlainObject(manifest.exclusions) || manifest.exclusions.secrets !== true || !Array.isArray(manifest.exclusions.sensitiveFields)) {
    fail('secrets_not_excluded', 'Manifest must declare that secrets are excluded and list redacted sensitive fields.');
  }
  normalizeStringList(manifest.exclusions.sensitiveFields, 'exclusions.sensitiveFields');
  if (!Array.isArray(manifest.entries)) fail('invalid_manifest', 'Manifest entries must be an array.');
  if (manifest.entries.length > bounded.maxEntries) fail('entry_limit_exceeded', 'Bundle contains too many entries.');

  let totalBytes = 0;
  const paths = new Set();
  for (const entry of manifest.entries) {
    if (!isPlainObject(entry)) fail('invalid_entry', 'Each manifest entry must be an object.');
    if (entry.symlink === true || entry.isSymlink === true || entry.fileType === 'symlink' || isUnixSymlinkMode(entry.unixMode ?? entry.mode)) {
      fail('symlink_rejected', 'Symbolic links are not allowed in a bundle.', entry.path);
    }
    if (entry.fileType && entry.fileType !== 'file') fail('non_file_entry', 'Bundle entries must be regular files.', entry.path);
    const path = validateBundlePath(entry.path);
    const collisionKey = portablePathKey(path);
    if (paths.has(collisionKey)) fail('duplicate_path', 'Bundle contains duplicate or portable-colliding paths.', path);
    paths.add(collisionKey);
    if (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0) fail('invalid_entry', 'Entry byteLength must be a non-negative safe integer.', path);
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) fail('invalid_entry', 'Entry sha256 must be a lowercase SHA-256 digest.', path);
    totalBytes += entry.byteLength;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > bounded.maxTotalBytes) {
      fail('total_size_limit_exceeded', 'Bundle exceeds the uncompressed byte limit.', path);
    }
  }
  if (!isPlainObject(manifest.totals) || manifest.totals.entryCount !== manifest.entries.length || manifest.totals.totalBytes !== totalBytes) {
    fail('totals_mismatch', 'Manifest totals do not match its entries.');
  }
  return { valid: true, entryCount: manifest.entries.length, totalBytes };
}

/**
 * Verify the actual uncompressed member list against the manifest. `files` is
 * an array of { path, bytes } and may carry symlink/file-type metadata from an
 * archive reader; missing and extra members are errors.
 */
export function verifyBundleFiles(manifest, files, limits = {}) {
  const summary = validateBundleManifest(manifest, limits);
  const actualFiles = normalizeInputFiles(files, limits);
  if (actualFiles.length !== manifest.entries.length) fail('entry_count_mismatch', 'Bundle member count does not match the manifest.');
  const actualByPath = new Map(actualFiles.map((file) => [portablePathKey(file.path), file]));
  const checked = [];
  for (const expected of manifest.entries) {
    const actual = actualByPath.get(portablePathKey(expected.path));
    if (!actual || actual.path !== expected.path) fail('missing_or_mismatched_path', 'Bundle member path does not match the manifest.', expected.path);
    if (actual.bytes.byteLength !== expected.byteLength) fail('byte_length_mismatch', 'Bundle member byte length does not match the manifest.', expected.path);
    const digest = sha256(actual.bytes);
    if (digest !== expected.sha256) fail('hash_mismatch', 'Bundle member SHA-256 does not match the manifest.', expected.path);
    checked.push({ path: expected.path, byteLength: expected.byteLength, sha256: digest });
  }
  return { ...summary, checked };
}

/** Enforce limits before/while an archive reader expands its members. */
export function validateArchiveLimits({ compressedBytes, uncompressedBytes, entryCount }, limits = {}) {
  const bounded = resolveLimits(limits);
  for (const [name, value] of Object.entries({ compressedBytes, uncompressedBytes, entryCount })) {
    if (!Number.isSafeInteger(value) || value < 0) fail('invalid_archive_size', `${name} must be a non-negative safe integer.`);
  }
  if (entryCount > bounded.maxEntries) fail('entry_limit_exceeded', 'Bundle contains too many entries.');
  if (uncompressedBytes > bounded.maxTotalBytes) fail('total_size_limit_exceeded', 'Bundle exceeds the uncompressed byte limit.');
  if (uncompressedBytes > 0 && compressedBytes === 0) fail('compression_ratio_exceeded', 'Non-empty bundle has an invalid compressed size.');
  const ratio = compressedBytes === 0 ? 0 : uncompressedBytes / compressedBytes;
  if (ratio > bounded.maxCompressionRatio) fail('compression_ratio_exceeded', 'Bundle exceeds the decompression ratio limit.');
  return { valid: true, compressedBytes, uncompressedBytes, entryCount, compressionRatio: ratio };
}

export function validateBundlePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) fail('invalid_path', 'Bundle paths must be non-empty relative paths up to 1024 characters.');
  if (CONTROL_RE.test(path) || path.includes('\\') || path.startsWith('/') || path.startsWith('~') || ENCODED_PATH_RE.test(path) || path.includes(':')) {
    fail('unsafe_path', 'Bundle path is absolute, encoded, or contains unsafe characters.', path);
  }
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) fail('unsafe_path', 'Bundle path contains an empty or traversal segment.', path);
  return path;
}

function normalizeInputFiles(files, limits = {}) {
  const bounded = resolveLimits(limits);
  if (!Array.isArray(files)) fail('invalid_files', 'Bundle files must be an array.');
  if (files.length > bounded.maxEntries) fail('entry_limit_exceeded', 'Bundle contains too many entries.');
  const seen = new Set();
  let total = 0;
  return files.map((file) => {
    if (!isPlainObject(file)) fail('invalid_file', 'Each bundle file must be an object.');
    if (file.symlink === true || file.isSymlink === true || file.fileType === 'symlink' || isUnixSymlinkMode(file.unixMode ?? file.mode)) {
      fail('symlink_rejected', 'Symbolic links are not allowed in a bundle.', file.path);
    }
    if (file.fileType && file.fileType !== 'file') fail('non_file_entry', 'Bundle entries must be regular files.', file.path);
    const path = validateBundlePath(file.path);
    const key = portablePathKey(path);
    if (seen.has(key)) fail('duplicate_path', 'Bundle contains duplicate or portable-colliding paths.', path);
    seen.add(key);
    const bytes = toBytes(file.bytes);
    total += bytes.byteLength;
    if (!Number.isSafeInteger(total) || total > bounded.maxTotalBytes) fail('total_size_limit_exceeded', 'Bundle exceeds the uncompressed byte limit.', path);
    return { path, bytes };
  });
}

function toBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  fail('invalid_file_bytes', 'Bundle file bytes must be a string, Buffer, Uint8Array, or ArrayBuffer.');
}

function resolveLimits(limits = {}) {
  const result = { ...DEFAULT_BUNDLE_LIMITS, ...limits };
  for (const key of ['maxTotalBytes', 'maxEntries']) {
    if (!Number.isSafeInteger(result[key]) || result[key] <= 0) fail('invalid_limits', `${key} must be a positive safe integer.`);
  }
  if (typeof result.maxCompressionRatio !== 'number' || !Number.isFinite(result.maxCompressionRatio) || result.maxCompressionRatio <= 0) {
    fail('invalid_limits', 'maxCompressionRatio must be a positive finite number.');
  }
  return result;
}

function normalizeSource(source) {
  if (!isPlainObject(source) || !nonEmptyString(source.application) || !nonEmptyString(source.version) || !nonEmptyString(source.codec)) {
    fail('invalid_source', 'Manifest source must declare application, version, and codec.');
  }
  return { application: source.application, version: source.version, codec: source.codec };
}

function normalizeObjectCounts(counts) {
  if (!isPlainObject(counts)) fail('invalid_object_counts', 'objectCounts must be an object.');
  const result = Object.create(null);
  for (const [name, value] of Object.entries(counts)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || !Number.isSafeInteger(value) || value < 0) {
      fail('invalid_object_counts', 'Object counts must use stable names and non-negative safe integers.', name);
    }
    result[name] = value;
  }
  return result;
}

function normalizeStringList(value, label) {
  if (!Array.isArray(value) || value.some((item) => !nonEmptyString(item))) fail('invalid_manifest', `${label} must be an array of non-empty strings.`);
  return value;
}

function normalizeRecoverability(value) {
  if (!isPlainObject(value) || typeof value.complete !== 'boolean') fail('invalid_recoverability', 'recoverability must declare a boolean complete value.');
  return {
    complete: value.complete,
    capabilities: normalizeStringList(value.capabilities, 'recoverability.capabilities'),
    unavailable: normalizeStringList(value.unavailable, 'recoverability.unavailable')
  };
}

function normalizeFieldName(value) {
  if (typeof value !== 'string') fail('invalid_sensitive_policy', 'Sensitive field names must be strings.');
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function escapePointer(value) { return value.replaceAll('~', '~0').replaceAll('/', '~1'); }
function portablePathKey(value) { return value.normalize('NFC').toLocaleLowerCase('en-US'); }
function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null); }
function nonEmptyString(value) { return typeof value === 'string' && value.trim().length > 0; }
function isCanonicalIsoDate(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value; }
function isUnixSymlinkMode(mode) { return Number.isInteger(mode) && (mode & 0o170000) === 0o120000; }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function fail(code, message, path = '') { throw new BundleFormatError(code, message, path); }
