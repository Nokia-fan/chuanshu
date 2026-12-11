import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_BUNDLE_LIMITS,
  createBundleManifest,
  createJsonBundleFile,
  redactSensitiveFields,
  validateBundleManifest,
  verifyBundleFiles
} from '../../shared/domain/bundle-format.mjs';
import { canonicalJson } from '../../shared/schema/canonical.mjs';
import { WEB_SCHEMA_VERSION } from '../../shared/schema/versions.mjs';

const CONTAINER_MAGIC = Buffer.from('CHUANSHU-WEB-BUNDLE\n', 'ascii');
const CONTAINER_VERSION = 'chuanshu-web-container-v1';
const DATA_FORMAT = 'chuanshu-web-data-v1';
const PORTABLE_OWNER = 'portable-owner';
const DEFAULT_MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const STRING_KEY_COLUMNS = new Set([
  'id','owner_id','workspace_id','document_id','device_id','conversation_id',
  'source_version_id','artifact_id','template_id','session_id','revision_id',
  'branch_id','turn_id','request_id','job_id','attempt_id','chunk_id','variant_id','legacy_path',
  'bundle_hash','idempotency_scope','idempotency_key','logical_key','response_id','assistant_turn_id','operation_id','checkpoint_id'
]);
const JSON_COLUMNS = Object.freeze([
  'metadata_json', 'value_json', 'options_json', 'data_json', 'state_json',
  'receipt_json', 'request_json', 'command_ids_json', 'undo_data_json', 'result_json', 'error_json', 'payload_json',
  'diagnostics_json', 'usage_json', 'report_json', 'response_json', 'args_json',
  'repair_request_json', 'repair_result_json', 'repair_error_json'
]);
const SENSITIVE_EXCLUSIONS = Object.freeze([
  'owners',
  'auth_sessions',
  'app_meta/bootstrap_hash',
  'connection_secrets',
  '/tables/connections/*/secret_ref'
]);

export class BackupServiceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BackupServiceError';
    this.code = code;
    this.details = details;
  }
}

