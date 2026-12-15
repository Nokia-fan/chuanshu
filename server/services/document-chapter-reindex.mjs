import { createHash } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
const conflict=()=>new HttpError(409,'reslice_position_conflict','无法准确对应原有阅读位置或书签，保留原目录。');
const compact=text=>text.replace(/\s/gu,'');

// Chapters may lose titles or gain epigraphs. Match each contiguous body
// to the same normalized original, in order, ignoring formatting spaces.
// Internal positions are JS indices. Saved reader positions are code points.
function sourceSpans(source, chapters) {
  let start=0;
  const spans=[];
  for(const [index,chapter] of chapters.entries()){
    const body=compact(chapter.text);
    if (!body)throw conflict();
    const found=source.indexOf(body,start);
    if(found>=0){
      start=found+body.length;
      spans.push({index,start:found,end:start,offset:0});
      continue;
    }
    // A volume introduction and the following chapter can be separated
    // by the title. Neither piece of prose may be discarded.
    let offset=0;
    for(const paragraph of chapter.text.split('\n')){
      const part=compact(paragraph);
      if(!part)continue;
      const at=source.indexOf(part,start);
      if(at<0)throw conflict();
      start=at+part.length;
      spans.push({index,start:at,end:start,offset});
      offset+=part.length;
    }
  }
  return spans;
}

export function readingPositionMap(normalized, previous, next) {
  const source=compact(normalized);
  const before=sourceSpans(source,previous),after=sourceSpans(source,next);
  const byChapter=new Map();
  for(const part of before){
    if(!byChapter.has(part.index))byChapter.set(part.index,[]);
    byChapter.get(part.index).push(part);
  }
  return (index,point=0)=>{
    const old=previous[index],parts=byChapter.get(index);
    if(!old || !parts?.length || !Number.isSafeInteger(point) || point<0)throw conflict();
    const chars=Array.from(old.text);
    const local=compact(chars.slice(0,point).join('')).length;
    const part=parts.findLast(p=>p.offset<=local);
    const sourcePoint=part.start+local-part.offset;
    // Old readers may be parked on the title itself. Select the following
    // text in that case. End-of-chapter positions stay with their chapter.
    const last=point>=chars.length;
    const target=after.find(p=>last?p.end>=sourcePoint:p.end>sourcePoint) ?? after.at(-1);
    if(!target)throw conflict();
    const text=next[target.index].text;
    if(text===old.text)return {chapter_index:target.index,offset:Math.min(point,chars.length)};
    let left=target.offset+Math.max(0,sourcePoint-target.start), offset=0;
    for(const ch of text){
      if(!/\s/u.test(ch)){
        if(!left)break;
        left-=ch.length;
      }
      offset++;
    }
    if(left!==0)throw conflict();
    return {chapter_index:target.index,offset};
  };
}

export async function chapterPlan({db,blobs,doc,parsed,hash,apply}) {
  const current=await db.all('SELECT chapter_index,title,blob_hash,text_hash,codepoint_length FROM chapters WHERE document_id=? AND source_revision=? ORDER BY chapter_index',[doc.id,doc.source_revision]);
  const next=parsed.chapters;
  const changed=current.length!==next.length || next.some((ch,i)=>ch.title!==current[i]?.title || digest(ch.text)!==current[i]?.text_hash);
  const longest=rows=>rows.reduce((largest,n)=>Math.max(largest,n),0);
  const preview={changed,plan_id:hash,old_count:current.length,chapter_count:next.length,
    old_max:longest(current.map(c=>c.codepoint_length)),new_max:longest(next.map(c=>Array.from(c.text).length)),
    titles:next.slice(0,4).map(c=>c.title)};
  if(!apply)return {preview};
  const args=[doc.owner_id,doc.id];
  const progress=await db.all('SELECT workspace_id,device_id,chapter_index,offset_codepoint,updated_at FROM reader_progress WHERE owner_id=? AND document_id=?',args);
  const bookmarks=await db.all('SELECT id,workspace_id,chapter_index,title FROM bookmarks WHERE owner_id=? AND document_id=?',args);
  const guard=' AND (SELECT COUNT(*) FROM reader_progress WHERE owner_id=? AND document_id=?)=?'+
    ' AND (SELECT COUNT(*) FROM bookmarks WHERE owner_id=? AND document_id=?)=?';
  const params=[...args,progress.length,...args,bookmarks.length];
  const statements=[];
  if(changed && (progress.length || bookmarks.length)){
    const previous=[];
    for (const chapter of current){
      const text=(await blobs.get(chapter.blob_hash)).toString('utf8');
      if(digest(text)!==chapter.text_hash)throw conflict();
      previous.push({text});
    }
    const locate=readingPositionMap(parsed.normalized,previous,next);
    for(const row of progress){
      const mapped=locate(row.chapter_index,row.offset_codepoint);
      statements.push({sql:'UPDATE reader_progress SET chapter_index=?,offset_codepoint=? WHERE owner_id=? AND document_id=? AND workspace_id=? AND device_id=? AND chapter_index=? AND offset_codepoint=? AND updated_at=?',
        params:[mapped.chapter_index,mapped.offset,...args,row.workspace_id,row.device_id,row.chapter_index,row.offset_codepoint,row.updated_at],expectChanges:1});
    }
    // Avoid a transient UNIQUE collision when multiple bookmarks shift by one.
    if(bookmarks.length)statements.push({sql:'UPDATE bookmarks SET chapter_index=-chapter_index-1 WHERE owner_id=? AND document_id=?',params:args,expectChanges:bookmarks.length});
    const seen=new Set();
    for(const row of bookmarks){
      const {chapter_index:index}=locate(row.chapter_index);
      const key=JSON.stringify([row.workspace_id,index]);
      if(seen.has(key))throw conflict();
      seen.add(key);
      const title=row.title===current[row.chapter_index].title?next[index].title:row.title;
      statements.push({sql:'UPDATE bookmarks SET chapter_index=?,title=? WHERE owner_id=? AND document_id=? AND id=? AND workspace_id=? AND chapter_index=? AND title=?',
        params:[index,title,...args,row.id,row.workspace_id,-1-row.chapter_index,row.title],expectChanges:1});
    }
  }
  return {preview,guard,params,statements};
}
