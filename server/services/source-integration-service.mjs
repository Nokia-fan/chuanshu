import { createHash, createHmac, randomBytes } from 'node:crypto';
import { SOURCE_OFFSET_BASIS, textView } from '../../shared/domain/source-text.mjs';
import { HttpError } from '../http/errors.mjs';
import { readChapters, scanChapters } from './chapter-scan.mjs';
import { DocumentService } from './document-service.mjs';
import { isChapterHeading } from './document-chapter-migration.mjs';

const sourceQuery = `SELECT d.title,d.source_revision FROM documents d
  JOIN workspace_documents wd ON wd.document_id=d.id JOIN workspaces w ON w.id=wd.workspace_id
  WHERE w.id=? AND w.owner_id=? AND d.owner_id=? AND d.id=? AND d.status='ready'`;
const stale = () => new HttpError(409, 'source_revision_changed', '原文版本或工作区已变化，请重新预览。');
const conflict = () => new HttpError(409, 'integration_title_conflict', '已有同名同内容作品，请更换整合标题后重新预览。');

function* paragraphs(text, view, hits) {
  let cursor = 0;
  for (const line of text.split('\n')) {
    const start = view.point(cursor);
    cursor += line.length;
    const end = view.point(cursor++);
    while (hits?.length && hits.at(-1).hit_end <= start) hits.pop();
    if (line.trim() && (!hits || (hits.length && hits.at(-1).hit_start < end))) yield { start, end, line };
  }
}

function* exactPieces(view,hits,left,right) {
  let start=-1,end=-1;
  for(const hit of hits){
    const a=Math.max(0,hit.hit_start-left), b=Math.min(view.length,hit.hit_end+right);
    if(start>=0 && a>end){yield* split(start,end);start=-1;}
    if(start<0)start=a;
    end=b;
  }
  if(start>=0)yield* split(start,end);
  function* split(a,b){
    for(const line of view.slice(a,b).split('\n')){
      const length=Array.from(line).length;
      const from=a+length-Array.from(line.trimStart()).length;
      if(line.trim())yield {start:from,end:from+Array.from(line.trim()).length,line:line.trim()};
      a+=length+1;
    }
  }
}

function guardedImport(db, binding, provenance, source, title) {
  const ownerId = binding[1];
  const checks = [{ sql: `${sourceQuery} AND d.source_revision=?`, mode: 'get',
    params: [...binding, provenance.source_revision], expectRows: 1, code: 'INTEGRATION_STALE' }];
  return {
    get: db.get.bind(db),
    async run(sql, params) {
      await db.atomicBatch({ checks: [...checks, {
        sql: `SELECT 1 FROM documents WHERE owner_id=? AND id=? AND source=? AND title=?
          AND json_extract(metadata_json,'$.source_integration.preview_id')=?`, mode: 'get',
        params: [ownerId, params[1], source, title, provenance.preview_id], expectRows: 1, code: 'INTEGRATION_CONFLICT'
      }], statements: [{ sql, params }] });
    },
    async batch(statements) {
      const target = [ownerId, source, title];
      await db.atomicBatch({ checks: [...checks, {
        sql: 'SELECT 1 FROM documents WHERE owner_id=? AND source=? AND title=?', mode: 'get',
        params: target, expectRows: 0, code: 'INTEGRATION_CONFLICT'
      }], statements: [...statements, {
        sql: `UPDATE documents SET metadata_json=json_set(metadata_json,'$.source_integration',json(?))
          WHERE owner_id=? AND source=? AND title=? AND (
            SELECT json_group_array(text_hash ORDER BY chapter_index) FROM chapters
            WHERE document_id=documents.id AND source_revision=documents.source_revision
          )=?`, params: [JSON.stringify(provenance), ...target, JSON.stringify(provenance.chapter_hashes)], expectChanges: 1
      }] });
    }
  };
}

export class SourceIntegrationService {
  #key = randomBytes(32);

  constructor({ db, documents }) {
    this.db = db;
    this.documents = documents;
  }

