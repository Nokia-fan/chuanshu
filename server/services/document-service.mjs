import { chapterPlan } from './document-chapter-reindex.mjs';
import { textView } from '../../shared/domain/source-text.mjs';
import { Worker } from 'node:worker_threads';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { HttpError } from '../http/errors.mjs';
import { SOURCE_NORMALIZER_VERSION } from '../../shared/schema/versions.mjs';

const SUPPORTED_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'html', 'htm']);
const now = () => new Date().toISOString();

function safeFilename(value) {
  const clean = path.basename(String(value || '书籍.txt')).replace(/[\u0000-\u001f\\/]/g, '_').trim();
  return clean.slice(0, 180) || '书籍.txt';
}

function isPrivateIpv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 203 && b === 0 && parts[2] === 113);
}

function isPrivateIpv6(address) {
  const value = address.toLowerCase().split('%')[0];
  if (value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || /^fe[89ab]/.test(value)) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const first = Number.parseInt(value.split(':')[0] || '0', 16);
  return first < 0x2000 || first > 0x3fff || value.startsWith('2001:db8:') || value.startsWith('2001:10:');
}

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !isPrivateIpv4(address);
  if (family === 6) return !isPrivateIpv6(address);
  return false;
}

async function resolvePublicHost(hostname) {
  const address = hostname.replace(/^\[|\]$/g, '');
  if (isIP(address)) {
    if (!isPublicAddress(address)) throw new HttpError(422, 'url_target_blocked', 'URL 指向不可访问的本地或保留地址。');
    return { address, family: isIP(address) };
  }
  const records = await lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some((record) => !isPublicAddress(record.address))) {
    throw new HttpError(422, 'url_target_blocked', 'URL 域名解析到不可访问的本地或保留地址。');
  }
  return records[0];
}

async function downloadOnce(url, maxBytes, timeoutMs) {
  const resolved = await resolvePublicHost(url.hostname);
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport(url, {
      method: 'GET',
      headers: { 'user-agent': 'ChuanshuWeb/0.1', accept: 'text/plain,text/markdown,text/html,application/octet-stream;q=0.8' },
      lookup: (_host, _options, callback) => callback(null, resolved.address, resolved.family),
      timeout: timeoutMs
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode || 0)) {
        resolve({ status: response.statusCode, location: response.headers.location || '', headers: response.headers });
        response.resume();
        return;
      }
      if ((response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
        response.resume();
        reject(new HttpError(422, 'url_import_failed', `网址返回 HTTP ${response.statusCode || 0}。`));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy(new HttpError(413, 'url_too_large', '网页内容超过 64 MiB 限制。'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks, size) }));
    });
    req.on('timeout', () => req.destroy(new HttpError(408, 'url_timeout', '下载超时。')));
    req.on('error', reject);
    req.end();
  });
}

async function downloadSafe(inputUrl, maxBytes, timeoutMs, maxRedirects) {
  let current = new URL(inputUrl);
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    if (!['https:', 'http:'].includes(current.protocol) || current.username || current.password) {
      throw new HttpError(422, 'url_scheme_invalid', '仅支持不含凭据的 HTTP 或 HTTPS 网址。');
    }
    const result = await downloadOnce(current, maxBytes, timeoutMs);
    if (![301, 302, 303, 307, 308].includes(result.status)) return { ...result, finalUrl: current };
    if (!result.location) throw new HttpError(422, 'redirect_invalid', '网页重定向缺少目标地址。');
    if (redirects === maxRedirects) throw new HttpError(422, 'redirect_limit', '网页重定向次数超过限制。');
    current = new URL(result.location, current);
  }
  throw new HttpError(422, 'redirect_limit', '网页重定向次数超过限制。');
}

function workerImport(filePath, filename, contentType) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../jobs/document-import-worker.mjs', import.meta.url), { workerData: { path: filePath, filename, contentType } });
    worker.once('message', (message) => {
      worker.terminate();
      if (message.ok) resolve(message);
      else reject(new HttpError(422, message.error.code, message.error.message));
    });
    worker.once('error', reject);
  });
}

