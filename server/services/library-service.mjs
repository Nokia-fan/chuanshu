import { randomUUID, createHash } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';
import { findKeywordRanges, textView } from '../../shared/domain/source-text.mjs';
import { readChapters, scanChapters } from './chapter-scan.mjs';

const now = () => new Date().toISOString();
const hashText = (value) => createHash('sha256').update(value).digest('hex');
const codepoints = (value) => Array.from(value);

function cleanName(value, fallback = '未命名') {
  const name = String(value ?? '').trim();
  if (!name || name.length > 240 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(name)) {
    if (fallback) return fallback;
    throw new HttpError(400, 'invalid_name', '名称长度或格式无效。');
  }
  return name;
}

export class LibraryService {
  constructor({ db, blobs }) { this.db = db; this.blobs = blobs; }

  async listWorkspaces(ownerId) {
    return this.db.all(`SELECT w.*,COUNT(DISTINCT wd.document_id) AS document_count,
      COUNT(DISTINCT c.id) AS conversation_count
      FROM workspaces w LEFT JOIN workspace_documents wd ON wd.workspace_id=w.id
      LEFT JOIN conversations c ON c.workspace_id=w.id
      WHERE w.owner_id=? GROUP BY w.id ORDER BY w.updated_at DESC`, [ownerId]);
  }

  async createWorkspace(ownerId, { name, description = '' }) {
    const id = randomUUID();
    const stamp = now();
    const title = cleanName(name, null);
    await this.db.batch([
      { sql: 'INSERT INTO workspaces(id,owner_id,name,description,revision,created_at,updated_at) VALUES(?,?,?,?,1,?,?)', params: [id,ownerId,title,String(description).slice(0,4000),stamp,stamp] },
      { sql: 'INSERT INTO workspace_ai_profiles(workspace_id) VALUES(?)', params: [id] }
    ]);
    return this.getWorkspace(ownerId, id);
  }

  async getWorkspace(ownerId, id) {
    const workspace = await this.db.get('SELECT * FROM workspaces WHERE id=? AND owner_id=?', [id,ownerId]);
    if (!workspace) throw new HttpError(404, 'workspace_not_found', '工作区不存在。');
    return workspace;
  }

  async updateWorkspace(ownerId, id, payload) {
    const current = await this.getWorkspace(ownerId, id);
    if (payload.base_revision != null && Number(payload.base_revision) !== current.revision) throw new HttpError(409, 'revision_conflict', '工作区已在其他页面更新。');
    const name = payload.name == null ? current.name : cleanName(payload.name, null);
    const description = payload.description == null ? current.description : String(payload.description).slice(0,4000);
    const result = await this.db.run('UPDATE workspaces SET name=?,description=?,revision=revision+1,updated_at=? WHERE id=? AND owner_id=? AND revision=?', [name,description,now(),id,ownerId,current.revision]);
    if (!result.changes) throw new HttpError(409, 'revision_conflict', '工作区已在其他页面更新。');
    return this.getWorkspace(ownerId, id);
  }

  async deleteWorkspace(ownerId, id, confirm = false) {
    await this.getWorkspace(ownerId, id);
    const refs = await this.db.get(`SELECT
      (SELECT COUNT(*) FROM sessions WHERE workspace_id=? AND deleted_at IS NULL) AS stories,
      (SELECT COUNT(*) FROM conversations WHERE workspace_id=?) AS conversations,
      (SELECT COUNT(*) FROM workspace_documents WHERE workspace_id=?) AS documents`, [id,id,id]);
    const impact = { stories: refs.stories, conversations: refs.conversations, document_links: refs.documents };
    if (!confirm) return { deleted: false, impact, requires_confirmation: true };
    if (Number(refs.stories) > 0) throw new HttpError(409, 'workspace_has_stories', '工作区内有故事，请先导出或删除故事。', { fieldPath: 'workspace_id' });
    await this.db.run('DELETE FROM workspaces WHERE id=? AND owner_id=?', [id,ownerId]);
    return { deleted: true, impact };
  }

