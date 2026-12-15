import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {startBrowserTestRuntime} from '../browser/fixtures/browser-runtime.mjs';

test('本地 HTTP 模拟连续回合，表情只给中文，保留自定义提示词、费用和已存字段',async t=>{
  const ctx=await startBrowserTestRuntime(),r=ctx.runtime,owner=r.ownerId;
  t.after(()=>ctx.cleanup());
  const ws=await r.library.createWorkspace(owner,{name:'表情试验'});
  const {document}=await r.documents.importText(owner,ws.id,{title:'车站',text:'第1章 车站\n'+'乘客站在站台上等车。\n'.repeat(120)+'\n第2章 上车\n'+'看车票。\n'.repeat(120)});
  const template='自定义头部。当前可用表情键：{{expressionKeys}}；含义：{{expressionGuide}}。行为 behavior、expression、expressionKey、psychology、pose.upper、pose.lower 自定义尾部。';
  await r.prompts.save(owner,{base_revision:0,templates:{story:template}});
  let story=await r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,start_chapter_index:1,
    world:{character_policy:'rumu-runtime-v2',title:'回合试验',location:{path:['车站']}},
    characters:[{id:'ch1',fixed:{name:'沈清',role:'同行者'},temporary:{expression:'worried',expressionKey:'worried',location:{path:['车站']}},
      location:{path:['车站']},present:true,variable:{relationship:{trust:46,affection:51}}}]});
  const actor=story.state.world.characters.at(0);
  const calls=[];
  const samples=[['varied','神色几经变化'],['hungry','面露饥色'],['sigh','轻轻叹了口气'],['happy','眉眼带笑'],['她抬眼时，嘴角微微扬起。','她抬眼时，嘴角微微扬起。']];
  const provider=createServer(async(req,res)=>{
    let raw='';
    req.setEncoding('utf8');
    for await(const part of req)raw+=part;
    const payload=JSON.parse(raw);
    calls.push(payload.messages.map(m=>m.content).join('\n'));
    const expression=samples[calls.length-1]?.[0]||'unknown';
    const content=JSON.stringify({narrative:'站台广播第'+calls.length+'次响起。',elapsedMinutes:1,sourceAdvance:false,
      characterChanges:[{id:actor.id,temporary:{expression,expressionKey:'worried'}}]});
    const usage={prompt_tokens:148,completion_tokens:62,total_tokens:210};
    if(payload.stream){
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.end('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}],usage})+'\n\ndata: [DONE]\n\n');
    }else{
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage}));
    }
  });
  await new Promise(ok=>provider.listen(0,'127.0.0.1',ok));
  t.after(()=>provider.close());
  const conn=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:'+provider.address().port+'/v1',chat_model:'fixture-only',api_key:'fixture-only'});
  await r.connections.setActive(owner,conn.id);
  let previous='眉间透着担忧';
  for(const [i,[,zh]] of samples.entries()){
    const {job_id}=await r.stories.queueTurn(owner,story.id,{base_revision:story.revision,branch_id:story.current_branch_id,turn_id:randomUUID(),action:'查看站台上第'+(i+1)+'块标牌。',advance_policy:'stay'});
    r.queue.wake();
    let job;
    for(let j=0;j<400;j++){
      job=await r.jobs.get(owner,job_id);
      if(!['running','validating','queued'].includes(job.status))break;
      await new Promise(ok=>setTimeout(ok,25));
    }
    assert.equal(job.status,'ready',job.error?.code);
    assert.equal(calls.length,i+1);
    const wire=calls[i];
    assert.match(wire,/自定义头部。行为 behavior、expression、psychology、pose.upper、pose.lower 自定义尾部。/u);
    assert.match(wire,/expression 用中文短句写神态/u);
    assert.doesNotMatch(wire,/expressionKey|当前可用表情键|\b(?:happy|sad|angry|neutral|surprised|worried|varied|hungry|sigh)\b/);
    assert.ok(wire.includes(actor.id),'同场角色必须在上下文里');
    assert.ok(wire.includes(previous),'上一轮中文神态应随角色返回上下文');
    story=await r.stories.get(owner,story.id);
    const current=story.state.world.characters.find(c=>c.id===actor.id);
    assert.equal(current.temporary.expression,zh);
    const usage=story.state.world.messages.filter(m=>m.type==='narrative').at(-1).usage;
    assert.deepEqual([usage.request_count,usage.input_tokens,usage.output_tokens],[1,148,62]);
    previous=zh;
  }
  assert.equal((await r.prompts.get(owner)).templates.story.value,template);
});
