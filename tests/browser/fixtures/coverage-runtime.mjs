import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { startBrowserTestRuntime,completeSyntheticCharacterCandidate } from './browser-runtime.mjs';

export const originalSizes=[1326,1156,533,1701,1728,1526,2261,1832,2111,559,2220,1352,1721,2091,2039,1591,1433,2081,864,799,2241,2079,2088,2092];
export const groupNames=['阿青','林溪','许然','钟宁','沈芷','卓雅','白杨','方川'];
export function sourceText(sizes=originalSizes) {
  return sizes.map((size,i)=>{
    const first=i===0?'晨钟刚响。':'';
    const last=i===sizes.length-1?'阿青小时候曾救过一只白鹭。林溪在雨后敲响晚钟。':'';
    const head=first+groupNames.join('、')+'在窗边等雨停。';
    return '第'+(i+1)+'章 风雨\n'+head+'雨'.repeat(size-head.length-last.length)+last;
  }).join('\n');
}
export function candidate(name,details=false) {
  const {character}=completeSyntheticCharacterCandidate().candidates[0];
  character.fixed.name=name;
  character.fixed.age='23岁';
  if(details) {
    character.variable.memories=[{text:'小时候曾救过一只白鹭'}];
    character.variable.possibilities=[{condition:'再见白鹭',prompt:'想起曾救过一只白鹭，停下脚步'}];
  }
  return {character};
}
export function autoReply(payload) {
  if(payload.task==='extract_character_evidence') {
    const text=payload.source_ranges.map(r=>r.text).join('');
    return {facts:[{name:'阿青',fact:text.includes('救过一只白鹭')?'小时候曾救过一只白鹭':text.includes('晨钟刚响')?'晨钟刚响':'在窗边等雨停'}]};
  }
  if(payload.task==='merge_character_evidence') return {facts:[payload.facts.at(-1)]};
  const names=payload.target_names?.length?payload.target_names:groupNames.filter(n=>!payload.exclude_names?.includes(n)).slice(0,payload.candidate_limit);
  return {candidates:names.map(name=>candidate(name))};
}

export async function coverageFixture({respond=autoReply,text=sourceText(),pattern='阿青',options={},model='deepseek-flash',story=false}={}) {
  const ctx=await startBrowserTestRuntime();
  const runtime=ctx.runtime,owner=runtime.ownerId;
  const calls=[];
  const provider=createServer(async(req,res)=>{
    try {
      let raw='';
      req.setEncoding('utf8');
      for await(const data of req) raw+=data;
      const wire=JSON.parse(raw);
      const payload=JSON.parse(wire.messages.at(-1).content);
      calls.push({payload,wire});
      const result=await respond(payload,calls.length,wire);
      res.setHeader('content-type','application/json');
      if(result.httpError) {
        res.statusCode=result.httpError;
        return res.end(JSON.stringify({error:{code:result.code,message:result.message}}));
      }
      res.end(JSON.stringify({model,choices:[{finish_reason:result.finish_reason||'stop',
        message:{role:'assistant',content:JSON.stringify(result)}}],usage:{prompt_tokens:21,completion_tokens:13,total_tokens:34}}));
    } catch(error) { res.statusCode=500;res.end(JSON.stringify({message:error.message})); }
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const cleanup=async()=>{await ctx.cleanup();await new Promise(resolve=>provider.close(resolve));};
  try {
    const ws=await runtime.library.createWorkspace(owner,{name:'原文覆盖测试'});
    const {document}=await runtime.documents.importText(owner,ws.id,{title:'雨中的白鹭',text});
    const connection=await runtime.connections.save(owner,{name:'本地模拟',provider:'test',base_url:'http://127.0.0.1:'+provider.address().port+'/v1',chat_model:model,options,api_key:'synthetic-only'});
    await runtime.connections.setActive(owner,connection.id);
    let session;
    if(story) session=await runtime.stories.create(owner,{workspace_id:ws.id,document_id:document.id,start_chapter_index:0,characters:[],
      world:{title:'等雨停',location:{path:['车站']},prompt:'保留这句世界设定。'}});
    const scope={workspace_id:ws.id,document_id:document.id,document_revision:document.source_revision,
      mode:'combined',keyword_spec:{patterns:[pattern],left_chars:20000,right_chars:20000,align_mode:'exact'},input_budget:12000};
    const preview=await runtime.library.previewSourceScope(owner,scope);
    async function api(route,body,expected=200) {
      const reply=await fetch(ctx.baseUrl+'/api/v1/'+route,{method:body?'POST':'GET',headers:{origin:ctx.baseUrl,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
      const value=await reply.json();
      assert.equal(reply.status,expected,value.error?.message||route);
      return value;
    }
    async function wait(jobId) {
      for(let n=0;n<360;n++){
        const job=await api('jobs/'+jobId);
        if(!['queued','running','validating'].includes(job.status))return job;
        await delay(25);
      }
      throw Error('generation timed out');
    }
    async function generate(params={}) {
      const body={...scope,profile_policy:'complete',target_names:['阿青'],candidate_limit:1,retry_count:2,max_tokens:0,request_id:randomUUID(),...params};
      const {job_id}=await api('generation-jobs',body,202);
      return wait(job_id);
    }
    return {...ctx,owner,ws,document,session,calls,cleanup,generate,api,wait,scope,preview};
  } catch(error) {await cleanup();throw error;}
}