  async listDocuments(ownerId, workspaceId = '') {
    const base = `SELECT d.*,COUNT(DISTINCT wd.workspace_id) AS workspace_count,
      GROUP_CONCAT(DISTINCT wd.workspace_id) AS workspace_ids
      FROM documents d LEFT JOIN workspace_documents wd ON wd.document_id=d.id
      WHERE d.owner_id=?`;
    const params = [ownerId];
    const scope = workspaceId ? ' AND EXISTS (SELECT 1 FROM workspace_documents x WHERE x.document_id=d.id AND x.workspace_id=?)' : '';
    if (workspaceId) params.push(workspaceId);
    const rows = await this.db.all(`${base}${scope} GROUP BY d.id ORDER BY d.updated_at DESC`, params);
    return rows.map((row) => ({
      ...row,
      workspace_ids: row.workspace_ids ? String(row.workspace_ids).split(',').filter(Boolean) : []
    }));
  }

  async getDocument(ownerId, id) {
    const row = await this.db.get('SELECT * FROM documents WHERE id=? AND owner_id=?', [id,ownerId]);
    if (!row) throw new HttpError(404, 'document_not_found', '文档不存在。');
    return row;
  }

  async renameDocument(ownerId, id, payload) {
    const row = await this.getDocument(ownerId, id);
    const title = cleanName(payload.title, null);
    const updated = now();
    const result = await this.db.run('UPDATE documents SET title=?,updated_at=? WHERE id=? AND owner_id=? AND updated_at=?', [title,updated,id,ownerId,row.updated_at]);
    if (!result.changes) throw new HttpError(409, 'revision_conflict', '文档已在其他页面更新。');
    return this.getDocument(ownerId, id);
  }

  async attachDocument(ownerId, workspaceId, documentId) {
    await this.getWorkspace(ownerId, workspaceId);
    await this.getDocument(ownerId, documentId);
    await this.db.run('INSERT OR IGNORE INTO workspace_documents(workspace_id,document_id,created_at) VALUES(?,?,?)', [workspaceId,documentId,now()]);
    return { workspace_id: workspaceId, document_id: documentId };
  }

  async detachDocument(ownerId, workspaceId, documentId) {
    await this.getWorkspace(ownerId, workspaceId);
    await this.getDocument(ownerId, documentId);
    await this.db.run('DELETE FROM workspace_documents WHERE workspace_id=? AND document_id=?', [workspaceId,documentId]);
  }

  async deleteDocument(ownerId, id, confirm = false) {
    const document = await this.getDocument(ownerId, id);
    const impact = await this.db.get(`SELECT
      (SELECT COUNT(*) FROM workspace_documents WHERE document_id=?) AS workspace_links,
      (SELECT COUNT(*) FROM sessions WHERE document_id=? AND deleted_at IS NULL) AS stories,
      (SELECT COUNT(*) FROM source_versions WHERE document_id=?) AS source_versions,
      (SELECT COUNT(*) FROM artifacts WHERE document_id=?) AS artifacts`, [id,id,id,id]);
    const result = { document_id: id, title: document.title, impact, requires_confirmation: !confirm };
    if (!confirm) return { deleted: false, ...result };
    if (Number(impact.stories) > 0) throw new HttpError(409, 'document_pinned_by_story', '该文档已被故事固定引用，不能删除。');
    await this.db.run('DELETE FROM documents WHERE id=? AND owner_id=?', [id,ownerId]);
    return { deleted: true, ...result, requires_confirmation: false };
  }

  async listChapters(ownerId, documentId, { offset = 0, limit = 200 } = {}) {
    await this.getDocument(ownerId, documentId);
    const document = await this.getDocument(ownerId, documentId);
    const safeOffset = Math.max(0, Math.min(1000000, Number(offset) || 0));
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
    const rows = await this.db.all('SELECT id,document_id,source_revision,chapter_index,title,text_hash,codepoint_length FROM chapters WHERE document_id=? AND source_revision=? ORDER BY chapter_index LIMIT ? OFFSET ?', [documentId,document.source_revision,safeLimit,safeOffset]);
    return { items: rows, offset: safeOffset, limit: safeLimit, total: (await this.db.get('SELECT COUNT(*) AS total FROM chapters WHERE document_id=? AND source_revision=?', [documentId,document.source_revision])).total };
  }

  async getProgress(ownerId, workspaceId, documentId) {
    await this.getWorkspace(ownerId, workspaceId);
    await this.getDocument(ownerId, documentId);
    return this.db.all('SELECT device_id,chapter_index,offset_codepoint,updated_at FROM reader_progress WHERE owner_id=? AND workspace_id=? AND document_id=? ORDER BY updated_at DESC', [ownerId,workspaceId,documentId]);
  }

