import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPreparedChapterMatchesApplication, expectAutoAppliedPreparation } from '../fixtures/retired-preparation-application-contract.mjs';

function readyJob(overrides = {}) {
  const chapterId = 'chapter-1';
  return {
    id: 'job-1',
    status: 'ready',
    result: {
      status: 'ready',
      coverage: { complete: true },
      chapters: [{ chapter: { chapter_id: chapterId }, synopsis: { text: '阿青在窗边握着旧车票。' } }],
      application: {
        job_id: 'job-1',
        document_id: 'document-1',
        artifacts: [{ id: 'artifact-7', chapter_id: chapterId, logical_key: 'chapter:chapter-1', revision: 7, fingerprint: 'sha256:7' }]
      },
      ...overrides
    }
  };
}

test('auto-applied preparation requires ready status, complete coverage, and a clean publication receipt', () => {
  const expected = expectAutoAppliedPreparation(readyJob(), 'chapter-1', 'document-1');
  assert.deepEqual(expected, {
    artifactId: 'artifact-7', chapterId: 'chapter-1', documentId: 'document-1', fingerprint: 'sha256:7',
    logicalKey: 'chapter:chapter-1', revision: 7, synopsisText: '阿青在窗边握着旧车票。'
  });
  assert.throws(() => expectAutoAppliedPreparation({ ...readyJob(), status: 'partial' }, 'chapter-1'), /完整性校验/u);
  assert.throws(() => expectAutoAppliedPreparation(readyJob({ coverage: { complete: false } }), 'chapter-1'), /完整性校验/u);
  assert.throws(() => expectAutoAppliedPreparation(readyJob({ application_error: { message: 'CAS冲突' } }), 'chapter-1'), /CAS冲突/u);
  assert.throws(() => expectAutoAppliedPreparation(readyJob({ application: null }), 'chapter-1'), /发布回执/u);
  assert.throws(() => expectAutoAppliedPreparation(readyJob(), 'chapter-1', 'other-document'), /发布回执/u);
});

test('published chapter readback must match artifact id, revision, fingerprint, and generated synopsis', () => {
  const expected = expectAutoAppliedPreparation(readyJob(), 'chapter-1', 'document-1');
  const artifact = {
    id: 'artifact-7', document_id: 'document-1', chapter_id: 'chapter-1', logical_key: 'chapter:chapter-1',
    revision: 7, fingerprint: 'sha256:7', data: { synopsis: { text: '阿青在窗边握着旧车票。' } }
  };
  assert.equal(assertPreparedChapterMatchesApplication(expected, artifact), artifact);
  for (const mismatch of [
    { ...artifact, id: 'artifact-old' },
    { ...artifact, document_id: 'other-document' },
    { ...artifact, revision: 6 },
    { ...artifact, fingerprint: 'sha256:old' },
    { ...artifact, data: { synopsis: { text: '旧梗概' } } }
  ]) assert.throws(() => assertPreparedChapterMatchesApplication(expected, mismatch), /不一致/u);
});
