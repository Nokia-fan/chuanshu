import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { legacyCompilation } from './fixtures/legacy-compilation.mjs';
import { startBrowserTestRuntime } from './fixtures/browser-runtime.mjs';
const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
const out=process.env.CHUANSHU_TEST_EVIDENCE_DIR;
const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
test('作品库重新分章 / '+engine,async suite=>{
  let r,owner,ws,url;
  {
    const ctx=await startBrowserTestRuntime();
    suite.after(()=>ctx.cleanup());
    r=ctx.runtime;owner=r.ownerId;url=ctx.baseUrl;
    ws=await r.library.createWorkspace(owner,{name:'测试书库'});
  }
  const browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});
  try{
    for(const [width,height] of [[1440,900],[390,844],[834,1112],[844,390]])await suite.test('本地'+' '+width+' 取消、确认、书签、刷新及切章',async()=>{
      const {book}=await legacyCompilation(r,owner,ws,'潮汐合订本'+width);
      const page=await browser.newPage({viewport:{width,height},isMobile:width<1200,hasTouch:width<1200,colorScheme:width===390?'dark':'light'});
      page.setDefaultTimeout(6500);
      const errors=[],calls=[],models=[];
      page.on('pageerror',e=>errors.push(e.stack||e.message));
      page.on('request',req=>{
        if(req.url().endsWith('/reslice'))calls.push(req.postDataJSON().mode);
        if(req.method()==='POST'&&/\/(turns|generation-jobs)$/.test(req.url()))models.push(req.url());
      });
      const at=s=>page.locator(s);
      const shot=async key=>{if(out)await page.screenshot({path:join(out,'reslice-'+width+'-'+key+'.png')});};
      const library=async()=>{
        if(!await at('#left-panel').evaluate(el=>el.getBoundingClientRect().left>=-1&&!el.inert))await at('#toggle-sidebar').click();
        await at('#open-library-picker').click();
        await at('#library-unified-documents button.story-card-main').filter({hasText:book.title}).waitFor();
      };
      const preview=async()=>{
        await page.getByRole('button',{name:book.title+' 更多操作',exact:true}).click();
        await at('#app-dialog-select').selectOption('reslice');
        await at('#app-dialog-confirm').click();
        await at('#app-dialog-confirm').filter({hasText:'应用新目录'}).waitFor();
        assert.match(await at('#app-dialog-message').textContent(),/从 3 项变为 8 项/);
        assert.match(await at('#app-dialog-message').textContent(),/前传：桥边/);
        assert.ok(await at('#app-dialog').evaluate(n=>n.scrollWidth<=n.clientWidth+2));
      };
      const read=async()=>{
        await at('#reader-view').waitFor();
      };
      try{
        await page.goto(url);await read();
        await library();
        await at('#library-unified-documents button.story-card-main').filter({hasText:book.title}).click();
        await at('#reader-title').filter({hasText:book.title}).waitFor();
        await at('#chapter-select').selectOption('1');
        await at('#reader-content').filter({hasText:'海面清亮'}).waitFor();
        await at('#bookmark-button').click();
        await at('#bookmark-button').filter({hasText:'已书签'}).waitFor();
        await library();await preview();await shot('preview');
        await at('#app-dialog-cancel').click();
        await at('#app-dialog').waitFor({state:'hidden'});
        assert.deepEqual(calls,['preview']);
        assert.equal((await r.library.getDocument(owner,book.id)).source_revision,book.source_revision);
        await preview();
        const commit=page.waitForResponse(res=>res.url().endsWith('/reslice')&&res.request().postDataJSON().mode==='apply');
        await at('#app-dialog-confirm').click();
        assert.equal((await commit).status(),200);
        await at('#library-picker-dialog').waitFor({state:'hidden'});
        await page.waitForFunction(()=>document.querySelector('#chapter-select').value==='6');
        await at('#bookmark-button').filter({hasText:'已书签'}).waitFor();
        await page.reload();await read();
        await at('#reader-content').filter({hasText:'海面清亮'}).waitFor();
        assert.equal(await at('#chapter-select').inputValue(),'6');
        assert.equal(await at('#chapter-select option').count(),8);
        assert.equal(await at('#chapter-select option').nth(2).textContent(),'前传：桥边 第一章 清早 【第一卷 雨天】');
        await at('#chapter-select').selectOption('2');
        await at('#reader-content').filter({hasText:'题记留在这里'}).waitFor();
        await at('#reader-content').filter({hasText:'渡口有船'}).waitFor();
        const bounds=await at('.reader-controls').evaluate(n=>{
          const boxes=[...n.querySelectorAll('button, select')].map(k=>k.getBoundingClientRect());
          return [Math.max(...boxes.map(b=>b.top))-Math.min(...boxes.map(b=>b.top)),n.scrollWidth-n.clientWidth];
        });
        assert.ok(bounds.every(n=>n<=2),JSON.stringify(bounds));
        await shot('after');
        assert.deepEqual(calls,['preview','preview','apply']);
        assert.deepEqual(models,[]);
        assert.deepEqual(errors,[]);
      }catch(e){await shot('error');throw e;}
      finally{await page.close();}
    });
  }finally{await browser.close();}
});