const TABLE_SPECS = Object.freeze({
  workspaces: {
    select: 'SELECT t.* FROM workspaces t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','name','description','revision','created_at','updated_at'],
    primary: [['id']]
  },
  documents: {
    select: 'SELECT t.* FROM documents t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','title','source','source_revision','byte_hash','content_hash','normalizer_version','mime_type','encoding','status','revision','metadata_json','created_at','updated_at'],
    primary: [['id']]
  },
  workspace_documents: {
    select: 'SELECT t.* FROM workspace_documents t JOIN workspaces w ON w.id=t.workspace_id WHERE w.owner_id=? ORDER BY t.workspace_id,t.document_id',
    columns: ['workspace_id','document_id','created_at'],
    primary: [['workspace_id','document_id']]
  },
  chapters: {
    select: 'SELECT t.* FROM chapters t JOIN documents d ON d.id=t.document_id WHERE d.owner_id=? ORDER BY t.document_id,t.source_revision,t.chapter_index',
    columns: ['id','document_id','source_revision','chapter_index','title','blob_hash','text_hash','codepoint_length'],
    primary: [['document_id','source_revision','chapter_index']],
    unique: [['document_id','source_revision','id']]
  },
  reader_progress: {
    select: 'SELECT t.* FROM reader_progress t WHERE t.owner_id=? ORDER BY t.workspace_id,t.document_id,t.device_id',
    columns: ['owner_id','workspace_id','document_id','device_id','chapter_index','offset_codepoint','updated_at'],
    primary: [['owner_id','workspace_id','document_id','device_id']]
  },
  bookmarks: {
    select: 'SELECT t.* FROM bookmarks t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','workspace_id','document_id','chapter_index','title','created_at'],
    primary: [['id']],
    unique: [['owner_id','workspace_id','document_id','chapter_index']]
  },
  conversations: {
    select: 'SELECT t.* FROM conversations t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','workspace_id','title','archived','source_conversation_id','created_at','updated_at'],
    primary: [['id']]
  },
  chat_messages: {
    select: 'SELECT t.* FROM chat_messages t WHERE t.owner_id=? ORDER BY t.conversation_id,t.created_at,t.id',
    columns: ['id','owner_id','conversation_id','role','content','metadata_json','created_at'],
    primary: [['id']]
  },
  archives: {
    select: 'SELECT t.* FROM archives t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','workspace_id','title','source_conversation_id','metadata_json','created_at','updated_at'],
    primary: [['id']]
  },
  workspace_ai_profiles: {
    select: 'SELECT t.* FROM workspace_ai_profiles t JOIN workspaces w ON w.id=t.workspace_id WHERE w.owner_id=? ORDER BY t.workspace_id',
    columns: ['workspace_id','chat_connection_id','rewrite_connection_id','embedding_connection_id','revision'],
    primary: [['workspace_id']]
  },
  preferences: {
    select: 'SELECT t.* FROM preferences t WHERE t.owner_id=? ORDER BY t.key',
    columns: ['owner_id','key','value_json','revision','updated_at'],
    primary: [['owner_id','key']]
  },
  source_versions: {
    select: 'SELECT t.* FROM source_versions t JOIN documents d ON d.id=t.document_id WHERE d.owner_id=? ORDER BY t.document_id,t.revision,t.id',
    columns: ['id','document_id','revision','original_blob_hash','original_codec','legacy_hash','canonical_hash','normalizer_version','chapter_count','metadata_json','created_at'],
    primary: [['id']],
    unique: [['document_id','revision']]
  },
  source_chapters: {
    select: 'SELECT t.* FROM source_chapters t JOIN source_versions sv ON sv.id=t.source_version_id JOIN documents d ON d.id=sv.document_id WHERE d.owner_id=? ORDER BY t.source_version_id,t.chapter_index',
    columns: ['id','source_version_id','chapter_index','title','normalized_blob_hash','text_hash','codepoint_length'],
    primary: [['source_version_id','chapter_index']],
    unique: [['source_version_id','id']]
  },
  artifacts: {
    select: 'SELECT t.* FROM artifacts t WHERE t.owner_id=? ORDER BY t.document_id,t.logical_key,t.revision,t.id',
    columns: ['id','owner_id','document_id','logical_key','fingerprint','revision','status','data_json','created_at'],
    primary: [['id']],
    unique: [['document_id','logical_key','revision']]
  },
  artifact_aliases: {
    select: 'SELECT t.* FROM artifact_aliases t WHERE t.owner_id=? ORDER BY t.document_id,t.logical_key',
    columns: ['owner_id','document_id','logical_key','artifact_id','updated_at','deleted_at','metadata_revision'],
    primary: [['document_id','logical_key']]
  },
  artifact_alias_lifecycle_receipts: {
    select: 'SELECT t.* FROM artifact_alias_lifecycle_receipts t WHERE t.owner_id=? ORDER BY t.document_id,t.logical_key,t.request_id',
    columns: ['owner_id','document_id','logical_key','request_id','action','request_hash','metadata_revision','created_at'],
    primary: [['owner_id','document_id','logical_key','request_id']]
  },
  character_templates: {
    select: 'SELECT t.* FROM character_templates t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','name','kind','current_revision','deleted_at','metadata_revision','created_at','updated_at'],
    primary: [['id']]
  },
  template_lifecycle_receipts: {
    select: 'SELECT t.* FROM template_lifecycle_receipts t WHERE t.owner_id=? ORDER BY t.template_id,t.request_id',
    columns: ['owner_id','template_id','request_id','action','request_hash','metadata_revision','created_at'],
    primary: [['owner_id','template_id','request_id']]
  },
  template_revisions: {
    select: 'SELECT t.* FROM template_revisions t JOIN character_templates ct ON ct.id=t.template_id WHERE ct.owner_id=? ORDER BY t.template_id,t.revision',
    columns: ['template_id','revision','data_json','content_hash','created_at'],
    primary: [['template_id','revision']]
  },
  generation_candidates: {
    select: 'SELECT t.* FROM generation_candidates t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','document_id','source_revision','request_hash','status','data_json','created_at'],
    primary: [['id']]
  },
  session_characters: {
    select: 'SELECT t.* FROM session_characters t JOIN sessions s ON s.id=t.session_id WHERE s.owner_id=? ORDER BY t.session_id,t.revision_id,t.character_id',
    columns: ['session_id','revision_id','character_id','data_json'],
    primary: [['session_id','revision_id','character_id']]
  },
  sessions: {
    select: 'SELECT t.* FROM sessions t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','workspace_id','document_id','source_version_id','current_revision_id','current_branch_id','status','generation_epoch','created_at','updated_at','deleted_at'],
    primary: [['id']]
  },
  session_revisions: {
    select: 'SELECT t.* FROM session_revisions t JOIN sessions s ON s.id=t.session_id WHERE s.owner_id=? ORDER BY t.session_id,t.branch_id,t.revision,t.id',
    columns: ['id','session_id','branch_id','revision','parent_revision_id','kind','state_json','canonical_hash','created_at'],
    primary: [['id']],
    unique: [['session_id','branch_id','revision']]
  },
  turn_receipts: {
    select: 'SELECT t.* FROM turn_receipts t WHERE t.owner_id=? ORDER BY t.session_id,t.turn_id',
    columns: ['owner_id','session_id','turn_id','request_hash','status','job_id','revision_id','receipt_json','created_at','updated_at'],
    primary: [['owner_id','session_id','turn_id']]
  },
  authoring_command_receipts: {
    select: 'SELECT t.* FROM authoring_command_receipts t WHERE t.owner_id=? ORDER BY t.story_id,t.request_id',
    columns: ['owner_id','story_id','request_id','request_hash','command_ids_json','revision_id','undo_data_json','created_at'],
    primary: [['owner_id','story_id','request_id']]
  },
  story_lifecycle_receipts: {
    select: 'SELECT t.* FROM story_lifecycle_receipts t WHERE t.owner_id=? ORDER BY t.story_id,t.request_id',
    columns: ['owner_id','story_id','request_id','action','request_hash','created_at'],
    primary: [['owner_id','story_id','request_id']]
  },
  story_turn_undo_receipts: {
    select: 'SELECT t.* FROM story_turn_undo_receipts t WHERE t.owner_id=? ORDER BY t.story_id,t.created_at,t.request_id',
    columns: ['owner_id','story_id','request_id','request_hash','branch_id','target_turn_id','target_turn_revision_id','restored_from_revision_id','before_head_revision_id','after_head_revision_id','next_active_turn_id','next_active_turn_revision_id','created_at'],
    primary: [['owner_id','story_id','request_id']]
  },
  assistant_responses: {
    select: 'SELECT t.* FROM assistant_responses t WHERE t.owner_id=? ORDER BY t.session_id,t.assistant_turn_id,t.round',
    columns: ['response_id','owner_id','session_id','assistant_turn_id','round','provider_attempt_id','response_json','response_hash','usage_json','created_at'],
    primary: [['response_id']],
    unique: [['owner_id','session_id','assistant_turn_id','round']]
  },
  assistant_operations: {
    select: 'SELECT t.* FROM assistant_operations t WHERE t.owner_id=? ORDER BY t.session_id,t.assistant_turn_id,t.response_id,t.action_ordinal',
    columns: ['operation_id','owner_id','session_id','message_id','assistant_turn_id','response_id','action_ordinal','wire_call_id','tool_name','args_json','args_hash','status','context_revision_id','base_epoch','job_id','receipt_json','error_json','created_at','updated_at'],
    primary: [['operation_id']],
    unique: [['owner_id','session_id','assistant_turn_id','response_id','action_ordinal']]
  },
  checkpoints: {
    select: 'SELECT t.* FROM checkpoints t JOIN sessions s ON s.id=t.session_id WHERE s.owner_id=? ORDER BY t.session_id,t.created_at,t.id',
    columns: ['id','session_id','revision_id','name','metadata_version','created_at'],
    primary: [['id']]
  },
  checkpoint_provenance: {
    select: 'SELECT t.* FROM checkpoint_provenance t JOIN sessions s ON s.id=t.session_id WHERE s.owner_id=? ORDER BY t.session_id,t.checkpoint_id',
    columns: ['checkpoint_id','session_id','origin'],
    primary: [['checkpoint_id']]
  },
  checkpoint_create_receipts: {
    select: 'SELECT t.* FROM checkpoint_create_receipts t JOIN sessions s ON s.id=t.story_id WHERE s.owner_id=? ORDER BY t.story_id,t.request_id',
    columns: ['owner_id','story_id','request_id','request_hash','receipt_json','created_at'],
    primary: [['owner_id','story_id','request_id']]
  },
  checkpoint_operation_receipts: {
    select: 'SELECT t.* FROM checkpoint_operation_receipts t JOIN sessions s ON s.id=t.story_id WHERE s.owner_id=? ORDER BY t.story_id,t.request_id',
    columns: ['owner_id','story_id','request_id','action','checkpoint_id','request_hash','receipt_json','created_at'],
    primary: [['owner_id','story_id','request_id']]
  },
  navigation_refs: {
    select: 'SELECT t.* FROM navigation_refs t JOIN sessions s ON s.id=t.session_id WHERE s.owner_id=? ORDER BY t.session_id,t.created_at,t.id',
    columns: ['id','session_id','branch_id','revision_id','source_chapter_index','source_offset','created_at'],
    primary: [['id']]
  },
  jobs: {
    select: 'SELECT t.* FROM jobs t WHERE t.owner_id=? ORDER BY t.created_at,t.id',
    columns: ['id','owner_id','kind','status','idempotency_scope','idempotency_key','request_hash','request_json','result_json','error_json','cancel_requested','created_at','updated_at'],
    primary: [['id']],
    unique: [['owner_id','idempotency_scope','idempotency_key']]
  },
  job_batches: {
    select: 'SELECT t.* FROM job_batches t JOIN jobs j ON j.id=t.job_id WHERE j.owner_id=? ORDER BY t.job_id,t.batch_index',
    columns: ['id','job_id','batch_index','status','request_json','result_json','error_json','repair_status','repair_request_json','repair_result_json','repair_error_json','created_at','updated_at'],
    primary: [['id']],
    unique: [['job_id','batch_index']]
  },
  job_events: {
    select: 'SELECT t.* FROM job_events t WHERE t.owner_id=? ORDER BY t.event_id',
    columns: ['event_id','owner_id','job_id','event_type','payload_json','created_at'],
    primary: []
  },
  provider_attempts: {
    select: 'SELECT t.* FROM provider_attempts t WHERE t.owner_id=? ORDER BY t.started_at,t.id',
    columns: ['id','owner_id','job_id','connection_id','purpose','provider','model','status','request_fingerprint','response_fingerprint','started_at','finished_at','diagnostics_json'],
    primary: [['id']]
  },
  usage_records: {
    select: 'SELECT t.* FROM usage_records t WHERE t.owner_id=? ORDER BY t.created_at,t.id',
    columns: ['id','owner_id','workspace_id','job_id','attempt_id','purpose','provider','model','usage_json','created_at'],
    primary: [['id']]
  },
  document_chunks: {
    select: 'SELECT t.* FROM document_chunks t JOIN documents d ON d.id=t.document_id WHERE d.owner_id=? ORDER BY t.document_id,t.source_revision,t.chapter_index,t.chunk_index,t.id',
    columns: ['id','document_id','chapter_id','source_revision','chapter_index','chunk_index','text','offset_start','offset_end','offset_basis'],
    primary: [['id']],
    unique: [['document_id','source_revision','chapter_index','chunk_index']]
  },
  embedding_variants: {
    select: 'SELECT t.* FROM embedding_variants t WHERE t.owner_id=? ORDER BY t.document_id,t.source_revision,t.id',
    columns: ['id','owner_id','document_id','source_revision','model','endpoint_fingerprint','dimensions','content_fingerprint','status','legacy_keyspace','created_at'],
    primary: [['id']],
    unique: [['document_id','source_revision','model','endpoint_fingerprint','content_fingerprint','legacy_keyspace']]
  },
  embedding_vectors: {
    select: 'SELECT t.* FROM embedding_vectors t JOIN embedding_variants ev ON ev.id=t.variant_id WHERE ev.owner_id=? ORDER BY t.variant_id,t.chunk_id',
    columns: ['variant_id','chunk_id','vector_json','dimensions'],
    primary: [['variant_id','chunk_id']]
  },
  index_checkpoints: {
    select: 'SELECT t.* FROM index_checkpoints t JOIN embedding_variants ev ON ev.id=t.variant_id WHERE ev.owner_id=? ORDER BY t.variant_id',
    columns: ['variant_id','status','completed','total','error','updated_at'],
    primary: [['variant_id']]
  },
  connections: {
    select: 'SELECT t.* FROM connections t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','name','provider','base_url','chat_model','rewrite_model','embedding_model','options_json','secret_ref','enabled','revision','created_at','updated_at'],
    primary: [['id']]
  },
  media_objects: {
    select: 'SELECT t.* FROM media_objects t WHERE t.owner_id=? ORDER BY t.id',
    columns: ['id','owner_id','blob_hash','mime_type','size_bytes','filename','metadata_json','created_at'],
    primary: [['id']],
    unique: [['owner_id','blob_hash']]
  },
  media_legacy_refs: {
    select: 'SELECT t.* FROM media_legacy_refs t WHERE t.owner_id=? ORDER BY t.legacy_path',
    columns: ['owner_id','legacy_path','media_id','diagnostic'],
    primary: [['owner_id','legacy_path']]
  },
  migration_runs: {
    select: 'SELECT t.* FROM migration_runs t WHERE t.owner_id=? ORDER BY t.created_at,t.id',
    columns: ['id','owner_id','bundle_hash','status','report_json','receipt_json','created_at','updated_at'],
    primary: [['id']],
    unique: [['owner_id','bundle_hash']]
  }
});

