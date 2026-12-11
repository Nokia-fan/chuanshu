import { parentPort } from 'node:worker_threads';
import { findRegexRanges } from '../../shared/domain/source-text.mjs';

parentPort.on('message', ({batch,patterns,options}) => {
  try {
    const found=batch.map(({row,text})=>{
      const result=findRegexRanges(text,patterns,{...options,chapter_id:row.id,
        chapter_index:row.chapter_index,chapter_sha256:row.text_hash});
      if (options.compact) {
        result.hits=[];
        for (const range of result.merged_ranges) delete range.hits;
      }
      delete result.merged_text_snippets;
      return result;
    });
    parentPort.postMessage({found});
  } catch (error) {
    parentPort.postMessage({error:error.message});
  }
});