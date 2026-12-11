PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owners (
  id TEXT PRIMARY KEY,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  byte_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  normalizer_version TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  encoding TEXT NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_owner_idx ON documents(owner_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS workspace_documents (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, document_id)
);
CREATE TABLE IF NOT EXISTS chapters (
  id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_revision TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  blob_hash TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  codepoint_length INTEGER NOT NULL,
  PRIMARY KEY(document_id, source_revision, chapter_index),
  UNIQUE(document_id, source_revision, id)
);
CREATE INDEX IF NOT EXISTS chapters_document_order_idx ON chapters(document_id, source_revision, chapter_index);
CREATE TABLE IF NOT EXISTS reader_progress (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  offset_codepoint INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, workspace_id, document_id, device_id)
);
CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chapter_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(owner_id, workspace_id, document_id, chapter_index)
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  source_conversation_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_messages_order_idx ON chat_messages(conversation_id, created_at, id);
CREATE TABLE IF NOT EXISTS archives (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source_conversation_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_ai_profiles (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_connection_id TEXT,
  rewrite_connection_id TEXT,
  embedding_connection_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS preferences (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, key)
);

CREATE TABLE IF NOT EXISTS source_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  original_blob_hash TEXT NOT NULL,
  original_codec TEXT NOT NULL,
  legacy_hash TEXT,
  canonical_hash TEXT NOT NULL,
  normalizer_version TEXT NOT NULL,
  chapter_count INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(document_id, revision)
);
CREATE TABLE IF NOT EXISTS source_chapters (
  id TEXT NOT NULL,
  source_version_id TEXT NOT NULL REFERENCES source_versions(id) ON DELETE CASCADE,
  chapter_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  normalized_blob_hash TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  codepoint_length INTEGER NOT NULL,
  PRIMARY KEY(source_version_id, chapter_index),
  UNIQUE(source_version_id, id)
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  logical_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(document_id, logical_key, revision)
);
CREATE TABLE IF NOT EXISTS artifact_aliases (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  logical_key TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  metadata_revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(document_id, logical_key)
);
CREATE TABLE IF NOT EXISTS artifact_alias_lifecycle_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  logical_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('delete','restore')),
  request_hash TEXT NOT NULL,
  metadata_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,document_id,logical_key,request_id),
  FOREIGN KEY(document_id,logical_key) REFERENCES artifact_aliases(document_id,logical_key) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS character_templates (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  current_revision INTEGER NOT NULL,
  deleted_at TEXT,
  metadata_revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS template_lifecycle_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  template_id TEXT NOT NULL REFERENCES character_templates(id) ON DELETE RESTRICT,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('delete','restore')),
  request_hash TEXT NOT NULL,
  metadata_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,template_id,request_id)
);
CREATE TABLE IF NOT EXISTS template_revisions (
  template_id TEXT NOT NULL REFERENCES character_templates(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(template_id, revision)
);
CREATE TABLE IF NOT EXISTS generation_candidates (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  source_revision TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_characters (
  session_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY(session_id, revision_id, character_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  source_version_id TEXT NOT NULL REFERENCES source_versions(id) ON DELETE RESTRICT,
  current_revision_id TEXT,
  current_branch_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  generation_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS session_revisions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  parent_revision_id TEXT,
  kind TEXT NOT NULL,
  state_json TEXT NOT NULL,
  canonical_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, branch_id, revision)
);
CREATE INDEX IF NOT EXISTS session_revisions_parent_idx ON session_revisions(parent_revision_id);
CREATE TABLE IF NOT EXISTS turn_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  job_id TEXT,
  revision_id TEXT REFERENCES session_revisions(id),
  receipt_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, session_id, turn_id)
);

CREATE TABLE IF NOT EXISTS story_turn_undo_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  story_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  target_turn_id TEXT NOT NULL,
  target_turn_revision_id TEXT NOT NULL REFERENCES session_revisions(id) ON DELETE RESTRICT,
  restored_from_revision_id TEXT NOT NULL REFERENCES session_revisions(id) ON DELETE RESTRICT,
  before_head_revision_id TEXT NOT NULL REFERENCES session_revisions(id) ON DELETE RESTRICT,
  after_head_revision_id TEXT NOT NULL REFERENCES session_revisions(id) ON DELETE RESTRICT,
  next_active_turn_id TEXT,
  next_active_turn_revision_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, story_id, request_id)
);
CREATE INDEX IF NOT EXISTS story_turn_undo_target_idx ON story_turn_undo_receipts(owner_id, story_id, target_turn_id);

CREATE TABLE IF NOT EXISTS authoring_command_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  story_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  command_ids_json TEXT NOT NULL,
  revision_id TEXT NOT NULL REFERENCES session_revisions(id) ON DELETE RESTRICT,
  undo_data_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, story_id, request_id)
);