const TABLE_NAMES = Object.freeze(Object.keys(TABLE_SPECS));
const V9_TABLE_NAMES = Object.freeze(TABLE_NAMES.filter((name) => name !== 'story_turn_undo_receipts'));
const V8_TABLE_NAMES = Object.freeze(V9_TABLE_NAMES.filter((name) => name !== 'checkpoint_provenance'));
const V6_TABLE_NAMES = Object.freeze(V8_TABLE_NAMES.filter((name) => name !== 'checkpoint_operation_receipts'));
const V4_TABLE_NAMES = Object.freeze(V6_TABLE_NAMES.filter((name) => name !== 'checkpoint_create_receipts'));
const V3_TABLE_NAMES = Object.freeze(V4_TABLE_NAMES.filter((name) => !['assistant_responses','assistant_operations'].includes(name)));
const V2_TABLE_NAMES = Object.freeze(V3_TABLE_NAMES.filter((name) => !['artifact_alias_lifecycle_receipts','template_lifecycle_receipts'].includes(name)));
const V1_TABLE_NAMES = Object.freeze(V2_TABLE_NAMES.filter((name) => !['authoring_command_receipts','story_lifecycle_receipts'].includes(name)));
const OWNER_TABLES = new Set(TABLE_NAMES.filter((name) => TABLE_SPECS[name].columns.includes('owner_id')));
const NON_TERMINAL_JOB_STATUSES = new Set(['queued','running','validating']);
const JOB_INSERT_ORDER = Object.freeze([
  'workspaces','documents','workspace_documents','chapters','reader_progress',
  'bookmarks','conversations','chat_messages','archives','workspace_ai_profiles',
  'preferences','source_versions','source_chapters','artifacts','artifact_aliases','artifact_alias_lifecycle_receipts',
  'character_templates','template_lifecycle_receipts','template_revisions','generation_candidates','sessions',
  'session_revisions','session_characters','turn_receipts','authoring_command_receipts','story_lifecycle_receipts','story_turn_undo_receipts','checkpoints','checkpoint_provenance','checkpoint_create_receipts','checkpoint_operation_receipts','navigation_refs',
  'jobs','assistant_responses','assistant_operations','job_batches','job_events','provider_attempts','usage_records','document_chunks',
  'embedding_variants','embedding_vectors','index_checkpoints','connections','media_objects',
  'media_legacy_refs','migration_runs'
]);
const BLOB_COLUMNS = Object.freeze({
  chapters: ['blob_hash'],
  source_versions: ['original_blob_hash'],
  source_chapters: ['normalized_blob_hash'],
  media_objects: ['blob_hash']
});

export class BackupService {
  constructor({ db, blobs, applicationVersion = '0.1.0', clock = () => new Date().toISOString(), limits = {} }) {
    if (!db || !blobs) throw new TypeError('BackupService requires db and blobs.');
    this.db = db;
    this.blobs = blobs;
    this.applicationVersion = applicationVersion;
    this.clock = clock;
    this.limits = {
      ...DEFAULT_BUNDLE_LIMITS,
      ...limits,
      maxManifestBytes: limits.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES
    };
    for (const key of ['maxTotalBytes','maxEntries','maxManifestBytes']) {
      if (!Number.isSafeInteger(this.limits[key]) || this.limits[key] <= 0) {
        throw new BackupServiceError('invalid_limits', key + ' must be a positive safe integer.');
      }
    }
  }

  async exportBundle(ownerId) {
    requireOwnerId(ownerId);
    const owner = await this.db.get('SELECT id FROM owners WHERE id=?', [ownerId]);
    if (!owner) throw new BackupServiceError('owner_not_found', 'The target account does not exist.');
    const snapshots = await this.db.snapshot(TABLE_NAMES.map((name) => ({
      sql: TABLE_SPECS[name].select,
      params: [ownerId],
      mode: 'all'
    })));
    const rawTables = Object.fromEntries(TABLE_NAMES.map((name, index) => [name, snapshots[index]]));
    const tables = Object.create(null);
    const removedFields = [];

    for (const table of TABLE_NAMES) {
      tables[table] = rawTables[table].map((sourceRow, rowIndex) => {
        const row = { ...sourceRow };
        if (OWNER_TABLES.has(table)) row.owner_id = PORTABLE_OWNER;
        if (table === 'connections') delete row.secret_ref;
        for (const column of JSON_COLUMNS) {
          if (!Object.hasOwn(row, column)) continue;
          let value;
          try { value = JSON.parse(row[column]); }
          catch { throw new BackupServiceError('invalid_stored_json', 'Stored JSON cannot be safely exported.', { table, column }); }
          const redacted = redactPortableJson(value);
          for (const path of redacted.removedSensitiveFields) {
            removedFields.push('/tables/' + table + '/' + rowIndex + '/' + column + path);
          }
          row[column] = column.startsWith('repair_') && row[column] == null ? null : canonicalJson(redacted.value);
        }
        if (table === 'connections') validatePortableConnectionUrl(row.base_url);
        return row;
      });
    }

    const data = { format: DATA_FORMAT, schemaVersion: WEB_SCHEMA_VERSION, tables };
    const dataCheck = validatePortableData(data, null);
    const blobHashes = collectBlobHashes(dataCheck.tables);
    const files = [createJsonBundleFile('data/records.json', data)];
    for (const hash of blobHashes) {
      const bytes = await this.blobs.get(hash);
      if (sha256(bytes) !== hash) throw new BackupServiceError('blob_hash_mismatch', 'A referenced content blob failed its SHA-256 check.', { blobHash: hash });
      files.push({ path: 'blobs/' + hash, bytes });
    }
    const objectCounts = Object.fromEntries(TABLE_NAMES.map((name) => [name, tables[name].length]));
    objectCounts.blobs = blobHashes.length;
    const manifest = createBundleManifest({
      source: { application: 'chuanshu-web', version: this.applicationVersion, codec: 'web-schema-v1' },
      files,
      objectCounts,
      dependencies: [],
      recoverability: {
        complete: false,
        capabilities: ['app_rows','source_blobs','media_blobs','history','restore_as_account'],
        unavailable: ['account_authentication','provider_credentials','in_flight_job_replay']
      },
      sensitiveFieldsExcluded: [...SENSITIVE_EXCLUSIONS, ...removedFields],
      createdAt: this.clock(),
      limits: this.bundleLimits()
    });
    const bytes = encodeContainer(manifest, files, this.limits);
    return { bytes, manifest, bundleHash: sha256(bytes), byteLength: bytes.length };
  }

