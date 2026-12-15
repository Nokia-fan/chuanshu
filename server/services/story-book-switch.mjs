import { randomUUID } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';
import { buildSourceWindow } from '../../shared/domain/source-window.mjs';

// Persist coordinates, not N books' worth of chapter text. Rebuild windows
// with the active save's current stepping settings on each return.
function rememberSource(state) {
  const cursor=state.cursor;
  const previous=cursor.last_consumed_window?.consumption_range;
  const range=cursor.active_window?.consumption_range;
  return {
    binding:state.source_binding,
    chapter_index:cursor.chapter_index,
    next_offset:cursor.next_offset,
    active_end:range?.end ?? cursor.next_offset,
    ...(previous?.chapter_index===cursor.chapter_index ? {last_start:previous.start,last_end:previous.end} : {}),
    ...(state.segment_navigation ? {segments:state.segment_navigation} : {})
  };
}

// Undo, redo and checkpoint restores must rebind the relational head in
// the same transaction as its revision. Verify ownership and membership
// again at commit, even if the user detached a book during preparation.
export function bookBindingWrite(ownerId,story,state,revisionId) {
  const binding=state.source_binding;
  if(!binding || binding.document_id===story.document_id) return [];
  if(binding.document_id!==state.document_id) throw new HttpError(409,'story_source_mismatch','存档与作品不一致。');
  return [{
    sql: 'UPDATE sessions SET document_id=?, source_version_id=? WHERE id=? AND owner_id=? AND current_revision_id=? AND document_id=? AND deleted_at IS NULL AND EXISTS ('+
      'SELECT 1 FROM workspace_documents wd JOIN documents d ON d.id=wd.document_id JOIN source_versions sv ON sv.document_id=d.id '+
      'WHERE wd.workspace_id=sessions.workspace_id AND d.id=? AND d.owner_id=sessions.owner_id AND sv.id=? AND sv.revision=?)',
    params:[binding.document_id,binding.source_version_id,story.id,ownerId,revisionId,story.document_id,
      binding.document_id,binding.source_version_id,binding.document_revision], expectChanges:1
  }];
}

export async function switchStoryBook({db,library,ownerId,story,patch,readChapter,createWindow,commit}) {
  const id=patch.document_id;
  if(typeof id!=='string' || !id || Object.keys(patch).some(k=>k!=='document_id')) {
    throw new HttpError(400,'story_book_invalid','请指定当前工作区的一部作品。');
  }
  if(id===story.document_id) return story;
  const doc=await library.getDocument(ownerId,id);
  if(!await db.get('SELECT 1 FROM workspace_documents WHERE workspace_id=? AND document_id=?',[story.workspace_id,id]))
    throw new HttpError(422,'document_not_attached','只能切换到本工作区的作品。');
  const next=structuredClone(story.state);
  const positions=next.source_positions ||= {};
  const saved=Object.hasOwn(positions,id) ? positions[id] : null;
  const revision=saved?.binding?.document_revision ?? doc.source_revision;
  const version=await db.get('SELECT id,original_blob_hash FROM source_versions WHERE document_id=? AND revision=?',[id,revision]);
  if(!version || (saved && (saved.binding.document_id!==id || saved.binding.source_version_id!==version.id)))
    throw new HttpError(409,'source_version_missing','找不到上次使用的原文版本，仍保留当前作品。');
  const index=saved?.chapter_index ?? (await db.get('SELECT MIN(chapter_index) AS idx FROM chapters WHERE document_id=? AND source_revision=? AND codepoint_length>0',[id,revision]))?.idx;
  if(!Number.isSafeInteger(index)) throw new HttpError(422,'source_empty','作品没有可用正文。');
  const {chapter}=await readChapter(ownerId,id,revision,index);
  const document={...doc,source_revision:revision,normalizer_version:saved?.binding?.normalizer_version ?? doc.normalizer_version};
  const offset=saved?.next_offset ?? 0;
  if(!Number.isSafeInteger(offset)||offset<0||offset>chapter.codepoint_length)
    throw new HttpError(409,'story_position_invalid','之前记录的位置已失效，未切换作品。');
  positions[story.document_id]=rememberSource(next);
  delete positions[id];
  next.document_id=id;
  next.source_binding={document_id:id,source_version_id:version.id,document_revision:revision,
    original_blob_hash:version.original_blob_hash,normalizer_version:document.normalizer_version};
  const opening=createWindow(chapter,document,0,next.settings);
  const active=offset?createWindow(chapter,document,offset,next.settings):opening;
  const last=saved?.last_end>saved?.last_start ? buildSourceWindow({chapter,document,start:saved.last_start,exactEnd:saved.last_end}) : null;
  next.cursor={chapter_index:index,chapter_title:chapter.title,next_offset:offset,chapter_end:!active,
    opening_window:opening,active_window:active,last_consumed_window:last};
  const elapsed=Number(next.world.elapsed_minutes)||0;
  next.segment_navigation=saved?.segments ?? {chapters:{},anchor:{chapter_id:chapter.id,source_revision:revision,
    branch_id:story.current_branch_id,chapter_entry_elapsed:elapsed,segment_entry_elapsed:elapsed,current_segment_id:null},triggered:[],receipts:[]};
  if(next.segment_navigation.anchor)next.segment_navigation.anchor.branch_id=story.current_branch_id;
  delete next.world.roleplayPreparation;
  next.generation_epoch=Number(next.generation_epoch||0)+1;
  next.world.messages.push({id:randomUUID(),type:'edit',role:'assistant',timestamp:new Date().toISOString(),
    content:'已切换到《'+doc.title+'》 · '+chapter.title+'。'});
  return commit(next);
}