CREATE TABLE IF NOT EXISTS story_lifecycle_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  story_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('delete','restore')),
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, story_id, request_id)
);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES session_revisions(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  metadata_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS checkpoint_provenance (
  checkpoint_id TEXT PRIMARY KEY REFERENCES checkpoints(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  origin TEXT NOT NULL DEFAULT 'legacy_unknown' CHECK(origin IN ('manual','legacy_unknown'))
);
CREATE TABLE IF NOT EXISTS checkpoint_create_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  story_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, story_id, request_id)
);
CREATE TABLE IF NOT EXISTS checkpoint_operation_receipts (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  story_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('rename','delete','restore')),
  checkpoint_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,story_id,request_id)
);
CREATE TABLE IF NOT EXISTS navigation_refs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  revision_id TEXT NOT NULL REFERENCES session_revisions(id) ON DELETE RESTRICT,
  source_chapter_index INTEGER NOT NULL,
  source_offset INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT,
  error_json TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, idempotency_scope, idempotency_key)
);
CREATE INDEX IF NOT EXISTS jobs_queue_idx ON jobs(status, created_at);
CREATE TABLE IF NOT EXISTS assistant_responses (
  response_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  assistant_turn_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  provider_attempt_id TEXT,
  response_json TEXT NOT NULL,
  response_hash TEXT NOT NULL,
  usage_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(owner_id, session_id, assistant_turn_id, round)
);
CREATE TABLE IF NOT EXISTS assistant_operations (
  operation_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  assistant_turn_id TEXT NOT NULL,
  response_id TEXT NOT NULL REFERENCES assistant_responses(response_id) ON DELETE CASCADE,
  action_ordinal INTEGER NOT NULL,
  wire_call_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL,
  args_json TEXT,
  args_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  context_revision_id TEXT,
  base_epoch INTEGER NOT NULL DEFAULT 0,
  job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
  receipt_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, session_id, assistant_turn_id, response_id, action_ordinal)
);
CREATE INDEX IF NOT EXISTS assistant_operations_job_idx ON assistant_operations(owner_id, job_id, status);
CREATE TABLE IF NOT EXISTS job_batches (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  batch_index INTEGER NOT NULL,
  status TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT,
  error_json TEXT,
  repair_status TEXT,
  repair_request_json TEXT,
  repair_result_json TEXT,
  repair_error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(job_id, batch_index)
);
CREATE TABLE IF NOT EXISTS job_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_attempts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  connection_id TEXT,
  purpose TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  response_fingerprint TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  diagnostics_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
  attempt_id TEXT REFERENCES provider_attempts(id) ON DELETE SET NULL,
  purpose TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
  text TEXT NOT NULL,
  offset_start INTEGER NOT NULL,
  offset_end INTEGER NOT NULL,
  offset_basis TEXT NOT NULL,
  UNIQUE(document_id, source_revision, chapter_index, chunk_index)
);
CREATE TABLE IF NOT EXISTS embedding_variants (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_revision TEXT NOT NULL,
  model TEXT NOT NULL,
  endpoint_fingerprint TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  content_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  legacy_keyspace TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(document_id, source_revision, model, endpoint_fingerprint, content_fingerprint, legacy_keyspace)
);
CREATE TABLE IF NOT EXISTS embedding_vectors (
  variant_id TEXT NOT NULL REFERENCES embedding_variants(id) ON DELETE CASCADE,
  chunk_id TEXT NOT NULL REFERENCES document_chunks(id) ON DELETE CASCADE,
  vector_json TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  PRIMARY KEY(variant_id, chunk_id)
);
CREATE TABLE IF NOT EXISTS index_checkpoints (
  variant_id TEXT PRIMARY KEY REFERENCES embedding_variants(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  completed INTEGER NOT NULL,
  total INTEGER NOT NULL,
  error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  base_url TEXT NOT NULL,
  chat_model TEXT NOT NULL,
  rewrite_model TEXT NOT NULL DEFAULT '',
  embedding_model TEXT NOT NULL DEFAULT '',
  options_json TEXT NOT NULL DEFAULT '{}',
  secret_ref TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connection_secrets (
  secret_ref TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS media_objects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  blob_hash TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  filename TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(owner_id, blob_hash)
);
CREATE TABLE IF NOT EXISTS media_legacy_refs (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  legacy_path TEXT NOT NULL,
  media_id TEXT REFERENCES media_objects(id) ON DELETE SET NULL,
  diagnostic TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(owner_id, legacy_path)
);
CREATE TABLE IF NOT EXISTS migration_runs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  bundle_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  report_json TEXT NOT NULL,
  receipt_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, bundle_hash)
);

CREATE TABLE IF NOT EXISTS story_memory_derived_cache (
  story_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  source_count INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(story_id, branch_id, scope_key)
);

CREATE TABLE IF NOT EXISTS story_auto_memory_compressions (
  story_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  source_count INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(story_id, branch_id, scope_key)
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, datetime('now'));
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (2, datetime('now'));
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (3, datetime('now'));
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (4, datetime('now'));
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (5, datetime('now'));