  async dryRunImport(bytes, { ownerId } = {}) {
    requireOwnerId(ownerId);
    const decoded = decodeContainer(bytes, this.limits);
    const dataMember = decoded.files.find((file) => file.path === 'data/records.json');
    if (!dataMember) throw new BackupServiceError('data_member_missing', 'The bundle has no application data member.');
    const data = parseJsonMember(dataMember.bytes);
    const validated = validatePortableData(data, decoded.manifest);
    const blobMembers = validateBlobMembers(decoded.files, validated.tables);
    const checks = buildConflictChecks(validated.tables, ownerId);
    const statements = [
      { sql: 'SELECT id FROM owners WHERE id=?', params: [ownerId], mode: 'get' },
      ...checks.map((check) => ({ sql: check.sql, params: check.params, mode: 'all' })),
      { sql: 'SELECT id,status,report_json,receipt_json FROM migration_runs WHERE owner_id=? AND bundle_hash=?', params: [ownerId,decoded.bundleHash], mode: 'get' }
    ];
    const snapshot = await this.db.snapshot(statements);
    if (!snapshot[0]) throw new BackupServiceError('owner_not_found', 'The target account does not exist.');
    const existingReceipt = snapshot[snapshot.length - 1];
    if (existingReceipt) {
      return {
        valid: true,
        duplicate: true,
        bundleHash: decoded.bundleHash,
        targetOwnerId: ownerId,
        counts: validated.counts,
        blobCount: blobMembers.size,
        receipt: parseReceipt(existingReceipt.receipt_json)
      };
    }
    const conflicts = [];
    checks.forEach((check, index) => {
      if (snapshot[index + 1]?.length) conflicts.push({ table: check.table, key: check.key });
    });
    return {
      valid: conflicts.length === 0,
      duplicate: false,
      bundleHash: decoded.bundleHash,
      targetOwnerId: ownerId,
      counts: validated.counts,
      blobCount: blobMembers.size,
      conflicts
    };
  }

  async restoreBundle(bytes, { ownerId } = {}) {
    const dryRun = await this.dryRunImport(bytes, { ownerId });
    if (dryRun.duplicate) {
      return { status: 'noop', bundleHash: dryRun.bundleHash, targetOwnerId: ownerId, receipt: dryRun.receipt };
    }
    if (!dryRun.valid) {
      const tables = [...new Set(dryRun.conflicts.map((item) => item.table))];
      throw new BackupServiceError('restore_conflict', 'The bundle conflicts with existing records.', { tables });
    }

    const decoded = decodeContainer(bytes, this.limits);
    const dataMember = decoded.files.find((file) => file.path === 'data/records.json');
    const data = parseJsonMember(dataMember.bytes);
    const validated = validatePortableData(data, decoded.manifest);
    const blobMembers = validateBlobMembers(decoded.files, validated.tables);
    for (const [hash, blobBytes] of blobMembers) {
      const stored = await this.blobs.put(blobBytes);
      if (stored.hash !== hash) throw new BackupServiceError('blob_hash_mismatch', 'A bundle blob failed its SHA-256 check.', { blobHash: hash });
      const persistedBytes = await this.blobs.get(hash);
      if (sha256(persistedBytes) !== hash) throw new BackupServiceError('blob_hash_mismatch', 'A stored content blob failed its SHA-256 check.', { blobHash: hash });
    }

    const stamp = this.clock();
    const transformed = prepareRowsForRestore(validated.tables, ownerId, stamp);
    const statements = [];
    for (const table of JOB_INSERT_ORDER) {
      for (const row of transformed.tables[table]) {
        const columns = Object.keys(row);
        const placeholders = columns.map(() => '?').join(',');
        statements.push({
          sql: 'INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES(' + placeholders + ')',
          params: columns.map((column) => row[column]),
          expectChanges: 1
        });
      }
    }
    const importedCounts = Object.fromEntries(TABLE_NAMES.map((table) => [table, transformed.tables[table].length]));
    importedCounts.blobs = blobMembers.size;
    const report = {
      bundle_hash: decoded.bundleHash,
      target_owner_remapped: true,
      imported_counts: importedCounts,
      interrupted_jobs: transformed.interruptedJobs,
      credentials_excluded: true
    };
    const receiptId = randomUUID();
    const receipt = { id: receiptId, status: 'restored', ...report, created_at: stamp };
    statements.push({
      sql: 'INSERT INTO migration_runs(id,owner_id,bundle_hash,status,report_json,receipt_json,created_at,updated_at) VALUES(?,?,?,\'restored\',?,?,?,?)',
      params: [receiptId,ownerId,decoded.bundleHash,canonicalJson(report),canonicalJson(receipt),stamp,stamp],
      expectChanges: 1
    });

    const checks = [
      { sql: 'SELECT id FROM owners WHERE id=?', params: [ownerId], mode: 'all', expectRows: 1, code: 'OWNER_NOT_FOUND', message: 'The target account does not exist.' },
      ...buildConflictChecks(validated.tables, ownerId).map((check) => ({
        sql: check.sql,
        params: check.params,
        mode: 'all',
        expectRows: 0,
        code: 'RESTORE_CONFLICT',
        message: 'Conflicting records exist in table ' + check.table + '.'
      }))
    ];
    let result;
    try {
      result = await this.db.atomicBatch({
        guard: {
          sql: 'SELECT id,status,report_json,receipt_json FROM migration_runs WHERE owner_id=? AND bundle_hash=?',
          params: [ownerId,decoded.bundleHash],
          mode: 'get'
        },
        checks,
        statements
      });
    } catch (error) {
      if (error.code === 'OWNER_NOT_FOUND') throw new BackupServiceError('owner_not_found', 'The target account does not exist.');
      if (error.code === 'RESTORE_CONFLICT' || /constraint failed/i.test(error.message || '')) {
        throw new BackupServiceError('restore_conflict', 'The bundle conflicts with existing records.');
      }
      throw error;
    }
    if (result.skipped) {
      return {
        status: 'noop',
        bundleHash: decoded.bundleHash,
        targetOwnerId: ownerId,
        receipt: parseReceipt(result.guard?.receipt_json)
      };
    }
    return {
      status: 'restored',
      bundleHash: decoded.bundleHash,
      targetOwnerId: ownerId,
      importedCounts,
      interruptedJobs: transformed.interruptedJobs,
      receipt
    };
  }

  bundleLimits() {
    return {
      maxTotalBytes: this.limits.maxTotalBytes,
      maxEntries: this.limits.maxEntries,
      maxCompressionRatio: this.limits.maxCompressionRatio
    };
  }
}

