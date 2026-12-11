import { test } from 'node:test';
import assert from 'node:assert';
import { submitWithRevisionRecovery } from '../../public/request-recovery.mjs';

test('1. 一次409故事冲突后成功且request_id/retry_nonce相同只base变', async () => {
  const payloads = [];
  const submit = async (body) => {
    payloads.push(body);
    if (payloads.length === 1) {
      const err = new Error('revision conflict');
      err.status = 409;
      err.code = 'story_revision_conflict';
      throw err;
    }
    return { ok: true, job_id: 'job-1' };
  };

  const originalStory = {
    id: 's1',
    document_id: 'd1',
    current_branch_id: 'b1',
    revision: 10,
    state: { source_binding: { document_revision: 1 } }
  };

  const updatedStory = {
    id: 's1',
    document_id: 'd1',
    current_branch_id: 'b1',
    revision: 11,
    state: { source_binding: { document_revision: 1 } }
  };

  const initialPayload = {
    content: 'hello',
    request_id: 'req-123',
    retry_nonce: 'nonce-abc',
    base_revision: 10
  };

  const res = await submitWithRevisionRecovery({
    submit,
    readCurrent: async () => updatedStory,
    payload: initialPayload,
    originalStory,
    isBound: () => true
  });

  assert.strictEqual(res.recovered, true);
  assert.strictEqual(res.story.revision, 11);
  assert.strictEqual(payloads.length, 2);
  assert.strictEqual(payloads[0].request_id, 'req-123');
  assert.strictEqual(payloads[0].retry_nonce, 'nonce-abc');
  assert.strictEqual(payloads[0].base_revision, 10);
  assert.strictEqual(payloads[1].request_id, 'req-123');
  assert.strictEqual(payloads[1].retry_nonce, 'nonce-abc');
  assert.strictEqual(payloads[1].base_revision, 11);
});

test('2. 第二次冲突只2次，不再重试并抛出', async () => {
  let callCount = 0;
  const submit = async (body) => {
    callCount++;
    const err = new Error('conflict ' + callCount);
    err.status = 409;
    err.code = 'story_revision_conflict';
    throw err;
  };

  const originalStory = {
    id: 's1',
    document_id: 'd1',
    current_branch_id: 'b1',
    revision: 10,
    state: { source_binding: { document_revision: 1 } }
  };

  await assert.rejects(async () => {
    await submitWithRevisionRecovery({
      submit,
      readCurrent: async () => ({ ...originalStory, revision: 11 }),
      payload: { request_id: 'req-1', base_revision: 10 },
      originalStory,
      isBound: () => true
    });
  }, (err) => {
    assert.strictEqual(err.message, 'conflict 2');
    return true;
  });

  assert.strictEqual(callCount, 2);
});

test('3. network网络错误0重发', async () => {
  let callCount = 0;
  const submit = async () => {
    callCount++;
    throw new TypeError('Failed to fetch');
  };

  await assert.rejects(async () => {
    await submitWithRevisionRecovery({
      submit,
      readCurrent: async () => ({}),
      payload: { request_id: 'req-1' },
      originalStory: { id: 's1' },
      isBound: () => true
    });
  }, (err) => {
    assert(err instanceof TypeError);
    return true;
  });

  assert.strictEqual(callCount, 1);
});

test('4. unknown或其他409错误0重发', async () => {
  let callCount = 0;
  const submit = async () => {
    callCount++;
    const err = new Error('Other conflict');
    err.status = 409;
    err.code = 'decision_card_conflict';
    throw err;
  };

  await assert.rejects(async () => {
    await submitWithRevisionRecovery({
      submit,
      readCurrent: async () => ({}),
      payload: { request_id: 'req-1' },
      originalStory: { id: 's1' },
      isBound: () => true
    });
  }, (err) => {
    assert.strictEqual(err.code, 'decision_card_conflict');
    return true;
  });

  assert.strictEqual(callCount, 1);
});

test('5. branch/source/document变更0重发', async () => {
  const originalStory = {
    id: 's1',
    document_id: 'd1',
    current_branch_id: 'b1',
    revision: 10,
    state: { source_binding: { document_revision: 1 } }
  };

  // 5a. document_id 变化
  let callCount = 0;
  const submit1 = async () => {
    callCount++;
    const err = new Error('conflict');
    err.status = 409;
    err.code = 'story_revision_conflict';
    throw err;
  };
  await assert.rejects(async () => {
    await submitWithRevisionRecovery({
      submit: submit1,
      readCurrent: async () => ({ ...originalStory, document_id: 'd2', revision: 11 }),
      payload: { request_id: 'req-1' },
      originalStory,
      isBound: () => true
    });
  });
  assert.strictEqual(callCount, 1);

  // 5b. branch_id 变化
  callCount = 0;
  const submit2 = async () => {
    callCount++;
    const err = new Error('conflict');
    err.status = 409;
    err.code = 'story_revision_conflict';
    throw err;
  };
  await assert.rejects(async () => {
    await submitWithRevisionRecovery({
      submit: submit2,
      readCurrent: async () => ({ ...originalStory, current_branch_id: 'b2', revision: 11 }),
      payload: { request_id: 'req-1' },
      originalStory,
      isBound: () => true
    });
  });
  assert.strictEqual(callCount, 1);

  // 5c. document_revision 变化
  callCount = 0;
  const submit3 = async () => {
    callCount++;
    const err = new Error('conflict');
    err.status = 409;
    err.code = 'story_revision_conflict';
    throw err;
  };
  await assert.rejects(async () => {
    await submitWithRevisionRecovery({
      submit: submit3,
      readCurrent: async () => ({
        ...originalStory,
        revision: 11,
        state: { source_binding: { document_revision: 2 } }
      }),
      payload: { request_id: 'req-1' },
      originalStory,
      isBound: () => true
    });
  });
  assert.strictEqual(callCount, 1);
});

test('6. isBound变false不重发', async () => {
  let callCount = 0;
  const submit = async () => {
    callCount++;
    const err = new Error('conflict');
    err.status = 409;
    err.code = 'story_revision_conflict';
    throw err;
  };

  let bound = true;
  await assert.rejects(async () => {
    await submitWithRevisionRecovery({
      submit,
      readCurrent: async () => {
        bound = false;
        return {
          id: 's1',
          document_id: 'd1',
          current_branch_id: 'b1',
          revision: 11,
          state: { source_binding: { document_revision: 1 } }
        };
      },
      payload: { request_id: 'req-1' },
      originalStory: {
        id: 's1',
        document_id: 'd1',
        current_branch_id: 'b1',
        revision: 10,
        state: { source_binding: { document_revision: 1 } }
      },
      isBound: () => bound
    });
  });

  assert.strictEqual(callCount, 1);
});
