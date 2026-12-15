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

test('工作区换书与阅读 / '+engine,async suite=>{
const {a,b,url,read}=await setup(suite);
for(const [width,height] of [[1440,900],[834,1112],[390,844],[844,390]]) {
  await suite.test('本地'+' '+engine+' '+width+' 阅读切章、原文排除及同档换书',async t=>{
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
    const side=async()=>{
      if(!await at('#left-panel').evaluate(el=>el.getBoundingClientRect().left>=-1 && !el.inert))await at('#toggle-sidebar').click();
    };
    const source=async()=>{
      const tab=at('#right-panel-tabs [data-right-tab=source]');
      if(!await tab.count() || !await tab.evaluate(n=>{
        const r=n.getBoundingClientRect();return r.left>=0 && r.left<innerWidth && r.height && r.top>=0 && !n.closest('[inert]');
      })){
        if(await at('#mobile-context-toggle').isVisible())await at('#mobile-context-toggle').click();
        else await at('#open-story-roster').click();
      }
      await tab.click();
      await at('#right-panel [data-story-book-switch]').waitFor();
    };
    const sourceBody=at('#right-panel .side-source-text');
    const select=at('#right-panel [data-story-book-switch]');
    const waitSource=title=>sourceBody.filter({hasText:title}).waitFor();
    const closeRight=async()=>{
      if(!await at('#right-panel.is-open').count())return;
      if(await at('#close-mobile-character').isVisible())await at('#close-mobile-character').click();
      else if(await at('#close-right-panel').isVisible())await at('#close-right-panel').click();
      await at('#right-panel.is-open').waitFor({state:'detached'});
    };
    const chapterTop=async(title)=>{
      await at('#reader-content').filter({hasText:title}).waitFor();
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
      const metrics=await page.evaluate(()=>{
        const scroll=document.querySelector('#main-panel'),article=document.querySelector('#reader-content');
        return {top:scroll.scrollTop,first:article.firstElementChild.getBoundingClientRect().top,left:scroll.scrollWidth-scroll.clientWidth};
      });
      assert.ok(metrics.top<=1,JSON.stringify(metrics));
      assert.ok(metrics.left<=2,JSON.stringify(metrics));
    };
    const readBook=async title=>{
      await side();
      await at('#open-library-picker').click();
      await at('#library-unified-documents button.story-card-main').filter({hasText:title}).first().click();
      await at('#reader-view').waitFor();
    };
    try{
      await page.goto(url);
      await openStory();
      assert.equal(await at('#open-story-reader').count(),0);
      await at('#story-action').click();
      await at('#story-action').fill('留在输入框里的草稿');
      await at('#story-action').blur();
      assert.equal(await at('#story-action').inputValue(),'留在输入框里的草稿','draft before switch');
      await source();await waitSource('南城');
      assert.equal(await select.inputValue(),a.id);
      await select.selectOption(b.id);
      await waitSource('北镇');
      await shot('source');
      assert.equal(await select.inputValue(),b.id);
      assert.equal(await at('#story-action').inputValue(),'留在输入框里的草稿');
      assert.ok(await at('#right-panel .side-source-text').evaluate(e=>e.clientHeight>24 && e.scrollWidth<=e.clientWidth+2));
      const next=await read();
      assert.equal(next.id,original.id);
      assert.equal(next.document_id,b.id);
      assert.equal(next.state.cursor.next_offset,0);
      assert.deepEqual(next.state.world.characters,original.state.world.characters);
      await page.reload();await openStory();await source();await waitSource('北镇');
      await select.selectOption(a.id);
      await waitSource('南城');
      assert.equal((await read()).state.cursor.next_offset,112);
      assert.equal(posts.filter(p=>p.target==='source_book').length,2);
      await at('#right-panel .source-reading-actions').getByText('原文整合',{exact:true}).click();
      const integration=at('dialog.integration-dialog');
      await integration.locator('summary').first().click();
      await integration.locator('.chapter-exclude').nth(1).click();
      await integration.locator('input[placeholder*="图书馆"]').fill('拾叶');
      await shot('exclude');
      const resultPromise=page.waitForResponse(r=>r.url().endsWith('/source-integrations/preview'));
      await integration.locator('button[type=submit]').click();
      const result=await resultPromise;
      assert.deepEqual(result.request().postDataJSON().chapter_indices,[0,2]);
      const preview=await result.json();
      assert.equal(result.status(),200);
      assert.equal(preview.hit_count,2);
      await integration.locator('mark').first().waitFor();
      assert.equal(await integration.locator('mark').count(),2);
      await page.keyboard.press('Escape');
      await closeRight();
      await at('#open-character-generation').click();
      if(!await at('#generation-chapters').isVisible())await at('#generation-range-label').click();
      const chapters=at('#generation-chapters');
      await chapters.locator('.chapter-picker-range-input').fill('2-3');
      await chapters.locator('.chapter-exclude-range').click();
      await at('#generation-terms').fill('拾叶');
      const generate=page.waitForResponse(r=>r.url().endsWith('/source-scopes/preview'));
      await at('#preview-generation-scope').click();
      const scope=await generate;
      assert.deepEqual(scope.request().postDataJSON().selected_chapter_indices,[0]);
      assert.equal(scope.status(),200);
      assert.equal((await scope.json()).unique_hit_count,1);
      await chapters.locator('.chapter-exclude').nth(0).click();
      await at('#preview-generation-scope').click();
      await at('#generation-scope-summary-text').filter({hasText:'排除后没有可用章节'}).waitFor();
      await chapters.locator('.chapter-exclude').nth(0).click();
      await chapters.locator('.chapter-checkbox-option input').nth(1).check();
      const selected=page.waitForResponse(r=>r.url().endsWith('/source-scopes/preview'));
      await at('#preview-generation-scope').click();
      assert.deepEqual((await selected).request().postDataJSON().selected_chapter_indices,[1]);
      await at('[data-close-dialog=character-generation-dialog]').click();
      await readBook('南城');
      await chapterTop('南城开头初见');
      const main=at('#main-panel');
      await main.evaluate(el=>{el.scrollTop=el.scrollHeight;});
      assert.ok(await main.evaluate(el=>el.scrollTop>500));
      await at('#next-chapter-from-reader').click();
      await chapterTop('南城开头相约');
      await shot('chapter');
      await main.evaluate(el=>{el.scrollTop=1800;});
      await at('#chapter-select').selectOption('2');
      await chapterTop('南城开头重逢');
      await at('#chapter-prev').click();
      await chapterTop('南城开头相约');
      await at('#chapter-next').click();
      await chapterTop('南城开头重逢');
      const resume=page.waitForRequest(req=>req.url().endsWith('/reader-progress')&&req.method()==='PUT'&&req.postDataJSON().chapter_index===2&&req.postDataJSON().offset>0);
      const initialTop=await main.evaluate(el=>{el.scrollTop=1240;return el.scrollTop;});
      assert.ok(initialTop>450);
      await resume;
      const switcher=at('[data-book-switch=reader]');
      await switcher.selectOption(b.id);
      await chapterTop('北镇开头初见');
      await switcher.selectOption(a.id);
      await at('#reader-content').filter({hasText:'南城开头重逢'}).waitFor();
      const resumedTop=await main.evaluate(el=>el.scrollTop);
      assert.ok(Math.abs(resumedTop-initialTop)<76,JSON.stringify({initialTop,resumedTop}));
      await at('#reader-search-toggle').click();
      await at('#reader-search-input').fill('唯一信物');
      await at('#reader-search-button').click();
      await at('#search-results .search-hit').first().click();
      const target=at('#reader-content p').filter({hasText:'唯一信物'});
      await target.waitFor();
      assert.ok(await target.evaluate(n=>{const r=n.getBoundingClientRect();return r.top<innerHeight && r.bottom>0;}));
      await at('#chapter-select').selectOption('0');
      await chapterTop('南城开头初见');
      assert.equal((await read()).state.cursor.next_offset,112);
      assert.deepEqual(models,[]);
      assert.deepEqual(errors,[]);
    }catch(error){
      await shot('error').catch(()=>{});
      console.log(width,errors,await page.locator('dialog[open]').evaluateAll(ds=>ds.map(d=>d.className+' '+d.id)),await at('#right-panel').getAttribute('class'));
      console.log('Failure',String(error.stack).slice(0,410));
      throw error;
    } finally {await browser.close();}
  });
}
});
