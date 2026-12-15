import assert from 'node:assert/strict';

// Synthetic pre-upgrade import. The legacy reader saw all prefixed titles
// as inline text, then recognised only the final two unprefixed chapters.
export async function legacyCompilation(r,owner,ws,title='潮汐合订本') {
  const intro=['本册说明。','前传：桥边 前言','第一把钥匙。','前传：桥边 【第一卷 雨天】','题记留在这里。',
    '前传：桥边 第一章 清早','渡口有船。','前传：桥边 第二章 入夜','从桥上下来。','第一部 前言','街灯亮起。','第一部 第一章 归途',
    '路旁一棵树，🪶落在石阶上。',...Array.from({length:80},(_,i)=>'在第'+(i+1)+'级石阶上休息。'),'第四部'];
  const last=['第一章 晴日','海面清亮。','第二章 夕阳','云朵慢慢散去。'];
  const original=[...intro,...last].join('\n');
  const {document:d,chapter_count:count}=await r.documents.importText(owner,ws.id,{title,text:[intro.join(' '),...last].join('\n')});
  assert.equal(count,3);
  const {hash}=await r.documents.blobs.put(Buffer.from(original));
  const revision='sha256-'+hash;
  await r.db.batch([
    {sql:'UPDATE documents SET byte_hash=?,content_hash=?,source_revision=? WHERE id=? AND owner_id=?',params:[hash,hash,revision,d.id,owner],expectChanges:1},
    {sql:'UPDATE source_versions SET original_blob_hash=?,canonical_hash=?,revision=? WHERE document_id=?',params:[hash,hash,revision,d.id],expectChanges:1},
    {sql:'UPDATE chapters SET source_revision=? WHERE document_id=?',params:[revision,d.id],expectChanges:count},
    {sql:'UPDATE document_chunks SET source_revision=? WHERE document_id=?',params:[revision,d.id]}
  ]);
  const book=await r.library.getDocument(owner,d.id);
  const [first]= (await r.library.listChapters(owner,d.id)).items;
  const before=(await r.documents.getChapterText(owner,first.id)).text;
  return {book,original,before};
}
