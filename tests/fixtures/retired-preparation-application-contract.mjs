export function expectAutoAppliedPreparation(job, chapterId, documentId) {
  const result = job?.result;
  if (!job || !['ready', 'committed'].includes(job.status)
      || result?.status !== 'ready' || result?.coverage?.complete !== true
      || (result.quality && result.quality.complete !== true)) {
    throw new Error('章节梗概未通过完整性校验，原有资料保持不变。');
  }
  if (result.application_error) {
    throw new Error(result.application_error.message || '章节梗概已生成，但发布失败；原有资料保持不变。');
  }

  const application = result.application;
  if (!application || application.job_id !== job.id || application.document_id !== documentId) {
    throw new Error('章节梗概已生成，但没有可核对的发布回执；请刷新章节资料确认保存状态。');
  }
  const chapter = result.chapters?.find((item) => String(item.chapter?.chapter_id) === String(chapterId));
  const artifacts = application.artifacts;
  const artifact = Array.isArray(artifacts) && artifacts.length === 1 ? artifacts[0] : null;
  const logicalKey = `chapter:${chapterId}`;
  const synopsisText = chapter?.synopsis?.text;
  if (!artifact || String(artifact.chapter_id) !== String(chapterId)
      || artifact.logical_key !== logicalKey || typeof artifact.id !== 'string' || !artifact.id
      || !Number.isSafeInteger(Number(artifact.revision)) || Number(artifact.revision) < 1
      || typeof artifact.fingerprint !== 'string' || !artifact.fingerprint
      || typeof synopsisText !== 'string' || !synopsisText.trim()) {
    throw new Error('章节梗概已生成，但发布回执缺少完整章节资料；请刷新后检查。');
  }

  return {
    artifactId: artifact.id,
    chapterId: String(chapterId),
    documentId,
    fingerprint: artifact.fingerprint,
    logicalKey,
    revision: Number(artifact.revision),
    synopsisText
  };
}

export function assertPreparedChapterMatchesApplication(expected, artifact) {
  const data = artifact?.data || artifact;
  if (!expected || !artifact || artifact.id !== expected.artifactId
      || artifact.document_id !== expected.documentId
      || String(artifact.chapter_id || data?.chapter?.chapter_id) !== expected.chapterId
      || artifact.logical_key !== expected.logicalKey
      || Number(artifact.revision) !== expected.revision
      || artifact.fingerprint !== expected.fingerprint
      || data?.synopsis?.text !== expected.synopsisText) {
    throw new Error('保存后的章节资料与发布回执不一致；没有确认成功，请重新读取后检查。');
  }
  return artifact;
}