  async #prepare(ownerId, payload) {
    const { workspace_id, document_id, source_revision, chapter_indices = [], pattern = '', title = '' } = payload ?? {};
    if (![workspace_id, document_id, source_revision].every(value => typeof value === 'string' && value.trim()) ||
        !Array.isArray(chapter_indices) || !chapter_indices.every(index => Number.isSafeInteger(index) && index >= 0) ||
        typeof pattern !== 'string' || typeof title !== 'string' || title.trim().length > 240 ||
        (!chapter_indices.length && !pattern.trim())) {
      throw new HttpError(400, 'invalid_source_integration', '请指定原文版本和有效章节或正则，整合标题最多 240 个字符。');
    }
    const { left_chars = 0, right_chars = 0 } = payload;
    if (![left_chars,right_chars].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 20000))
      throw new HttpError(400,'invalid_integration_context','前后扩展各为 0 到 20000 个码点。');
    const binding = [workspace_id, ownerId, ownerId, document_id];
    const document = await this.db.get(sourceQuery, binding);
    if (!document) throw new HttpError(404, 'document_not_found', '工作区内未找到该作品。');
    if (document.source_revision !== source_revision) throw stale();
    const name = title.trim() || `${document.title.slice(0, 235)}（整合）`;
    if (name === document.title) throw conflict();
    const selected = new Set(chapter_indices);
    const rows = (await this.db.all(`SELECT id,chapter_index,title,blob_hash,text_hash,codepoint_length FROM chapters
      WHERE document_id=? AND source_revision=? ORDER BY chapter_index`, [document_id, source_revision]))
      .filter(row => !selected.size || selected.has(row.chapter_index));
    if (selected.size && rows.length !== selected.size) throw new HttpError(400, 'invalid_chapter_indices', '所选章节不在该版本中。');
    const batches = readChapters(this.db, this.documents.blobs, document_id, source_revision, rows);
    const patterns = pattern.trim() ? [pattern.trim()] : [];
    const chapters = [], samples = [], segments = [], chapter_hashes = [];
    let length = 0, hitCount=0;
    const exact=payload.context_mode==='exact' && patterns.length>0;
    for await (const { row, text, found } of scanChapters(batches, patterns, { left_chars: 0, right_chars: 0 })) {
      if (createHash('sha256').update(text).digest('hex') !== row.text_hash) throw stale();
      if (found && !found.hits.length) continue;
      const view = textView(text);
      const lines = [];
      if(exact){
        hitCount+=found.hits.length;
        for(const hit of found.hits.slice(0,8-samples.length)){
          const start=Math.max(0,hit.hit_start-left_chars),end=Math.min(view.length,hit.hit_end+right_chars);
          samples.push({chapter_index:row.chapter_index,title:row.title,start,end,hit_start:hit.hit_start,hit_end:hit.hit_end,
            before:view.slice(start,hit.hit_start),match:view.slice(hit.hit_start,hit.hit_end),after:view.slice(hit.hit_end,end),text:view.slice(start,end)});
        }
      }
      const windows = exact ? null : found?.hits.map(hit => ({
        hit_start: Math.max(0, hit.hit_start - left_chars),
        hit_end: Math.min(row.codepoint_length, hit.hit_end + right_chars)
      })).reverse();
      for (const { start, end, line } of (exact?exactPieces(view,found.hits,left_chars,right_chars):paragraphs(text, view, windows))) {
        const segment = { chapter_index: row.chapter_index, chapter_id: row.id, start, end };
        segments.push(segment);
        if (!exact && samples.length < 8) samples.push({ ...segment, title: row.title, text: view.slice(start, Math.min(end, start + 180)) });
        lines.push(line);
        length += end - start;
      }
      if (!lines.length) continue;
      const heading = isChapterHeading(row.title) ? row.title : `第${row.chapter_index + 1}章 ${row.title}`.slice(0, 90);
      chapters.push([heading, ...lines].join('\n\n'));
      chapter_hashes.push(createHash('sha256').update(lines.join('\n')).digest('hex'));
    }
    if (!chapters.length) throw new HttpError(422, 'source_integration_empty', '没有命中正文段落，请调整选择范围或正则。');
    const text = chapters.join('\n\n');
    const provenance = { ...(exact?{context_mode:"exact"}:{}), document_id, source_revision, left_chars, right_chars, offset_basis: SOURCE_OFFSET_BASIS, segments, chapter_hashes };
    const preview_id = createHmac('sha256', this.#key).update(JSON.stringify([binding, name, patterns,
      [...selected].sort((left, right) => left - right), provenance])).update(text).digest('hex');
    const preview = { preview_id, workspace_id, document_id, source_revision, title: name,
      ...(exact?{hit_count:hitCount}:{}), chapter_count: chapters.length, segment_count: segments.length, codepoint_length: length, samples };
    return { preview, binding, text, provenance: { ...provenance, preview_id } };
  }

  async preview(ownerId, payload) {
    return (await this.#prepare(ownerId, payload)).preview;
  }

  async apply(ownerId, payload) {
    if (!payload?.preview_id) throw new HttpError(400, 'preview_required', '请先预览整合结果。');
    const { preview, binding, text, provenance } = await this.#prepare(ownerId, payload);
    if (preview.preview_id !== payload.preview_id) throw new HttpError(409, 'preview_changed', '整合内容已变化，请重新预览。');
    const source = `原文整合 · ${preview.preview_id}`;
    const db = guardedImport(this.db, binding, provenance, source, preview.title);
    const importer = new DocumentService({ ...this.documents, db });
    try {
      const result = await importer.importText(ownerId, preview.workspace_id, { text, title: preview.title, source });
      result.document.metadata_json = JSON.stringify({ ...JSON.parse(result.document.metadata_json), source_integration: provenance });
      return result;
    } catch (error) {
      if (error.code === 'INTEGRATION_STALE') throw stale();
      if (error.code === 'INTEGRATION_CONFLICT') throw conflict();
      if (error.code === 'EXPECT_CHANGES') throw new HttpError(409, 'integration_content_changed', '自动分章改变了选段，请调整范围后重试。');
      throw error;
    }
  }
}
