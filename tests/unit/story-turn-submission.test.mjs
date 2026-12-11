import { describe, it } from 'node:test';
import assert from 'node:assert';
import { handleStoryTurnSubmission, isStoryTurnResultUnknown, saveUnknownSubmissionMarker, getUnknownSubmissionMarker, getUnknownSubmissionKey } from '../../public/story-turn-submission.mjs';

describe('StoryTurnSubmission Helper', () => {
  it('distinguishes terminal job failures from uncertain transport outcomes', () => {
    assert.equal(isStoryTurnResultUnknown({ jobStatus: 'failed', httpStatus: 422, code: 'character_patch_invalid', transportUnknown: false }), false);
    assert.equal(isStoryTurnResultUnknown({ jobStatus: 'interrupted_unknown', code: 'provider_result_unknown', transportUnknown: true }), true);
    assert.equal(isStoryTurnResultUnknown({ status: 422, code: 'character_patch_invalid' }), false);
    assert.equal(isStoryTurnResultUnknown({ code: 'service_unreachable' }), true);
  });

  it('should execute request once and clear marker on success', async () => {
    let callCount = 0;
    const storage = new Map();
    const mockStorage = {
        setItem: (k, v) => storage.set(k, v),
        getItem: (k) => storage.get(k) || null,
        removeItem: (k) => storage.delete(k)
    };

    await handleStoryTurnSubmission({
      storyId: 's1',
      turnId: 't1',
      storage: mockStorage,
      askConfirm: async () => true,
      doRequest: async (turnId) => { callCount++; return { job_id: 'j1' }; }
    });

    assert.equal(callCount, 1);
    assert.strictEqual(mockStorage.getItem(getUnknownSubmissionKey('s1')), null);
  });

  it('should persist marker on unknown error and require confirmation on next call', async () => {
    const storage = new Map();
    const mockStorage = {
        setItem: (k, v) => storage.set(k, v),
        getItem: (k) => storage.get(k) || null,
        removeItem: (k) => storage.delete(k)
    };

    // First call: unknown error (e.g., timeout/5xx)
    await handleStoryTurnSubmission({
      storyId: 's1',
      turnId: 't1',
      storage: mockStorage,
      askConfirm: async () => true,
      doRequest: async () => { throw { status: 500 }; }
    });
    const saved = getUnknownSubmissionMarker(mockStorage, 's1');
    assert.equal(saved.turnId, 't1');
    assert.strictEqual(saved.action, undefined, 'must not store action text');

    // Second call: user cancels confirm -> zero POST
    let callCount = 0;
    const cancelRes = await handleStoryTurnSubmission({
      storyId: 's1',
      turnId: 't2',
      storage: mockStorage,
      askConfirm: async () => false,
      doRequest: async () => { callCount++; return { job_id: 'j2' }; }
    });
    assert.equal(cancelRes.aborted, true);
    assert.equal(callCount, 0, 'cancelling confirm must make zero POST');

    // Third call: user confirms -> exactly one POST with original turnId, clears marker
    let receivedTurnId = null;
    const confirmRes = await handleStoryTurnSubmission({
      storyId: 's1',
      turnId: 't3',
      storage: mockStorage,
      askConfirm: async () => true,
      doRequest: async (turnId) => { callCount++; receivedTurnId = turnId; return { job_id: 'j3' }; }
    });
    assert.equal(callCount, 1);
    assert.equal(receivedTurnId, 't1', 'retrying after unknown marker must reuse the original turnId (nonce)');
    assert.equal(confirmRes.ok, true);
    assert.strictEqual(getUnknownSubmissionMarker(mockStorage, 's1'), null, 'marker cleared on success');

    // Unrelated story is not affected
    saveUnknownSubmissionMarker(mockStorage, 'other-story', 't-other');
    let otherAsked = false;
    await handleStoryTurnSubmission({
      storyId: 's1',
      turnId: 't4',
      storage: mockStorage,
      askConfirm: async () => { otherAsked = true; return true; },
      doRequest: async () => ({ job_id: 'j4' })
    });
    assert.equal(otherAsked, false, 'unrelated story marker does not block s1');
  });
});