function encodeContainer(manifest, files, limits) {
  const header = Buffer.from(canonicalJson({ container: CONTAINER_VERSION, manifest }), 'utf8');
  if (header.length > limits.maxManifestBytes || header.length > 0xffffffff) {
    throw new BackupServiceError('manifest_limit_exceeded', 'The bundle manifest exceeds the configured limit.');
  }
  const total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (total > limits.maxTotalBytes) throw new BackupServiceError('total_size_limit_exceeded', 'The bundle exceeds the configured uncompressed byte limit.');
  const headerLength = Buffer.allocUnsafe(4);
  headerLength.writeUInt32BE(header.length);
  return Buffer.concat([CONTAINER_MAGIC,headerLength,header,...files.map((file) => Buffer.from(file.bytes))]);
}

function decodeContainer(input, limits) {
  let bytes;
  if (Buffer.isBuffer(input)) bytes = input;
  else if (input instanceof Uint8Array) bytes = Buffer.from(input.buffer,input.byteOffset,input.byteLength);
  else if (input instanceof ArrayBuffer) bytes = Buffer.from(input);
  else throw new BackupServiceError('invalid_container', 'Bundle input must be binary bytes.');
  const maximum = limits.maxTotalBytes + limits.maxManifestBytes + CONTAINER_MAGIC.length + 4;
  if (bytes.length > maximum) throw new BackupServiceError('container_limit_exceeded', 'Bundle exceeds the configured container byte limit.');
  if (bytes.length < CONTAINER_MAGIC.length + 4 || !bytes.subarray(0,CONTAINER_MAGIC.length).equals(CONTAINER_MAGIC)) {
    throw new BackupServiceError('invalid_container', 'Bundle container magic or version is invalid.');
  }
  const headerLength = bytes.readUInt32BE(CONTAINER_MAGIC.length);
  const headerStart = CONTAINER_MAGIC.length + 4;
  const bodyStart = headerStart + headerLength;
  if (!headerLength || headerLength > limits.maxManifestBytes || bodyStart > bytes.length) {
    throw new BackupServiceError('invalid_container', 'Bundle header length is invalid.');
  }
  let header;
  try {
    const headerBytes = bytes.subarray(headerStart,bodyStart);
    const headerText = headerBytes.toString('utf8');
    if (!Buffer.from(headerText,'utf8').equals(headerBytes)) throw new Error('invalid utf8');
    header = JSON.parse(headerText);
  } catch {
    throw new BackupServiceError('invalid_container', 'Bundle header is not valid UTF-8 JSON.');
  }
  if (!isPlainObject(header) || Object.keys(header).sort().join(',') !== 'container,manifest' || header.container !== CONTAINER_VERSION) {
    throw new BackupServiceError('unsupported_container', 'Bundle container version is unsupported.');
  }
  const summary = validateBundleManifest(header.manifest, {
    maxTotalBytes: limits.maxTotalBytes,
    maxEntries: limits.maxEntries,
    maxCompressionRatio: limits.maxCompressionRatio
  });
  const expectedLength = bodyStart + summary.totalBytes;
  if (expectedLength !== bytes.length) throw new BackupServiceError('container_length_mismatch', 'Bundle member bytes do not match the manifest totals.');
  const files = [];
  let offset = bodyStart;
  for (const entry of header.manifest.entries) {
    const end = offset + entry.byteLength;
    files.push({ path: entry.path, bytes: bytes.subarray(offset,end) });
    offset = end;
  }
  verifyBundleFiles(header.manifest, files, {
    maxTotalBytes: limits.maxTotalBytes,
    maxEntries: limits.maxEntries,
    maxCompressionRatio: limits.maxCompressionRatio
  });
  return { manifest: header.manifest, files, bundleHash: sha256(bytes) };
}

function parseJsonMember(bytes) {
  try {
    const text = bytes.toString('utf8');
    if (!Buffer.from(text,'utf8').equals(bytes)) throw new Error('invalid utf8');
    return JSON.parse(text);
  } catch {
    throw new BackupServiceError('invalid_data_member', 'The application data member is not valid UTF-8 JSON.');
  }
}

