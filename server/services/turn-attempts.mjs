import { HttpError } from '../http/errors.mjs';
import { mergeProviderUsage } from './token-usage.mjs';

const recoverable = new Set([
  'turn_json_invalid','turn_schema_invalid','turn_narrative_invalid','turn_repetition',
  'future_source_leak',
]);
export const MAX_TURN_RETRIES = 2;
const stamp = () => new Date().toISOString();

export function prepareTurnOutput(output) {
  const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!record(output)) throw new HttpError(422,'turn_schema_invalid','回合输出必须是 JSON 对象。');
  for (const field of ['player','world','sceneProgression','sourceProgression']) {
    if (!record(output[field])) delete output[field];
  }
  for (const field of ['characterChanges','replies','npcChanges','spatialChanges','eventChanges','possibilityToggles']) {
    if (Array.isArray(output[field])) output[field]=output[field].filter(record);
    else delete output[field];
  }
  const narrative = output.narrative;
  if (typeof narrative !== 'string' || !narrative.trim() || narrative.length > 30000)
    throw new HttpError(422,'turn_narrative_invalid','模型缺少有效 narrative 正文。');
  // Detect runaway identical paragraphs or sentence loops, not normal repeated dialogue.
  const parts = narrative.split(/(?:[。！？!?]+|\r?\n)+/u).map(s=>s.trim()).filter(Boolean);
  const seen = new Map();
  for (const s of parts) {
    if (s.length < 14) continue;
    const n = (seen.get(s)||0)+1;
    if (n>=3 && s.length*n>=narrative.length*.55)
      throw new HttpError(422,'turn_repetition','本轮正文出现明显重复。');
    seen.set(s,n);
  }
}

// One saved provider response per attempt. Replays never reissue a saved or uncertain call.
export async function runTurnAttempts({db,jobs,job,metadata,send,validate}) {
  const attempts = [];
  let feedback = '';
  for (let index=0; index<=MAX_TURN_RETRIES; index++) {
    const row = await db.get('SELECT status,result_json FROM job_batches WHERE job_id=? AND batch_index=?',[job.id,index]);
    let response;
    if (row?.status === 'result_saved' && row.result_json) response=JSON.parse(row.result_json);
    else {
      if (row) throw new HttpError(502,'provider_result_unknown','上次请求结果尚未确认，未自动重发。');
      const now=stamp();
      const inserted=await db.run(
        "INSERT OR IGNORE INTO job_batches(id,job_id,batch_index,status,request_json,created_at,updated_at) SELECT ?,?,?,'requesting',?,?,? FROM jobs WHERE id=? AND owner_id=? AND status IN ('running','validating') AND cancel_requested=0",
        [job.id+'_model_output_'+index,job.id,index,JSON.stringify({...metadata,attempt:index+1}),now,now,job.id,job.owner_id]);
      if (!inserted.changes) throw new HttpError(409,'turn_attempt_conflict','回合已取消或正在处理，未重复发送。');
      if (index) await jobs.event(job.owner_id,job.id,'progress',{stage:'turn_json_retry',retry:index,limit:MAX_TURN_RETRIES,message:'正在修正回合格式（'+index+'/'+MAX_TURN_RETRIES+'）'});
      // Transport failures and unknown billing outcomes deliberately bypass the validation retry loop.
      response=await send(feedback);
      await db.run("UPDATE job_batches SET status='result_saved',result_json=?,updated_at=? WHERE job_id=? AND batch_index=? AND status='requesting'",
        [JSON.stringify(response),stamp(),job.id,index]);
    }
    attempts.push(response);
    const attemptIds=attempts.map(a=>a.attempt_id).filter(Boolean);
    const result={...response,attempt_ids:attemptIds,usage:attempts.length>1 ? mergeProviderUsage(attempts.map(a=>a.usage).filter(Boolean)) : response.usage};
    try { return {providerResult:result,...validate(result)}; }
    catch (error) {
      if (!recoverable.has(error.code) || index>=MAX_TURN_RETRIES) throw error;
      feedback='上次回合格式错误（'+error.code+'），没有提交。请重新给出单个完整 JSON 对象，含非空 narrative 和 elapsedMinutes。只写变化，每名角色在同一列表出现一次，避免重复正文，不要引用预读中的未知姓名，不要附解释。';
    }
  }
}
