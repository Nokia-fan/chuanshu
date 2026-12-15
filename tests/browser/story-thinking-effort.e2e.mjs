import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { startBrowserTestRuntime } from './fixtures/browser-runtime.mjs';

const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
const out=process.env.CHUANSHU_TEST_EVIDENCE_DIR;
const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
async function setup(t){
  let runtime,owner,ws,url;
  {
    const ctx=await startBrowserTestRuntime();
    t.after(()=>ctx.cleanup());
    runtime=ctx.runtime;owner=runtime.ownerId;url=ctx.baseUrl;
    ws=await runtime.library.createWorkspace(owner,{name:'南北漫游'});
  }
  const importBook=async title=>(await runtime.documents.importText(owner,ws.id,{title,text:
    ['初见','相约','重逢'].map((x,i)=>'第'+(i+1)+'章 '+x+'\n'+title+'开头'+x+'。拾叶。\n'+
      Array.from({length:80},(_,j)=>'　　'+title+'的第'+(j+1)+'排，长椅上落满了梧桐叶。有人捡起一片放进书里。'+
        (i===1&&j===49?'唯一信物🪶在这里。':'')).join('\n')+'\n'+title+'结尾'+x+'。').join('\n\n')})).document;
  const a=await importBook('南城'),b=await importBook('北镇');
  const created=await runtime.stories.create(owner,{workspace_id:ws.id,document_id:a.id,advance_mode:'codepoints',
    start_chapter_index:1,world:{title:'两地漫游',location:{path:['车站']}},
    characters:[{id:'ch1',fixed:{name:'沈清',role:'同行者'},temporary:{behavior:'看车次',location:{path:['车站']}},
      location:{path:['车站']},present:true,variable:{relationship:{trust:46,affection:51}}}]});
  await runtime.stories.shiftSource(owner,created.id,{base_revision:created.revision,branch_id:created.current_branch_id,delta:112,unit:'codepoints'});
  const read=()=>runtime.stories.get(owner,created.id);
  return {a,b,url,read};
}

test('扮演档位 / '+engine,async suite=>{
const {a,b,url,read}=await setup(suite);
for(const [width,height] of [[360,780],[1440,900],[834,1112],[390,844],[844,390]]) {
  await suite.test('本地'+' '+engine+' '+width+' 自动保存、刷新、草稿及布局',async t=>{
    const original=await read();
    const browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});

    const page=await browser.newPage({viewport:{width,height},isMobile:width<1200,hasTouch:width<1200,colorScheme:width<800?'dark':'light'});
    page.setDefaultTimeout(7200);
    const errors=[],models=[],posts=[];
    const at=selector=>page.locator(selector);
    const shot=async key=>{if(out)await page.screenshot({path:join(out,width+'-'+key+'.png')});};
    page.on('pageerror',e=>errors.push(e.stack||e.message));
    page.on('request',req=>{

      if(req.method()==='POST'&&/\/(turns|generation-jobs)$/.test(req.url()))models.push(req.url());
      if(req.method()==='POST'&&req.url().endsWith('/edits'))posts.push(req.postDataJSON());
    });
    const openStory=async()=>{
      await at('#story-title').filter({hasText:'两地漫游'}).waitFor();
      await at('#story-action').waitFor();
    };

    try{
      await page.goto(url);await openStory();
      const choice=at('#story-thinking-effort');
      await choice.waitFor();
      assert.equal(await choice.inputValue(),original.state.settings.thinking_effort||'auto');
      assert.equal(await at('#story-initial-thinking-effort option').count(),5);
      await at('#story-action').fill('没有发送的草稿');
      await at('#story-advance-policy').selectOption('stay');
      const level=await choice.inputValue()==='none'?'high':'none';
      const saved=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/edits'));
      await choice.selectOption(level);assert.ok((await saved).ok());
      await page.waitForFunction(()=>!document.querySelector('#story-thinking-effort').disabled);
      assert.equal((await read()).state.settings.thinking_effort,level);
      assert.equal(await at('#story-advance-policy').inputValue(),'stay');
      assert.equal(await at('#story-action').inputValue(),'没有发送的草稿');
      await shot('effort');
      await page.reload();await openStory();
      assert.equal(await choice.inputValue(),level);
      assert.equal(await at('#story-action').inputValue(),'没有发送的草稿');
      const rects=await page.evaluate(()=>['#story-source-hint','#story-advance-policy','#story-thinking-effort','#player-state-line'].map(id=>{
        const el=document.querySelector(id);const {left,right,width,top,height}=el.getBoundingClientRect();return [left,right,width,top,height];
      }));
      assert.ok(rects.slice(0,3).every(([left,right,w,top,h])=>left>=0&&right<=width+1&&w>32&&h>0&&top>=0),JSON.stringify(rects));
      assert.ok(rects[1][1]<=rects[2][0]+1,JSON.stringify(rects));
      assert.equal(models.length,0);assert.equal(posts.length,1);
      assert.deepEqual(posts[0].patch,{thinking_effort:level});
      assert.deepEqual(errors,[]);
    }catch(error){await shot('failure');throw error;}finally{await browser.close();}
  });
}
});
