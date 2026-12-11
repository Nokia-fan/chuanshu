const UNKNOWN_SUBMISSION_KEY_PREFIX = 'story_turn_unknown_submission:';

export function isStoryTurnResultUnknown(error = {}) {
  if (typeof error.transportUnknown === 'boolean') return error.transportUnknown;
  if (error.jobStatus) {
    return ['interrupted_unknown', 'unknown'].includes(error.jobStatus)
      || ['provider_result_unknown', 'job_wait_timeout'].includes(error.code);
  }
  const status = Number.isInteger(error.httpStatus) ? error.httpStatus : error.status;
  return !Number.isInteger(status) || status >= 500
    || ['service_unreachable', 'invalid_api_response'].includes(error.code);
}

export function getUnknownSubmissionKey(storyId) {
  return `${UNKNOWN_SUBMISSION_KEY_PREFIX}${storyId}`;
}

export function saveUnknownSubmissionMarker(storage, storyId, turnId, fingerprint) {
  if (!storage || !storyId) return;
  const marker = {
    storyId,
    turnId,
    ...(fingerprint?{fingerprint}:{}),
    timestamp: Date.now()
  };
  try {
    storage.setItem(getUnknownSubmissionKey(storyId), JSON.stringify(marker));
  } catch (_) {}
}

export function getUnknownSubmissionMarker(storage, storyId) {
  if (!storage || !storyId) return null;
  try {
    const raw = storage.getItem(getUnknownSubmissionKey(storyId));
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

export function clearUnknownSubmissionMarker(storage, storyId, expectedId) {
  if(expectedId && getUnknownSubmissionMarker(storage,storyId)?.turnId!==expectedId)return;
  if (!storage || !storyId) return;
  try {
    storage.removeItem(getUnknownSubmissionKey(storyId));
  } catch (_) {}
}

export async function actionDigest(text) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text.trim()));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}

export async function handleStoryTurnSubmission({
  storyId, turnId, storage, askConfirm, doRequest, lookupReceipt, submission, refreshHead
}) {
  const marker = getUnknownSubmissionMarker(storage, storyId);
  let effectiveId = turnId;
  const fingerprint=()=>actionDigest(JSON.stringify([submission.branch_id,submission.base_revision,submission.advance_policy,submission.action,...(submission.source_hint?[true]:[])]));
  const failure = (error,isUnknown=false)=>({ok:false,error,isUnknown,turnId:effectiveId});
  const cancel = ()=>({aborted:true,reason:'user_cancelled_after_unknown'});
  const confirmRisk = ()=>askConfirm('上次请求的结果仍无法确认，可能已经产生费用。继续发送可能额外计费，是否继续？');
  const clear = id=>clearUnknownSubmissionMarker(storage,storyId,id);
  const resume = (id,job,preserveDraft)=>({
    ok:true,result:{turn_id:id,job_id:job.id,status:job.status},resumed:true,preserveDraft
  });
  // Recovery never queues work. Resolve the previous request by owner/story/turn first.
  async function reconcile(id) {
    const previous=await lookupReceipt(id);
    if(!previous)return 'missing';
    const {job,receipt,submission:frozen}=previous;
    if(!job?.id || !frozen)throw new Error('暂时无法核对上轮进度，草稿已保留。');
    const sameBranch=frozen.branch_id===submission.branch_id;
    const sameAction=frozen.action_hash===await actionDigest(submission.action) && Boolean(frozen.source_hint)===Boolean(submission.source_hint);
    const sameBase=sameBranch&&frozen.base_revision===submission.base_revision;
    if(previous.status==='committed'||job.status==='ready'){
      if(sameBase && sameAction)return resume(id,job,false);
      if(sameBase){
        // A response was lost, and the player has already typed the next message.
        // Only continue on the exact successor of the original frozen head.
        const latest=await refreshHead();
        if(latest?.id!==storyId||latest.current_branch_id!==submission.branch_id||
          latest.current_revision_id!==receipt?.revision_id||latest.revision!==submission.base_revision+1){
          clear(id);
          return failure(new Error('存档进度已变化，已保留草稿，请核对最新一轮后发送。'));
        }
        submission.base_revision=latest.revision;
      }
      clear(id);
      return 'fresh';
    }
    if(['unknown','interrupted_unknown'].includes(job.status)||job.error?.code==='provider_result_unknown'){
      if(!await confirmRisk())return cancel();
      clear(id);
      return 'fresh';
    }
    if(['failed','cancelled'].includes(job.status)){
      clear(id);
      return 'fresh';
    }
    if(!sameBranch){clear(id);return 'fresh';}
    return resume(id,job,!(sameBase&&sameAction));
  }
  try {
    if(marker?.turnId){
      const resolution=lookupReceipt ? await reconcile(marker.turnId) : 'missing';
      if(typeof resolution==='object')return resolution;
      if(resolution==='missing'){
        if(!await confirmRisk())return cancel();
        effectiveId=marker.fingerprint && submission && marker.fingerprint!==await fingerprint() ? turnId : marker.turnId;
      }
    }
  }catch(error){return failure(error);}
  // A receipt may become visible between the lookup and the retry. Never loop on a collision.
  for(let attempt=0;attempt<2;attempt++){
    try{
      if(lookupReceipt && submission)saveUnknownSubmissionMarker(storage,storyId,effectiveId,await fingerprint());
      const result=await doRequest(effectiveId);
      if(!result?.job_id && !result?.id)throw new Error('尚未收到任务回执。');
      if(!lookupReceipt)clear(effectiveId);
      return {ok:true,result:{...result,turn_id:result.turn_id||effectiveId}};
    }catch(error){
      if(error?.code==='turn_id_conflict' || error?.code==='idempotency_conflict'){
        if(lookupReceipt && !attempt){
          try{
            const resolution=await reconcile(effectiveId);
            if(typeof resolution==='object')return resolution;
            if(resolution==='fresh' && effectiveId!==turnId){effectiveId=turnId;continue;}
          }catch(lookupError){return failure(lookupError);}
        }
        clear(effectiveId);
        return failure(new Error('上轮状态已变化，草稿已保留，请重新发送。'));
      }
      if(!isStoryTurnResultUnknown(error)){clear(effectiveId);return failure(error);}
      if(!lookupReceipt)saveUnknownSubmissionMarker(storage,storyId,effectiveId);
      if(lookupReceipt){
        try{
          const found=await lookupReceipt(effectiveId);
          if(found?.job?.id && found.submission?.branch_id===submission.branch_id &&
              found.submission.base_revision===submission.base_revision &&
              Boolean(found.submission.source_hint)===Boolean(submission.source_hint) &&
              found.submission.action_hash===await actionDigest(submission.action))
            return resume(effectiveId,found.job,false);
        }catch{/* The next click will check the same receipt. */}
      }
      return failure(error,true);
    }
  }
}
