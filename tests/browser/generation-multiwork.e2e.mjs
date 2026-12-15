import test from 'node:test';
import {candidate} from './fixtures/coverage-runtime.mjs';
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
  const calls=[];
  {
    const conn=await runtime.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'deepseek-flash',api_key:'synthetic'});
    await runtime.connections.setActive(owner,conn.id);
  }
  runtime.provider.request=async task=>{
    calls.push(JSON.parse(task.messages.at(-1).content));
    return {attempt_id:crypto.randomUUID(),content:JSON.stringify({candidates:[candidate('沈清')]}),finish_reason:'stop',
      usage:{input_tokens:120,output_tokens:70,total_tokens:190}};
  };
  return {a,b,url,read,calls};
}

test('跨作品生成 / '+engine,async suite=>{
const {a,b,url,read,calls}=await setup(suite);
for(const [width,height] of [[1440,900],[834,1112],[390,844],[844,390]]) {
  await suite.test('本地'+' '+engine+' '+width+' 共同搜索、独立选章、切回默认、只生成一次',async t=>{
    const original=await read();
    const browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});

    const page=await browser.newPage({viewport:{width,height},isMobile:width<1200,hasTouch:width<1200,colorScheme:width<800?'dark':'light'});
    page.setDefaultTimeout(14000);
    const errors=[],models=[],posts=[],total=calls.length;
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

    const preview=async()=>{
      const response=page.waitForResponse(r=>r.url().endsWith('/source-scopes/preview'));
      await at('#preview-generation-scope').click();
      const result=await response;
      assert.equal(result.status(),200,await result.text().then(s=>s.slice(0,160)));
      await at('#generation-scope-preview').waitFor();
      return result.json();
    };
    const book=id=>at('#generation-book-checks input[value="'+id+'"]');
    const chapter=index=>at('#generation-chapters .chapter-checkbox-option input[value="'+index+'"]');
    const choose=async id=>{
      await at('#generation-chapter-book').selectOption(id);
      await chapter(0).waitFor({state:'attached'});
    };
    const fits=async ()=>{
      for(const sel of ['#character-generation-dialog','#character-generation-host','.generation-book-tools','#generation-book-checks']){
        const [w,c]=await at(sel).evaluate(n=>[n.scrollWidth,n.clientWidth]);
        assert.ok(w<=c+2,sel+' overflow '+w+'/'+c);
      }
    };
    try {
      await page.goto(url);
      await openStory();
      await at('#open-character-generation').click();
      await at('#generation-target-names').fill('沈清');
      await at('#generation-terms').fill('拾叶');
      for(const side of ['left','right'])await at('#generation-'+side).fill('18');
      const first=await preview();
      assert.deepEqual(first.ranges.map(r=>r.document_id),[a.id,a.id,a.id]);
      await at('#generation-book-scope').click();
      assert.equal(await book(a.id).isChecked(),false);
      await book(b.id).check();
      assert.equal(await at('#generation-scope-preview').isVisible(),false);
      const other=await preview();
      assert.deepEqual(other.ranges.map(r=>r.document_id),[b.id,b.id,b.id]);
      await book(a.id).check();
      await at('#generation-book-checks').scrollIntoViewIfNeeded();await fits();await shot('books');
      const both=await preview();
      assert.equal(both.unique_hit_count,6);
      assert.equal(await at('#generation-book-results > div').count(),2);
      await at('#generation-book-scope').click();
      if(!await at('#generation-chapters').isVisible())await at('#generation-range-label').click();
      await chapter(0).check();
      await choose(b.id);
      assert.equal(await chapter(0).isChecked(),false);
      await chapter(0).check();await chapter(1).check();
      await at('#generation-chapters .chapter-exclude').nth(0).click();
      await at('#generation-chapter-book').scrollIntoViewIfNeeded();await fits();await shot('chapters');
      await choose(a.id);
      assert.equal(await chapter(0).isChecked(),true);
      assert.equal(await chapter(1).isChecked(),false);
      assert.equal(await at('#generation-chapters .chapter-exclude').nth(0).getAttribute('aria-pressed'),'false');
      await at('#generation-terms').fill('');
      const manual=await preview();
      assert.deepEqual(manual.ranges.map(r=>[r.document_id,r.chapter_index]),[[a.id,0],[b.id,1]]);
      await at('#generation-terms').fill('拾叶');
      const limited=await preview();
      assert.deepEqual(limited.ranges.map(r=>[r.document_id,r.chapter_index]),[[a.id,0],[b.id,1]]);
      assert.match(await at('#generation-scope-text-content').innerText(),/南城.*\n[\s\S]*北镇/);
      await at('#generation-scope-preview').scrollIntoViewIfNeeded();await fits();await shot('preview');
      await at('#generation-book-scope').click();
      await at('#generation-default-book').click();
      const fallback=await preview();
      assert.deepEqual(fallback.ranges.map(r=>[r.document_id,r.chapter_index]),[[a.id,0]]);
      await book(a.id).check();await book(b.id).check();
      await at('#generation-terms').fill('无结果测试词');
      await at('#preview-generation-scope').click();
      await at('#generation-scope-summary-text').filter({hasText:'没有正则命中'}).waitFor();
      assert.equal(await at('#generation-scope-text-content').innerText(),'');
      await at('#generation-terms').fill('拾叶');
      assert.equal(models.length,0);
      assert.equal(calls.length,total);
      if(width===390){
        await at('#start-character-generation').click();
        await at('#generation-candidates .generation-source-coverage').first().waitFor({timeout:24000});
        assert.equal(models.length,1);
        assert.equal(calls.length,total+1);
        assert.deepEqual(calls.at(-1).source_ranges,limited.ranges.map(({text})=>({text})));
      }
      await at('[data-close-dialog=character-generation-dialog]').click();
      await page.reload();await openStory();await at('#open-character-generation').click();
      await at('#generation-terms').fill('拾叶');
      const after=await preview();
      assert.deepEqual(after.ranges.map(r=>r.document_id),[a.id,a.id,a.id]);
      const now=await read();
      assert.equal(now.document_id,a.id);
      assert.equal(now.revision,original.revision);
      assert.deepEqual(now.state.cursor,original.state.cursor);
      assert.equal(posts.length,0);assert.deepEqual(errors,[]);
    }catch(error){await shot('failure');console.error('Browser errors',errors,'Status',await at('#generation-status').innerText().catch(()=>''));throw error;}
    finally{await browser.close();}
  });
}
});