function validatePortableData(data, manifest) {
  if (!isPlainObject(data) || data.format !== DATA_FORMAT || !Number.isSafeInteger(data.schemaVersion) || data.schemaVersion < 1 || data.schemaVersion > WEB_SCHEMA_VERSION || !isPlainObject(data.tables)) {
    throw new BackupServiceError('unsupported_data_schema', 'The application data schema is unsupported.');
  }
  const versionedTableNames = data.schemaVersion === 1 ? V1_TABLE_NAMES : data.schemaVersion === 2 ? V2_TABLE_NAMES : data.schemaVersion === 3 ? V3_TABLE_NAMES : data.schemaVersion === 4 ? V4_TABLE_NAMES : data.schemaVersion < 7 ? V6_TABLE_NAMES : data.schemaVersion < 9 ? V8_TABLE_NAMES : data.schemaVersion === 9 ? V9_TABLE_NAMES : TABLE_NAMES;
  const provided = Object.keys(data.tables).sort();
  const expected = [...versionedTableNames].sort();
  if (provided.join('\n') !== expected.join('\n')) {
    throw new BackupServiceError('invalid_table_set', 'The bundle application table set does not match this schema.');
  }
  const sourceTables = {
    ...data.tables,
    ...(data.schemaVersion === 1 ? { authoring_command_receipts: [], story_lifecycle_receipts: [] } : {}),
    ...(data.schemaVersion < 3 ? { artifact_alias_lifecycle_receipts: [], template_lifecycle_receipts: [] } : {}),
    ...(data.schemaVersion < 4 ? { assistant_responses: [], assistant_operations: [] } : {}),
    ...(data.schemaVersion < 5 ? { checkpoint_create_receipts: [] } : {}),
    ...(data.schemaVersion < 7 ? { checkpoint_operation_receipts: [] } : {}),
    ...(data.schemaVersion < 10 ? { story_turn_undo_receipts: [] } : {}),
    ...(data.schemaVersion < 3 ? {
      artifact_aliases: data.tables.artifact_aliases.map((row) => ({ ...row, deleted_at: null, metadata_revision: 1 })),
      character_templates: data.tables.character_templates.map((row) => ({ ...row, deleted_at: null, metadata_revision: 1 }))
    } : {})
  };
  const provenManualCheckpoints = new Set();
  for (const receiptRow of sourceTables.checkpoint_create_receipts) {
    if (!isPlainObject(receiptRow) || typeof receiptRow.story_id !== 'string' || typeof receiptRow.receipt_json !== 'string') continue;
    try {
      const receipt = JSON.parse(receiptRow.receipt_json);
      if (isPlainObject(receipt) && typeof receipt.id === 'string' && receipt.id) {
        provenManualCheckpoints.add(canonicalJson([receiptRow.story_id, receipt.id]));
      }
    } catch {}
  }
  if (data.schemaVersion < 9) {
    sourceTables.checkpoint_provenance = sourceTables.checkpoints.map((checkpoint) => ({
      checkpoint_id: checkpoint.id,
      session_id: checkpoint.session_id,
      origin: provenManualCheckpoints.has(canonicalJson([checkpoint.session_id, checkpoint.id])) ? 'manual' : 'legacy_unknown'
    }));
  }
  const tables = Object.create(null);
  const counts = Object.create(null);
  for (const table of TABLE_NAMES) {
    const rows = sourceTables[table];
    if (!Array.isArray(rows)) throw new BackupServiceError('invalid_table_data', 'A bundle table is not an array.', { table });
    const spec = TABLE_SPECS[table];
    tables[table] = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!isPlainObject(row)) throw new BackupServiceError('invalid_row', 'A bundle table row is not an object.', { table, index });
      const redacted = redactSensitiveFields(row);
      if (redacted.removedSensitiveFields.length) {
        throw new BackupServiceError('secret_material_present', 'The bundle contains a prohibited sensitive field.', { table, index });
      }
      const allowedColumns = spec.columns.filter((column) => !(table === 'connections' && column === 'secret_ref') && !(table === 'job_batches' && data.schemaVersion < 6 && column.startsWith('repair_')) && !(table === 'checkpoints' && data.schemaVersion < 7 && column === 'metadata_version') && !(table === 'authoring_command_receipts' && data.schemaVersion < 8 && column === 'undo_data_json'));
      const actualColumns = Object.keys(row).sort();
      if (actualColumns.join('\n') !== [...allowedColumns].sort().join('\n')) {
        throw new BackupServiceError('invalid_row_columns', 'A bundle row has missing or unsupported columns.', { table, index });
      }
      if (OWNER_TABLES.has(table) && row.owner_id !== PORTABLE_OWNER) {
        throw new BackupServiceError('invalid_owner_mapping', 'Bundle owner values must use the portable owner marker.', { table, index });
      }
      if (table === 'connections') validatePortableConnectionUrl(row.base_url);
      for (const column of JSON_COLUMNS) {
        if (!Object.hasOwn(row,column)) continue;
        let parsed;
        try { parsed = JSON.parse(row[column]); }
        catch { throw new BackupServiceError('invalid_json_column', 'A bundle JSON column is invalid.', { table, index, column }); }
        const safe = redactPortableJson(parsed);
        if (safe.removedSensitiveFields.length) {
          throw new BackupServiceError('secret_material_present', 'The bundle contains prohibited sensitive JSON fields.', { table, index, column });
        }
      }
      const normalizedRow = { ...row };
      if (table === 'checkpoints' && data.schemaVersion < 7) normalizedRow.metadata_version = 1;
      if (table === 'checkpoint_provenance') {
        const hasCreationProof = provenManualCheckpoints.has(canonicalJson([normalizedRow.session_id, normalizedRow.checkpoint_id]));
        if (!['manual','legacy_unknown'].includes(normalizedRow.origin)) {
          throw new BackupServiceError('checkpoint_origin_invalid', 'A checkpoint has an unsupported origin.', { table, index });
        } else if (normalizedRow.origin === 'manual' && !hasCreationProof) {
          throw new BackupServiceError('checkpoint_origin_unproven', 'A manual checkpoint is missing a matching creation receipt.', { table, index });
        } else if (hasCreationProof) normalizedRow.origin = 'manual';
      }
      if (table === 'job_batches' && data.schemaVersion < 6) Object.assign(normalizedRow, {
        repair_status: null,
        repair_request_json: null,
        repair_result_json: null,
        repair_error_json: null
      });
      if (table === 'authoring_command_receipts' && data.schemaVersion < 8) normalizedRow.undo_data_json = '{}';
      tables[table].push(normalizedRow);
    }
    counts[table] = rows.length;
    validateUniqueKeysWithinBundle(table, tables[table]);
  }
  assertReferences(tables);
  const blobHashes = collectBlobHashes(tables);
  counts.blobs = blobHashes.length;
  if (manifest) {
    const manifestCounts = manifest.objectCounts;
    const countNames = Object.keys(manifestCounts).sort();
    if (countNames.join('\n') !== [...versionedTableNames,'blobs'].sort().join('\n')) {
      throw new BackupServiceError('object_counts_mismatch', 'Manifest object counts do not match the supported application tables.');
    }
    for (const name of [...versionedTableNames,'blobs']) {
      if (manifestCounts[name] !== counts[name]) throw new BackupServiceError('object_counts_mismatch', 'Manifest object counts do not match the application data.', { table: name });
    }
  }
  return { tables, counts, blobHashes };
}

function validateUniqueKeysWithinBundle(table, rows) {
  const spec = TABLE_SPECS[table];
  const groups = [...(spec.primary || []),...(spec.unique || [])];
  for (const columns of groups) {
    const seen = new Set();
    for (const row of rows) {
      const values = columns.map((column) => row[column]);
      if (values.some((value) => value == null)) {
        if (spec.primary?.includes(columns)) throw new BackupServiceError('invalid_primary_key', 'A bundle row is missing a primary key value.', { table, key: columns.join(',') });
        continue;
      }
      for (let index = 0; index < columns.length; index += 1) {
        const column = columns[index];
        const value = values[index];
        const valid = STRING_KEY_COLUMNS.has(column)
          ? typeof value === 'string' && value.length > 0 && value.length <= 4096
          : typeof value === 'string'
            ? value.length > 0 && value.length <= 4096
            : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
        if (!valid) throw new BackupServiceError('invalid_primary_key', 'A bundle row has a malformed identity value.', { table, key: columns.join(',') });
      }
      const key = canonicalJson(values);
      if (seen.has(key)) throw new BackupServiceError('duplicate_bundle_id', 'The bundle contains colliding keys within a table.', { table, key: columns.join(',') });
      seen.add(key);
    }
  }
}