import { actionDigest, clearUnknownSubmissionMarker } from '../../public/story-turn-submission.mjs';
function recoveryCase(overrides={}) {
  const data=new Map(),calls=[];
  const storage={setItem:(k,v)=>data.set(k,v),getItem:k=>data.get(k),removeItem:k=>data.delete(k)};
  saveUnknownSubmissionMarker(storage,'s','old');
  const submission={branch_id:'b',base_revision:3,advance_policy:'auto',action:'下一条'};
  const receipt=async()=>({job:{id:'job-old',status:'ready'},status:'committed',receipt:{revision:3,revision_id:'r3'},
    submission:{branch_id:'b',base_revision:2,action_hash:await actionDigest('上一条'),advance_policy:'stay'}});
  const params={storyId:'s',turnId:'new',storage,submission,lookupReceipt:receipt,
    askConfirm:async()=>{throw new Error('unexpected confirmation');},
    doRequest:async id=>{calls.push([id,submission.base_revision]);return {job_id:'job-new',turn_id:id};},...overrides};
  return {params,calls,storage,receipt,submit:()=>handleStoryTurnSubmission(params)};
}

describe('recovering turns by receipt',()=>{
  it('does not reuse an old completed ID for a new message or an intentional repeated line',async()=>{
    for(const action of ['下一条','上一条']){
      const c=recoveryCase();c.params.submission.action=action;
      assert.equal((await c.submit()).ok,true);assert.deepEqual(c.calls,[['new',3]]);
      clearUnknownSubmissionMarker(c.storage,'s','old');
      assert.equal(getUnknownSubmissionMarker(c.storage,'s').turnId,'new');
    }
  });
  it('recovers a lost response without another POST, even if the selector has changed',async()=>{
    const c=recoveryCase();Object.assign(c.params.submission,{base_revision:2,action:'上一条'});
    assert.equal((await c.submit()).result.job_id,'job-old');assert.equal(c.calls.length,0);
  });
  it('loads the exact successor before sending a different draft and never crosses branches',async()=>{
    for(const branch of ['b','different']){
      const c=recoveryCase({refreshHead:async()=>({id:'s',current_branch_id:branch,current_revision_id:'r3',revision:3})});
      c.params.submission.base_revision=2;
      assert.equal((await c.submit()).ok,branch==='b');
      assert.deepEqual(c.calls,branch==='b'?[['new',3]]:[]);
    }
  });
  it('watches an in-flight request, keeping changed input intact',async()=>{
    const c=recoveryCase();c.params.lookupReceipt=async()=>({...await c.receipt(),status:'queued',job:{id:'pending',status:'running'}});
    const r=await c.submit();assert.equal(r.preserveDraft,true);assert.equal(r.result.job_id,'pending');assert.equal(c.calls.length,0);
  });
  it('does not resend while the receipt service is unavailable, or when the user declines an uncertain fee',async()=>{
    const c=recoveryCase({lookupReceipt:async()=>{throw new Error('offline');}});
    assert.equal((await c.submit()).ok,false);assert.equal(c.calls.length,0);
    c.params.lookupReceipt=async()=>({...await c.receipt(),status:'interrupted_unknown',job:{id:'unknown',status:'interrupted_unknown'}});
    c.params.askConfirm=async()=>false;assert.equal((await c.submit()).aborted,true);assert.equal(c.calls.length,0);
    c.params.askConfirm=async()=>true;assert.equal((await c.submit()).ok,true);assert.deepEqual(c.calls,[['new',3]]);
  });
  it('resolves a late receipt after a 409 exactly once and keeps the real turn ID',async()=>{
    const c=recoveryCase({askConfirm:async()=>true});let checks=0;
    c.params.lookupReceipt=async()=>++checks===1?null:c.receipt();
    c.params.doRequest=async id=>{c.calls.push(id);if(id==='old')throw {status:409,code:'turn_id_conflict'};return {job_id:'j'};};
    const r=await c.submit();assert.equal(r.result.turn_id,'new');assert.deepEqual(c.calls,['old','new']);
  });
  it('reuses the original nonce only for the same unresolved payload and never stores the action text',async()=>{
    for (const edit of [false,true]){
      const c=recoveryCase({lookupReceipt:async()=>null,askConfirm:async()=>true});
      clearUnknownSubmissionMarker(c.storage,'s');
      const send=c.params.doRequest;c.params.doRequest=async()=>{throw {status:503};};
      assert.equal((await c.submit()).isUnknown,true);
      assert.ok(!JSON.stringify(getUnknownSubmissionMarker(c.storage,'s')).includes('下一条'));
      c.params.turnId='later';c.params.doRequest=send;if(edit)c.params.submission.action='改过';
      assert.equal((await c.submit()).ok,true);assert.deepEqual(c.calls,[[edit?'later':'new',3]]);
    }
  });
});
