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
  const {document:a}=await runtime.documents.importText(owner,ws.id,{title:'车站',
    text:'第1章 车站\n'+'车站的长椅上落满梧桐叶。\n'.repeat(128)+'第2章 上车\n'+'乘客在等待。\n'.repeat(64)});
  const created=await runtime.stories.create(owner,{workspace_id:ws.id,document_id:a.id,advance_mode:'codepoints',
    start_chapter_index:1,world:{character_policy:'rumu-runtime-v2',title:'两地漫游',location:{path:['车站']}},
    characters:[{id:'ch1',fixed:{name:'沈清',role:'同行者'},temporary:{behavior:'看车次',expression:'worried',expressionKey:'worried',location:{path:['车站']}},
      location:{path:['车站']},present:true,variable:{intimacy:{totalCount:5,partnerCounts:[{name:'测试甲',count:3},{name:'测试乙',count:2}]},relationship:{trust:46,affection:51}}}]});
  const read=()=>runtime.stories.get(owner,created.id);
  return {url,read};
}

test('表情与完整资料 / '+engine,async suite=>{
const {url,read}=await setup(suite);
for(const [width,height] of [[1440,900],[834,1112],[390,844],[844,390]]) {
  await suite.test('本地'+' '+engine+' '+width+' 侧栏只显示次数，完整资料包含对象和次数',async t=>{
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
    const showRoster=async()=>{
      const chip=at('#scene-cast .scene-cast-chip').filter({hasText:'沈清'});
      const details=at('#right-panel [aria-label="完整角色资料"]');
      if(await chip.isVisible()){
        assert.match(await chip.innerText(),/眉间透着担忧/u);
        await chip.click();
      }else if(!await details.count()||!await details.evaluate(n=>{
        const r=n.getBoundingClientRect();return r.left>=0&&r.left<innerWidth&&r.height&&!n.closest('[inert]');
      })){
        if(await at('#mobile-context-toggle').isVisible())await at('#mobile-context-toggle').click();
        else await at('#open-story-roster').click();
      }
      await details.waitFor();
      const fields=at('#right-panel .roster-selected-fields');
      await fields.waitFor();
      const panel=await at('#right-panel').textContent();
      assert.doesNotMatch(panel,/worried|测试甲|测试乙|对象不详/u);
      assert.match(await fields.textContent(),/眉间透着担忧/u);
      assert.match(await fields.textContent(),/亲密次数\s*5/u);
      return details;
    };
    try{
      await page.goto(url);
      await openStory();
      const details=await showRoster();
      await shot('roster');
      await details.click();
      await at('#character-card-dialog').waitFor();
      assert.equal(await at('#character-card-expression').inputValue(),'眉间透着担忧');
      const editor=at('#character-card-intimacy-editor');
      await editor.scrollIntoViewIfNeeded();
      const fields=await editor.locator('input').evaluateAll(list=>list.map(n=>n.value));
      assert.deepEqual(fields.slice(-4),['测试甲','3','测试乙','2']);
      await shot('profile');
      await at('#character-card-close').click();
      await page.reload();
      await openStory();
      await showRoster();
      const after=await read();
      assert.equal(after.revision,original.revision);
      assert.deepEqual(after.state.world.characters,original.state.world.characters);
      assert.deepEqual({errors,posts,models},{errors:[],posts:[],models:[]});
    }catch(e){
      await shot('failed').catch(()=>{});
      throw e;
    }finally{
      await browser.close();
    }
  });
}
});