  async saveProgress(ownerId, { workspace_id, document_id, device_id, chapter_index, offset }) {
    await this.getWorkspace(ownerId, workspace_id);
    await this.getDocument(ownerId, document_id);
    const index = Number(chapter_index);
    const position = Number(offset);
    if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(position) || position < 0) throw new HttpError(400, 'invalid_progress', '阅读位置无效。');
    const device = String(device_id || 'browser').slice(0,120);
    const stamp = now();
    await this.db.run(`INSERT INTO reader_progress(owner_id,workspace_id,document_id,device_id,chapter_index,offset_codepoint,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id,workspace_id,document_id,device_id) DO UPDATE SET
      chapter_index=excluded.chapter_index,offset_codepoint=excluded.offset_codepoint,updated_at=excluded.updated_at`, [ownerId,workspace_id,document_id,device,index,position,stamp]);
    return { workspace_id, document_id, device_id: device, chapter_index: index, offset: position, updated_at: stamp };
  }

  async listBookmarks(ownerId, workspaceId, documentId) {
    return this.db.all('SELECT * FROM bookmarks WHERE owner_id=? AND workspace_id=? AND document_id=? ORDER BY chapter_index', [ownerId,workspaceId,documentId]);
  }

  async saveBookmark(ownerId, { workspace_id, document_id, chapter_index, title = '' }) {
    await this.getWorkspace(ownerId, workspace_id);
    await this.getDocument(ownerId, document_id);
    const chapter = await this.db.get('SELECT title FROM chapters WHERE document_id=? AND chapter_index=? AND source_revision=(SELECT source_revision FROM documents WHERE id=?)', [document_id,chapter_index,document_id]);
    if (!chapter) throw new HttpError(404, 'chapter_not_found', '章节不存在。');
    const id = randomUUID();
    const stamp = now();
    await this.db.run(`INSERT INTO bookmarks(id,owner_id,workspace_id,document_id,chapter_index,title,created_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id,workspace_id,document_id,chapter_index) DO UPDATE SET title=excluded.title`, [id,ownerId,workspace_id,document_id,chapter_index,cleanName(title || chapter.title),stamp]);
    return this.db.get('SELECT * FROM bookmarks WHERE owner_id=? AND workspace_id=? AND document_id=? AND chapter_index=?', [ownerId,workspace_id,document_id,chapter_index]);
  }

  async deleteBookmark(ownerId, id) {
    await this.db.run('DELETE FROM bookmarks WHERE id=? AND owner_id=?', [id,ownerId]);
  }

  async searchDocument(ownerId, documentId, query, limit = 100) {
    const document = await this.getDocument(ownerId, documentId);
    const term = String(query || '').trim();
    if (!term) return { query: term, hits: [] };
    const rows = await this.db.all('SELECT id,chapter_index,title,blob_hash,source_revision,text_hash,codepoint_length FROM chapters WHERE document_id=? AND source_revision=? ORDER BY chapter_index', [documentId,document.source_revision]);
    const hits = [];
    for await (const batch of readChapters(this.db,this.blobs,documentId,document.source_revision,rows)) for (const {row,text} of batch) {
      if (!text.includes(term)) continue;
      const view=textView(text);
      for (const {start:index,end:hitEnd} of view.matches(term)) {
        hits.push({ document_id: documentId, document_revision: row.source_revision, chapter_id: row.id, chapter_index: row.chapter_index, chapter_title: row.title, start: index, end: hitEnd, snippet: view.slice(index-60,hitEnd+60) });
        if (hits.length >= Math.max(1, Math.min(500, Number(limit) || 100))) return { query: term, hits };
      }
    }
    return { query: term, hits };
  }

  async previewSourceScope(ownerId, payload) {
    const document = await this.getDocument(ownerId, payload.document_id);
    if (payload.document_revision && payload.document_revision !== document.source_revision) throw new HttpError(409, 'source_revision_changed', '原文版本已变化，请刷新后重试。');
    const selected = Array.isArray(payload.selected_chapter_indices) && payload.selected_chapter_indices.length
      ? [...new Set(payload.selected_chapter_indices.map(Number).filter(Number.isSafeInteger))]
      : null;
    const rows = await this.db.all('SELECT * FROM chapters WHERE document_id=? AND source_revision=? ORDER BY chapter_index', [document.id,document.source_revision]);
    const keywordSpec = payload.keyword_spec || {};
    const regexPatterns = [...new Set((Array.isArray(keywordSpec.patterns) ? keywordSpec.patterns : []).map((item) => String(item).trim()).filter(Boolean))];
    const legacyTerms = [...new Set((Array.isArray(keywordSpec.terms) ? keywordSpec.terms : []).map((item) => String(item).trim()).filter(Boolean))];
    const patterns = regexPatterns.length ? regexPatterns : legacyTerms;
    if (!selected && !patterns.length) throw new HttpError(422, 'source_scope_empty', '请选择至少一个章节，或填写一个正则条件。');
    const selectedSet=new Set(selected);
    const wanted=rows.filter(row=>!selected || selectedSet.has(row.chapter_index));
    if (selected && wanted.length !== selected.length) throw new HttpError(404, 'chapter_not_found', '所选章节中有不存在的章节。');
    const mode = payload.mode === 'keyword' ? 'keyword' : payload.mode === 'combined' ? 'combined' : 'chapter';
    const budget = Math.max(1, Math.min(1000000, Number(payload.input_budget) || 12000));
    const ranges = [];
    const allHits = [];
    const left = Math.max(0, Math.min(20000, Number(keywordSpec.left_chars ?? 500) || 0));
    const right = Math.max(0, Math.min(20000, Number(keywordSpec.right_chars ?? 500) || 0));
    let totalChars = 0;
    const compact=payload.compact_preview===true;
    let rawCount=0, uniqueCount=0;
    const batchesToRead=readChapters(this.db,this.blobs,document.id,document.source_revision,wanted);
    const options={compact,document_id:document.id,document_revision:document.source_revision,left_chars:left,right_chars:right,align_mode:keywordSpec.align_mode || 'exact'};
    for await (const {row,text,found:scanned} of scanChapters(batchesToRead,regexPatterns,options)) {
      const length=row.codepoint_length ?? textView(text).length;
      if (!patterns.length) {
        ranges.push({ document_id: document.id, document_revision: document.source_revision, chapter_id: row.id, chapter_index: row.chapter_index, chapter_sha256: row.text_hash, normalizer_version: document.normalizer_version, start: 0, end: length, chapter_title: row.title, text, char_count: length });
        totalChars += length;
        continue;
      }
      const metadata = { document_id: document.id, document_revision: document.source_revision, chapter_id: row.id, chapter_index: row.chapter_index, chapter_sha256: row.text_hash, normalizer_version: document.normalizer_version, left_chars: left, right_chars: right, align_mode: keywordSpec.align_mode || 'exact' };
      const found=scanned ?? findKeywordRanges(text,patterns,metadata);
      rawCount+=found.raw_hit_count;
      uniqueCount+=found.unique_hit_count;
      if (!compact) for (const hit of found.hits) allHits.push({...hit,term:hit.pattern || hit.keyword,chapter_id:row.id,chapter_index:row.chapter_index,chapter_title:row.title});
      if(keywordSpec.align_mode==='chapter'&&found.raw_hit_count){ranges.push({document_id:document.id,document_revision:document.source_revision,chapter_id:row.id,chapter_index:row.chapter_index,chapter_sha256:row.text_hash,normalizer_version:document.normalizer_version,start:0,end:length,chapter_title:row.title,text,char_count:length});totalChars+=length;continue;}
      for(const range of found.merged_ranges){
        const full={...range,chapter_title:row.title};
        if (compact) delete full.hits;
        ranges.push(full);
        totalChars+=full.char_count;
      }
    }
    if (patterns.length && rawCount === 0) throw new HttpError(422, 'source_scope_no_hits', '所选章节中没有正则命中；没有调用模型。');
    const batches = [];
    let current = [];
    let currentChars = 0;
    for (const range of ranges) {
      if (current.length && currentChars + range.char_count > budget) {
        batches.push({ ranges: current, char_count: currentChars });
        current = [];
        currentChars = 0;
      }
      current.push(range);
      currentChars += range.char_count;
    }
    if (current.length) batches.push({ ranges: current, char_count: currentChars });
    return { mode, document_id: document.id, document_revision: document.source_revision, selected_chapter_indices: selected ? wanted.map((row) => row.chapter_index) : [], patterns, raw_hit_count: rawCount, unique_hit_count: uniqueCount, merged_range_count: ranges.length, total_chars: totalChars, budget, within_budget: totalChars <= budget, hits: allHits, ranges, batches: compact ? batches.map(({char_count})=>({char_count})) : batches };
  }
}
