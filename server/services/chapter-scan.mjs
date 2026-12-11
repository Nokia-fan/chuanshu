import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { HttpError } from '../http/errors.mjs';

// Only consume a chapter assembled from the pinned revision when its digest
// matches the canonical blob. Older libraries may lack some/all chunk rows.
export async function* readChapters(db, blobs, documentId, revision, rows) {
  for (let i=0;i<rows.length;) {
    const start=i;
    let size=0;
    do { size+=rows[i++].codepoint_length || 0; }
    while (i<rows.length && i-start<64 && size<200000);
    const batch=rows.slice(start,i);
    const chunks=await db.all("SELECT chapter_index,group_concat(text,'' ORDER BY chunk_index) AS body FROM document_chunks WHERE document_id=? AND source_revision=? AND chapter_index IN ("+batch.map(()=>'?').join(',')+") GROUP BY chapter_index",
      [documentId,revision,...batch.map(row=>row.chapter_index)]);
    const texts=new Map(chunks.map(item=>[item.chapter_index,item.body]));
    const result=[];
    for (const row of batch) {
      let text=texts.get(row.chapter_index);
      if (text==null || createHash('sha256').update(text).digest('hex')!==row.text_hash) {
        if (!blobs) throw new HttpError(409,'chapter_unavailable','固定版本的原文不完整。');
        text=(await blobs.get(row.blob_hash)).toString('utf8');
      }
      result.push({row,text});
    }
    yield result;
    await new Promise(resolve=>setImmediate(resolve));
  }
}

// Keep pathological regular expressions off the HTTP event loop.
export async function* scanChapters(batches, patterns, options) {
  const worker=patterns.length ? new Worker(new URL('../jobs/scope-scan-worker.mjs',import.meta.url)) : null;
  try {
    for await (const batch of batches) {
      let results;
      if (worker) {
        results=await new Promise((resolve,reject)=>{
          const timeout=setTimeout(()=>finish(new HttpError(422,'source_regex_invalid','单批正则匹配超时，请简化表达式或缩小章节范围。')),8000);
          const fail=error=>finish(error);
          const receive=({error,found})=>finish(error ? new HttpError(422,'source_regex_invalid',error) : null,found);
          function finish(error,value) {
            clearTimeout(timeout);
            worker.off('error',fail);
            worker.off('message',receive);
            if (error) reject(error); else resolve(value);
          }
          worker.once('error',fail);
          worker.once('message',receive);
          worker.postMessage({batch,patterns,options});
        });
      }
      for (const [i,item] of batch.entries()) yield {...item,found:results?.[i]};
    }
  } finally {
    if (worker) await worker.terminate();
  }
}