export class DocumentService {
  constructor({ db, blobs, tempDir, maxBytes = 256 * 1024 * 1024, maxUrlBytes = 64 * 1024 * 1024, urlTimeoutMs = 45000, maxUrlRedirects = 5 }) {
    Object.assign(this, { db, blobs, tempDir, maxBytes, maxUrlBytes, urlTimeoutMs, maxUrlRedirects });
  }

  async #writeTemp(bytes) {
    await mkdir(this.tempDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(this.tempDir, `${randomUUID()}.import`);
    const file = await open(filePath, 'wx', 0o600);
    try {
      try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    } catch (error) {
      await unlink(filePath).catch(() => {});
      throw error;
    }
    return filePath;
  }

  async importText(ownerId, workspaceId, { text, title = '', source = '用户文本', format = 'text' }) {
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'empty_document', '文档内容不能为空。');
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > this.maxBytes) throw new HttpError(413, 'document_too_large', '文档超过 256 MiB 限制。');
    const tmp = await this.#writeTemp(bytes);
    try { return await this.#finishImport(ownerId, workspaceId, tmp, { filename: format === 'html' ? 'pasted.html' : 'pasted.txt', contentType: format === 'html' ? 'text/html' : 'text/plain', title, source }); }
    finally { await unlink(tmp).catch(() => {}); }
  }

  async importRaw(ownerId, workspaceId, request, filename, title = '') {
    const cleanName = safeFilename(filename);
    const ext = cleanName.split('.').at(-1).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) throw new HttpError(415, 'file_type_unsupported', '仅支持 TXT、MD、Markdown、HTML 和 HTM 文件。');
    await mkdir(this.tempDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.tempDir, `${randomUUID()}.import`);
    const file = await open(tmp, 'wx', 0o600);
    let size = 0;
    try {
      for await (const chunk of request) {
        size += chunk.length;
        if (size > this.maxBytes) throw new HttpError(413, 'document_too_large', '文档超过 256 MiB 限制。');
        await file.write(chunk);
      }
      await file.sync();
    } catch (error) {
      await file.close();
      await unlink(tmp).catch(() => {});
      throw error;
    }
    await file.close();
    try { return await this.#finishImport(ownerId, workspaceId, tmp, { filename: cleanName, contentType: request.headers['content-type'] || '', title, source: cleanName }); }
    finally { await unlink(tmp).catch(() => {}); }
  }

  async importUrl(ownerId, workspaceId, { url, title = '' }) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new HttpError(400, 'url_invalid', '网址无效。'); }
    const downloaded = await downloadSafe(parsed.href, this.maxUrlBytes, this.urlTimeoutMs, this.maxUrlRedirects);
    const tmp = await this.#writeTemp(downloaded.bytes);
    const safeSource = `${downloaded.finalUrl.origin}${downloaded.finalUrl.pathname}`.slice(0, 2000);
    try {
      return await this.#finishImport(ownerId, workspaceId, tmp, {
        filename: downloaded.finalUrl.pathname.split('/').at(-1) || 'download.html',
        contentType: downloaded.headers['content-type'] || '',
        title,
        source: safeSource
      });
    } finally { await unlink(tmp).catch(() => {}); }
  }

  // Rebuild a derived revision without changing the
  // original bytes, rewriting old chapter IDs or moving pinned story cursors.
  async reindexChapters(ownerId,workspaceId,documentId,expectedRevision,options={}) {
    if(options.mode && !['preview','apply'].includes(options.mode)) throw new HttpError(400,'chapter_plan_invalid','无效的分章操作。');
    if(options.mode==='apply' && !/^[a-f0-9]{64}$/.test(options.plan_id || '')) throw new HttpError(400,'chapter_plan_required','请先预览本次分章。');
    const doc=await this.db.get('SELECT d.* FROM documents d JOIN workspace_documents wd ON wd.document_id=d.id WHERE d.id=? AND d.owner_id=? AND wd.workspace_id=?',[documentId,ownerId,workspaceId]);
    if (!doc || doc.source_revision!==expectedRevision || doc.mime_type!=='text/plain') throw new HttpError(409,'source_revision_changed','仅能重新分章当前的纯文本版本。');
    const bytes=await this.blobs.get(doc.byte_hash);
    const tmp=await this.#writeTemp(bytes);
    try {
      return await this.#finishImport(ownerId,workspaceId,tmp,{filename:doc.source,contentType:doc.mime_type,title:doc.title,source:doc.source,reindex:doc,reslice:options});
    } finally { await unlink(tmp).catch(()=>{}); }
  }

  async #finishImport(ownerId, workspaceId, tempPath, input) {
    const workspace = await this.db.get('SELECT id FROM workspaces WHERE id=? AND owner_id=?', [workspaceId, ownerId]);
    if (!workspace) throw new HttpError(404, 'workspace_not_found', '工作区不存在。');
    const parsed = await workerImport(tempPath, input.filename, input.contentType);
    if (!parsed.chapters.length) throw new HttpError(422, 'document_has_no_text', '文档没有可导入的正文。');
    const titleHint = String(input.title || parsed.title || path.basename(input.filename, path.extname(input.filename)) || '未命名文档').trim().slice(0, 240);
    const findExisting=()=>this.db.get(`SELECT d.* FROM documents d
      WHERE d.owner_id=? AND d.title=? AND (d.content_hash=? OR (d.source=? AND EXISTS
        (SELECT 1 FROM source_versions s WHERE s.document_id=d.id AND s.canonical_hash=?)))
      ORDER BY EXISTS (SELECT 1 FROM workspace_documents w WHERE w.document_id=d.id AND w.workspace_id=?) DESC,
        d.content_hash=? DESC, d.created_at, d.id LIMIT 1`, [ownerId,titleHint,parsed.content_hash,input.source,parsed.content_hash,workspaceId,parsed.content_hash]);
    const reuse = async existing => {
      await this.db.run('INSERT OR IGNORE INTO workspace_documents(workspace_id,document_id,created_at) VALUES(?,?,?)', [workspaceId, existing.id, now()]);
      const current=await this.db.get('SELECT chapter_count FROM source_versions WHERE document_id=? AND revision=?',[existing.id,existing.source_revision]);
      return { document: existing, reused: true, chapter_count: current?.chapter_count??parsed.chapters.length };
    };
    const existing=!input.reindex&&await findExisting();
    if(existing)return reuse(existing);
    const original = input.reindex ? {hash:parsed.byte_hash} : await this.blobs.putFile(tempPath);
    const lineage = input.reindex ? await this.db.get('SELECT * FROM documents WHERE owner_id=? AND id=?',[ownerId,input.reindex.id]) : await this.db.get('SELECT * FROM documents WHERE owner_id=? AND source=? AND title=? ORDER BY updated_at DESC LIMIT 1', [ownerId,input.source,titleHint]);
    if (input.reindex && (lineage?.id!==input.reindex.id || lineage.source_revision!==input.reindex.source_revision || lineage.title!==input.reindex.title || original.hash!==lineage.byte_hash || parsed.content_hash!==lineage.content_hash)) {
      throw new HttpError(409,'source_revision_changed','原文已变化，取消重分章。');
    }
    const documentId = lineage?.id || randomUUID();
    const sourceVersionId = randomUUID();
    const revisionHash=input.reindex
      ? createHash('sha256').update(original.hash).update(JSON.stringify(parsed.chapters.map(c=>[c.title,c.text]))).digest('hex')
      : original.hash;
    const sourceRevision='sha256-'+revisionHash;
    let plan;
    if (input.reindex) {
      const {mode,plan_id}=input.reslice;
      if (mode==='apply' && plan_id!==revisionHash) throw new HttpError(409,'chapter_plan_changed','分章结果已有变化，请重新预览。');
      plan=await chapterPlan({db:this.db,blobs:this.blobs,doc:lineage,parsed,hash:revisionHash,apply:mode!=='preview'});
      if(mode==='preview') return plan.preview;
      if(sourceRevision===lineage.source_revision || (mode==='apply' && !plan.preview.changed))
        return {document:lineage,reused:true,chapter_count:parsed.chapters.length};
    }
    const createdAt = now();
    const title = String(input.title || parsed.title || path.basename(input.filename, path.extname(input.filename)) || '未命名文档').trim().slice(0, 240);
    const chapterRows = [];
    for (let index = 0; index < parsed.chapters.length; index += 1) {
      const chapter = parsed.chapters[index];
      const text = chapter.text.replace(/\r\n?/g, '\n');
      const blob = await this.blobs.put(Buffer.from(text, 'utf8'));
      const id = `${documentId}_r${revisionHash.slice(0,12)}_ch_${index}`;
      const textHash = createHash('sha256').update(text).digest('hex');
      const codepointLength = textView(text).length;
      chapterRows.push({ id, index, title: String(chapter.title || `第${index + 1}章`), blob, textHash, codepointLength });
    }
    const doc = {
      id: documentId,
      owner_id: ownerId,
      title,
      source: input.source,
      source_revision: sourceRevision,
      byte_hash: original.hash,
      content_hash: parsed.content_hash,
      normalizer_version: SOURCE_NORMALIZER_VERSION,
      mime_type: parsed.mime_type,
      encoding: parsed.encoding,
      status: 'ready',
      revision: lineage ? lineage.revision + 1 : 1,
      metadata_json: JSON.stringify({ original_blob_hash: original.hash, source_version_id: sourceVersionId, imported_from: input.source }),
      created_at: createdAt,
      updated_at: createdAt
    };
    const statements = [
      lineage
        ? { sql: 'UPDATE documents SET source_revision=?,byte_hash=?,content_hash=?,normalizer_version=?,mime_type=?,encoding=?,status=?,revision=?,metadata_json=?,updated_at=? WHERE id=? AND owner_id=?', params:[doc.source_revision,doc.byte_hash,doc.content_hash,doc.normalizer_version,doc.mime_type,doc.encoding,doc.status,doc.revision,doc.metadata_json,doc.updated_at,doc.id,ownerId] }
        : { sql: `INSERT INTO documents(id,owner_id,title,source,source_revision,byte_hash,content_hash,normalizer_version,mime_type,encoding,status,revision,metadata_json,created_at,updated_at)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM documents WHERE owner_id=? AND title=? AND content_hash=?)`,
          params: [doc.id,doc.owner_id,doc.title,doc.source,doc.source_revision,doc.byte_hash,doc.content_hash,doc.normalizer_version,doc.mime_type,doc.encoding,doc.status,doc.revision,doc.metadata_json,doc.created_at,doc.updated_at,ownerId,title,doc.content_hash], expectChanges:1 },
      { sql: 'INSERT INTO source_versions(id,document_id,revision,original_blob_hash,original_codec,legacy_hash,canonical_hash,normalizer_version,chapter_count,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', params: [sourceVersionId,documentId,sourceRevision,original.hash,parsed.encoding,null,parsed.content_hash,SOURCE_NORMALIZER_VERSION,chapterRows.length,JSON.stringify({ title: input.title || parsed.title || '' }),createdAt] },
      { sql: 'INSERT OR IGNORE INTO workspace_documents(workspace_id,document_id,created_at) VALUES(?,?,?)', params: [workspaceId,documentId,createdAt] }
    ];
    if (plan) {
      const update=statements[0];
      update.sql+=' AND source_revision=? AND byte_hash=? AND revision=? AND EXISTS (SELECT 1 FROM workspace_documents WHERE workspace_id=? AND document_id=?)'+plan.guard;
      update.params.push(lineage.source_revision,lineage.byte_hash,lineage.revision,workspaceId,documentId,...plan.params);
      update.expectChanges=1;
      statements.push(...plan.statements);
    }
    for (const row of chapterRows) {
      statements.push({ sql: 'INSERT INTO chapters(id,document_id,source_revision,chapter_index,title,blob_hash,text_hash,codepoint_length) VALUES(?,?,?,?,?,?,?,?)', params: [row.id,documentId,sourceRevision,row.index,row.title,row.blob.hash,row.textHash,row.codepointLength] });
      statements.push({ sql: 'INSERT INTO source_chapters(id,source_version_id,chapter_index,title,normalized_blob_hash,text_hash,codepoint_length) VALUES(?,?,?,?,?,?,?)', params: [row.id,sourceVersionId,row.index,row.title,row.blob.hash,row.textHash,row.codepointLength] });
      const rowText = (await this.blobs.get(row.blob.hash)).toString('utf8');
      const points = Array.from(rowText);
      let start = 0;
      let chunkIndex = 0;
      while (start < points.length) {
        let end = Math.min(points.length,start+1100);
        if (end < points.length) {
          const paragraphBreak = points.lastIndexOf('\n',end);
          if (paragraphBreak > start + 300) end = paragraphBreak;
        }
        if (end <= start) end = Math.min(points.length,start+1100);
        const chunkText = points.slice(start,end).join('');
        statements.push({ sql:'INSERT INTO document_chunks(id,document_id,chapter_id,source_revision,chapter_index,chunk_index,text,offset_start,offset_end,offset_basis) VALUES(?,?,?,?,?,?,?,?,?,?)',params:[`${row.id}_chunk_${chunkIndex}`,documentId,row.id,sourceRevision,row.index,chunkIndex,chunkText,start,end,'source_normalized_v1'] });
        start = end;
        chunkIndex += 1;
      }
    }
    try { await this.db.batch(statements); }
    catch(error) {
      if(plan && error.code==='EXPECT_CHANGES') throw new HttpError(409,'chapter_plan_stale','作品或阅读进度已更新，原目录未被替换，请重试。');
      if(!lineage&&error.code==='EXPECT_CHANGES'){
        const winner=await findExisting();
        if(winner)return reuse(winner);
      }
      throw error;
    }
    return { document: doc, reused: false, source_version_created: Boolean(lineage), chapter_count: chapterRows.length };
  }

  async getChapterText(ownerId, chapterId, start = 0, end = null) {
    const row = await this.db.get('SELECT c.*,d.owner_id FROM chapters c JOIN documents d ON d.id=c.document_id WHERE c.id=? AND d.owner_id=?', [chapterId,ownerId]);
    if (!row) throw new HttpError(404, 'chapter_not_found', '章节不存在。');
    const text = (await this.blobs.get(row.blob_hash)).toString('utf8');
    const points = textView(text);
    const from = Math.max(0, Math.min(points.length, start));
    const to = end == null ? Math.min(points.length, from + 12000) : Math.max(from, Math.min(points.length, end));
    return { chapter_id: row.id, document_id: row.document_id, source_revision: row.source_revision, chapter_index: row.chapter_index, title: row.title, text: points.slice(from, to), start: from, end: to, codepoint_length: row.codepoint_length };
  }

  async readSourcePage(ownerId, documentId, revision, { chapterIndex, offset, size, backward }) {
    const select = `SELECT id, chapter_index, codepoint_length FROM chapters
      WHERE document_id=? AND source_revision=?`;
    const binding = [documentId, revision];
    const previous = index => this.db.get(`${select} AND codepoint_length>0 AND chapter_index<? ORDER BY chapter_index DESC LIMIT 1`, [...binding, index]);
    const next = index => this.db.get(`${select} AND codepoint_length>0 AND chapter_index>? ORDER BY chapter_index LIMIT 1`, [...binding, index]);
    let chapter = await this.db.get(`${select} AND chapter_index=?`, [...binding, chapterIndex]);
    if (!chapter) throw new HttpError(404, 'chapter_not_found', '该原文版本没有此章节。');
    if (offset > chapter.codepoint_length) throw new HttpError(416, 'codepoint_range_invalid', '显示位置超出本章范围。');
    const chapters = [];
    let position = offset;
    let remaining = size;
    while (chapter && remaining > 0) {
      const start = backward ? Math.max(0, position - remaining) : position;
      const end = backward ? position : Math.min(chapter.codepoint_length, position + remaining);
      if (start < end) {
        chapters.push(await this.getChapterText(ownerId, chapter.id, start, end));
        remaining -= end - start;
      }
      if (remaining === 0) break;
      chapter = await (backward ? previous : next)(chapter.chapter_index);
      position = backward ? chapter?.codepoint_length : 0;
    }
    if (backward) chapters.reverse();
    const first = chapters[0];
    const last = chapters.at(-1);
    const start = first ? { chapter_index:first.chapter_index, offset:first.start } : { chapter_index:chapterIndex, offset };
    const end = last ? { chapter_index:last.chapter_index, offset:last.end } : start;
    return { chapters, start, end,
      previous: (start.offset > 0 || await previous(start.chapter_index)) ? start : null,
      next: (last && last.end < last.codepoint_length || await next(end.chapter_index)) ? end : null };
  }
}
