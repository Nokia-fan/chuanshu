import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../..', import.meta.url));
let src=await fs.readFile(root+'/tests/integration/chapter-segment-navigation.test.mjs','utf8');
src=src.slice(0,src.indexOf('function syntheticTurnOutput'));
src=src.replace('../../server.mjs',new URL('../../server.mjs',import.meta.url).href).replace('async function fixture(','export async function fixture(');
const {fixture}=await import('data:text/javascript;base64,'+Buffer.from(src).toString('base64'));
const cleanup=[];
const f=await fixture({after:fn=>cleanup.push(fn)});
const r=f.runtime;
let calls=0;
try {
 r.connections.snapshot=async()=>({id:'mock',model:'mock',purpose:'chat'});
 r.connections.fromSnapshot=async()=>({api_key:'mock'});
 r.provider.request=async(opts)=>{calls++;assert.equal(typeof opts,'object');return{content:JSON.stringify({condition:{type:'chapter_elapsed_gte',minutes:15},time_cost_minutes:0,explanation:'15分钟'}),finish_reason:'stop',usage:{input_tokens:1,output_tokens:1}}};
 await new Promise(ok=>r.server.listen(0,'127.0.0.1',ok));
 const base='http://127.0.0.1:'+r.server.address().port;
 const nav=await r.stories.chapterNavigation(f.ownerId,f.story.id);
 const body={base_revision:nav.base_revision,artifact_id:nav.artifact_id,target_segment_id:nav.segments[1].id,natural_language:'进入本章15分钟',request_id:'http-one'};
 const post=(payload=body)=>fetch(base+'/api/v1/stories/'+f.story.id+'/chapter-navigation/draft',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
 const response=await post();const result=await response.json();
 assert.equal(response.status,202,JSON.stringify(result));
 let job;
 for(let i=0;i<100;i++){job=await r.jobs.get(f.ownerId,result.job_id);if(['ready','failed','interrupted_unknown'].includes(job.status))break;await new Promise(ok=>setTimeout(ok,30));}
 assert.equal(job.status,'ready',JSON.stringify(job.error));assert.equal(job.result.status,'draft');assert.equal(job.result.draft.enabled,false);
 const replay=await(await post()).json();assert.equal(replay.job_id,result.job_id);
 const read=await(await fetch(base+'/api/v1/jobs/'+result.job_id)).json();assert.equal(read.result.status,'draft');assert.equal(calls,1);
 const changed=await post({...body,natural_language:'其他条件'});assert.equal(changed.status,409);
 const rule={...read.result.draft,id:'confirmed-rule',enabled:true};
 const confirmed=await r.stories.configureChapterNavigation(f.ownerId,f.story.id,{base_revision:nav.base_revision,artifact_id:nav.artifact_id,rules:[rule]});
 const replayAfterRevision=await post();assert.equal(replayAfterRevision.status,202);assert.equal((await replayAfterRevision.json()).job_id,result.job_id);assert.equal(calls,1);
 assert.equal((await r.stories.chapterNavigation(f.ownerId,f.story.id)).rules[0].enabled,true);
 const evidence={status:'passed',synthetic:true,httpStatus:202,jobId:result.job_id,providerCalls:calls,replayJobId:replay.job_id,changedPayloadStatus:409,confirmedRevision:confirmed.revision,result:read.result};
 console.log('DRAFT_HTTP_VERIFIED',JSON.stringify(evidence));
} finally {r.queue.active=false;r.server.closeAllConnections();await new Promise(ok=>r.server.close(ok));for(const fn of cleanup)await fn();}