function assertReferences(tables) {
  const byId = Object.create(null);
  for (const table of TABLE_NAMES) {
    const primary=TABLE_SPECS[table].primary?.[0]||['id'];
    if(primary.length===1)byId[table]=new Set(tables[table].filter((row)=>typeof row[primary[0]]==='string').map((row)=>row[primary[0]]));
    else byId[table]=new Set(tables[table].map((row)=>tupleKey(primary.map((column)=>row[column]))));
  }
  const requireId = (table, id, sourceTable, field, nullable = false) => {
    if (nullable && id == null) return;
    if (typeof id !== 'string' || !byId[table].has(id)) {
      throw new BackupServiceError('missing_reference', 'A bundle row references an object that is not included.', { table: sourceTable, field });
    }
  };
  for (const row of tables.workspace_documents) {
    requireId('workspaces',row.workspace_id,'workspace_documents','workspace_id');
    requireId('documents',row.document_id,'workspace_documents','document_id');
  }
  for (const row of tables.chapters) requireId('documents',row.document_id,'chapters','document_id');
  for (const row of tables.reader_progress) {
    requireId('workspaces',row.workspace_id,'reader_progress','workspace_id');
    requireId('documents',row.document_id,'reader_progress','document_id');
  }
  for (const row of tables.bookmarks) {
    requireId('workspaces',row.workspace_id,'bookmarks','workspace_id');
    requireId('documents',row.document_id,'bookmarks','document_id');
  }
  for (const row of tables.conversations) requireId('workspaces',row.workspace_id,'conversations','workspace_id');
  for (const row of tables.chat_messages) requireId('conversations',row.conversation_id,'chat_messages','conversation_id');
  for (const row of tables.archives) requireId('workspaces',row.workspace_id,'archives','workspace_id');
  for (const row of tables.workspace_ai_profiles) requireId('workspaces',row.workspace_id,'workspace_ai_profiles','workspace_id');
  for (const row of tables.source_versions) requireId('documents',row.document_id,'source_versions','document_id');
  for (const row of tables.source_chapters) requireId('source_versions',row.source_version_id,'source_chapters','source_version_id');
  for (const row of tables.artifacts) requireId('documents',row.document_id,'artifacts','document_id');
  for (const row of tables.artifact_aliases) {
    requireId('documents',row.document_id,'artifact_aliases','document_id');
    requireId('artifacts',row.artifact_id,'artifact_aliases','artifact_id');
  }
  const artifactAliasKeys=new Set(tables.artifact_aliases.map((row)=>tupleKey([row.document_id,row.logical_key])));
  for(const row of tables.artifact_alias_lifecycle_receipts){
    requireId('documents',row.document_id,'artifact_alias_lifecycle_receipts','document_id');
    if(!artifactAliasKeys.has(tupleKey([row.document_id,row.logical_key])))throw new BackupServiceError('missing_reference','An artifact alias receipt references an alias that is not included.',{table:'artifact_alias_lifecycle_receipts',field:'logical_key'});
  }
  for(const row of tables.template_lifecycle_receipts)requireId('character_templates',row.template_id,'template_lifecycle_receipts','template_id');
  for (const row of tables.template_revisions) requireId('character_templates',row.template_id,'template_revisions','template_id');
  for (const row of tables.generation_candidates) requireId('documents',row.document_id,'generation_candidates','document_id');
  for (const row of tables.session_characters) {
    requireId('sessions',row.session_id,'session_characters','session_id');
    requireId('session_revisions',row.revision_id,'session_characters','revision_id');
  }
  for (const row of tables.sessions) {
    requireId('workspaces',row.workspace_id,'sessions','workspace_id');
    requireId('documents',row.document_id,'sessions','document_id');
    requireId('source_versions',row.source_version_id,'sessions','source_version_id');
    requireId('session_revisions',row.current_revision_id,'sessions','current_revision_id',true);
  }
  for (const row of tables.session_revisions) requireId('sessions',row.session_id,'session_revisions','session_id');
  for (const row of tables.turn_receipts) {
    requireId('sessions',row.session_id,'turn_receipts','session_id');
    requireId('session_revisions',row.revision_id,'turn_receipts','revision_id',true);
  }
  for (const row of tables.authoring_command_receipts) {
    requireId('sessions',row.story_id,'authoring_command_receipts','story_id');
    requireId('session_revisions',row.revision_id,'authoring_command_receipts','revision_id');
  }
  for (const row of tables.story_lifecycle_receipts) requireId('sessions',row.story_id,'story_lifecycle_receipts','story_id');
  for (const row of tables.story_turn_undo_receipts) {
    requireId('sessions',row.story_id,'story_turn_undo_receipts','story_id');
    requireId('session_revisions',row.after_head_revision_id,'story_turn_undo_receipts','after_head_revision_id');
  }
  for (const row of tables.assistant_responses) requireId('sessions',row.session_id,'assistant_responses','session_id');
  for (const row of tables.assistant_operations) {
    requireId('sessions',row.session_id,'assistant_operations','session_id');
    requireId('assistant_responses',row.response_id,'assistant_operations','response_id');
    requireId('jobs',row.job_id,'assistant_operations','job_id',true);
  }
  for (const row of tables.checkpoints) {
    requireId('sessions',row.session_id,'checkpoints','session_id');
    requireId('session_revisions',row.revision_id,'checkpoints','revision_id');
  }
  const checkpointIdsWithProvenance = new Set();
  for (const row of tables.checkpoint_provenance) {
    requireId('checkpoints',row.checkpoint_id,'checkpoint_provenance','checkpoint_id');
    requireId('sessions',row.session_id,'checkpoint_provenance','session_id');
    const checkpoint = tables.checkpoints.find((item) => item.id === row.checkpoint_id);
    if (checkpoint.session_id !== row.session_id) throw new BackupServiceError('checkpoint_provenance_mismatch', 'Checkpoint provenance refers to a different story.', { table:'checkpoint_provenance', field:'session_id' });
    checkpointIdsWithProvenance.add(row.checkpoint_id);
  }
  if (checkpointIdsWithProvenance.size !== tables.checkpoints.length) throw new BackupServiceError('checkpoint_provenance_missing', 'Every checkpoint must have one provenance record.', { table:'checkpoint_provenance' });
  for (const row of tables.checkpoint_create_receipts) requireId('sessions',row.story_id,'checkpoint_create_receipts','story_id');
  for (const row of tables.checkpoint_operation_receipts) requireId('sessions',row.story_id,'checkpoint_operation_receipts','story_id');
  for (const row of tables.navigation_refs) {
    requireId('sessions',row.session_id,'navigation_refs','session_id');
    requireId('session_revisions',row.revision_id,'navigation_refs','revision_id');
  }
  for (const row of tables.job_batches) requireId('jobs',row.job_id,'job_batches','job_id');
  for (const row of tables.job_events) requireId('jobs',row.job_id,'job_events','job_id');
  for (const row of tables.provider_attempts) requireId('jobs',row.job_id,'provider_attempts','job_id');
  for (const row of tables.usage_records) {
    requireId('workspaces',row.workspace_id,'usage_records','workspace_id',true);
    requireId('jobs',row.job_id,'usage_records','job_id',true);
    requireId('provider_attempts',row.attempt_id,'usage_records','attempt_id',true);
  }
  for (const row of tables.document_chunks) requireId('documents',row.document_id,'document_chunks','document_id');
  for (const row of tables.embedding_variants) requireId('documents',row.document_id,'embedding_variants','document_id');
  for (const row of tables.embedding_vectors) {
    requireId('embedding_variants',row.variant_id,'embedding_vectors','variant_id');
    const chunk = tables.document_chunks.some((item) => item.id === row.chunk_id);
    if (!chunk) throw new BackupServiceError('missing_reference','A bundle row references an object that is not included.',{ table:'embedding_vectors',field:'chunk_id' });
  }
  for (const row of tables.index_checkpoints) requireId('embedding_variants',row.variant_id,'index_checkpoints','variant_id');
  for (const row of tables.media_legacy_refs) requireId('media_objects',row.media_id,'media_legacy_refs','media_id',true);

  // Validate denormalized keys that SQLite intentionally leaves without foreign keys.
  const chapterKeys = new Set(tables.chapters.map((row) => tupleKey([row.document_id,row.source_revision,row.chapter_index,row.id])));
  for (const row of tables.document_chunks) {
    if (!chapterKeys.has(tupleKey([row.document_id,row.source_revision,row.chapter_index,row.chapter_id]))) {
      throw new BackupServiceError('missing_reference','A bundle row references an object that is not included.',{ table:'document_chunks',field:'chapter_id' });
    }
  }
  for (const row of tables.turn_receipts) {
    if (row.revision_id != null) {
      const revision = tables.session_revisions.find((item) => item.id === row.revision_id);
      if (!revision || revision.session_id !== row.session_id) throw new BackupServiceError('missing_reference','A bundle row references an object that is not included.',{ table:'turn_receipts',field:'revision_id' });
    }
  }
  for (const row of tables.authoring_command_receipts) {
    const revision = tables.session_revisions.find((item) => item.id === row.revision_id);
    if (!revision || revision.session_id !== row.story_id) throw new BackupServiceError('missing_reference','An authoring receipt references a revision from another story.',{ table:'authoring_command_receipts',field:'revision_id' });
  }
  for (const row of tables.checkpoints) {
    const revision = tables.session_revisions.find((item) => item.id === row.revision_id);
    if (!revision || revision.session_id !== row.session_id) throw new BackupServiceError('missing_reference','A bundle row references an object that is not included.',{ table:'checkpoints',field:'revision_id' });
  }
  for (const row of tables.navigation_refs) {
    const revision = tables.session_revisions.find((item) => item.id === row.revision_id);
    if (!revision || revision.session_id !== row.session_id) throw new BackupServiceError('missing_reference','A bundle row references an object that is not included.',{ table:'navigation_refs',field:'revision_id' });
  }
  for (const row of tables.sessions) {
    if (row.current_revision_id != null) {
      const revision = tables.session_revisions.find((item) => item.id === row.current_revision_id);
      if (!revision || revision.session_id !== row.id) throw new BackupServiceError('missing_reference','A bundle row references an object that is not included.',{ table:'sessions',field:'current_revision_id' });
    }
  }
}

function collectBlobHashes(tables) {
  const hashes = new Set();
  for (const [table,columns] of Object.entries(BLOB_COLUMNS)) {
    for (const row of tables[table]) {
      for (const column of columns) {
        const hash = row[column];
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
          throw new BackupServiceError('invalid_blob_hash', 'A blob reference has an invalid SHA-256 digest.', { table, column });
        }
        hashes.add(hash);
      }
    }
  }
  return [...hashes].sort();
}

function validateBlobMembers(files, tables) {
  const expected = new Set(collectBlobHashes(tables));
  const actual = new Map();
  for (const file of files) {
    if (file.path === 'data/records.json') continue;
    if (!file.path.startsWith('blobs/')) throw new BackupServiceError('unexpected_bundle_member', 'The bundle contains an unsupported member path.', { path: file.path });
    const hash = file.path.slice('blobs/'.length);
    if (!/^[a-f0-9]{64}$/.test(hash) || actual.has(hash)) throw new BackupServiceError('invalid_blob_member', 'A bundle blob member path is invalid or duplicated.');
    if (sha256(file.bytes) !== hash) throw new BackupServiceError('blob_hash_mismatch', 'A bundle blob member failed its content-addressed hash check.', { blobHash: hash });
    actual.set(hash,file.bytes);
  }
  for (const hash of expected) if (!actual.has(hash)) throw new BackupServiceError('missing_blob', 'A referenced blob is missing from the bundle.', { blobHash: hash });
  for (const hash of actual.keys()) if (!expected.has(hash)) throw new BackupServiceError('unreferenced_blob', 'The bundle contains an unreferenced blob.', { blobHash: hash });
  return actual;
}

function buildConflictChecks(tables, ownerId) {
  const checks = [];
  for (const table of TABLE_NAMES) {
    const spec = TABLE_SPECS[table];
    const groups = [
      ...(spec.primary || []).map((columns) => ({ columns, primary: true })),
      ...(spec.unique || []).map((columns) => ({ columns, primary: false }))
    ];
    for (const group of groups) {
      const uniqueRows = new Map();
      for (const sourceRow of tables[table]) {
        const row = mapOwner(sourceRow,ownerId);
        const values = group.columns.map((column) => row[column]);
        if (values.some((value) => value == null)) {
          if (!group.primary) continue;
          throw new BackupServiceError('invalid_primary_key', 'A bundle row is missing a primary key value.', { table, key: group.columns.join(',') });
        }
        uniqueRows.set(canonicalJson(values), values);
      }
      const values = [...uniqueRows.values()];
      const width = group.columns.length;
      const chunkSize = Math.max(1,Math.floor(2000 / width));
      for (let offset = 0; offset < values.length; offset += chunkSize) {
        const chunk = values.slice(offset,offset + chunkSize);
        const placeholders = chunk.map(() => '(' + group.columns.map(() => '?').join(',') + ')');
        const predicate = width === 1
          ? group.columns[0] + ' IN (' + chunk.map(() => '?').join(',') + ')'
          : '(' + group.columns.join(',') + ') IN (VALUES ' + placeholders.join(',') + ')';
        checks.push({
          table,
          key: group.columns.join(','),
          sql: 'SELECT 1 AS conflict FROM ' + table + ' WHERE ' + predicate + ' LIMIT 1',
          params: chunk.flat()
        });
      }
    }
  }
  return checks;
}

function prepareRowsForRestore(sourceTables, ownerId, stamp) {
  const tables = Object.create(null);
  for (const table of TABLE_NAMES) tables[table] = sourceTables[table].map((row) => mapOwner(row,ownerId));
  const jobStatuses = new Map();
  const interruptedJobs = [];
  for (const job of tables.jobs) {
    if (!NON_TERMINAL_JOB_STATUSES.has(job.status)) continue;
    const oldStatus = job.status;
    job.status = oldStatus === 'queued' ? 'cancelled' : 'interrupted_unknown';
    job.cancel_requested = 1;
    job.updated_at = stamp;
    jobStatuses.set(job.id,job.status);
    interruptedJobs.push({ id: job.id, from: oldStatus, to: job.status });
  }
  for (const batch of tables.job_batches) {
    if (batch.status === 'queued') batch.status = 'cancelled';
    else if (batch.status === 'running' || batch.status === 'validating') batch.status = 'interrupted_unknown';
    if (batch.status === 'cancelled' || batch.status === 'interrupted_unknown') batch.updated_at = stamp;
    if (batch.repair_status === 'requesting') batch.repair_status = 'interrupted_unknown';
  }
  for (const attempt of tables.provider_attempts) {
    if (attempt.status === 'running') {
      attempt.status = 'unknown';
      attempt.finished_at = attempt.finished_at || stamp;
    }
  }
  for (const receipt of tables.turn_receipts) {
    const jobStatus = receipt.job_id ? jobStatuses.get(receipt.job_id) : null;
    if (jobStatus) {
      receipt.status = jobStatus;
      receipt.updated_at = stamp;
    } else if (receipt.status === 'queued') {
      receipt.status = 'cancelled';
      receipt.updated_at = stamp;
    } else if (receipt.status === 'running' || receipt.status === 'validating') {
      receipt.status = 'interrupted_unknown';
      receipt.updated_at = stamp;
    }
  }
  for (const operation of tables.assistant_operations) {
    if (!['queued','running','validating'].includes(operation.status)) continue;
    operation.status = operation.status === 'queued' ? 'cancelled' : 'unknown';
    operation.error_json = canonicalJson({ code: 'bundle_restore_no_replay', message: '恢复的助手操作不会自动重放。' });
    operation.updated_at = stamp;
  }
  for (const job of interruptedJobs) {
    tables.job_events.push({
      owner_id: ownerId,
      job_id: job.id,
      event_type: job.to,
      payload_json: canonicalJson({ status: job.to, reason: 'bundle_restore_no_replay' }),
      created_at: stamp
    });
  }
  for (const connection of tables.connections) connection.secret_ref = null;
  // event_id is a database-global sequence; restoring into a multi-account DB allocates fresh ids.
  for (const event of tables.job_events) delete event.event_id;
  return { tables, interruptedJobs };
}

function mapOwner(row, ownerId) {
  const result = { ...row };
  if (Object.hasOwn(result,'owner_id')) result.owner_id = ownerId;
  return result;
}

function requireOwnerId(ownerId) {
  if (typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 256) {
    throw new BackupServiceError('invalid_owner_id', 'A target account ID is required.');
  }
}

function parseReceipt(value) {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function redactPortableJson(value) {
  const base = redactSensitiveFields(value);
  const removed = [...base.removedSensitiveFields];
  function visit(item,pointer) {
    if (Array.isArray(item)) return item.map((child,index) => visit(child,pointer + '/' + index));
    if (!isPlainObject(item)) return item;
    const result = Object.create(null);
    for (const [key,child] of Object.entries(item)) {
      const path = pointer + '/' + escapePointer(key);
      if (hasSecretLikeName(key)) {
        removed.push(path);
        continue;
      }
      result[key] = visit(child,path);
    }
    return result;
  }
  return { value: visit(base.value,''), removedSensitiveFields:[...new Set(removed)].sort() };
}

function hasSecretLikeName(key) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g,'');
  return normalized.includes('apikey')
    || normalized.includes('authorization')
    || normalized.includes('password')
    || normalized.includes('secret')
    || normalized.includes('credential')
    || normalized.includes('privatekey')
    || normalized === 'token'
    || normalized.endsWith('token');
}

function validatePortableConnectionUrl(value) {
  try {
    const parsed = new URL(value);
    if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('unsafe');
  } catch {
    throw new BackupServiceError('unsafe_connection_url', 'A connection URL contains unsupported credential or query material.');
  }
}

function escapePointer(value) { return value.replaceAll('~','~0').replaceAll('/','~1'); }
function tupleKey(values) { return canonicalJson(values); }
function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
