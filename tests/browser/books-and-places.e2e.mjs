import assert from 'node:assert/strict';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {startBrowserTestRuntime,completeSyntheticCharacterCandidate} from './fixtures/browser-runtime.mjs';

test('multi-book switching, places and active memory survive reload across viewports', {timeout:120000}, async t=>{
  const ctx=await startBrowserTestRuntime();
  t.after(()=>ctx.cleanup());
  const r=ctx.runtime, owner=r.ownerId;
  const ws=await r.library.createWorkspace(owner,{name:'两本书'});
  const a=(await r.documents.importText(owner,ws.id,{title:'南渡',text:'第一章 到岸\n信使提着灯。\n\n第二章 回家\n渡船靠岸。'})).document;
  const b=(await r.documents.importText(owner,ws.id,{title:'北行',text:'第一章 雪夜\n火车缓缓驶过。'})).document;
  const candidate=completeSyntheticCharacterCandidate().candidates[0];
  candidate.workspace_id=ws.id;
  await r.db.run('INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',['candidate-b',owner,b.id,b.source_revision,'synthetic','ready',JSON.stringify(candidate),new Date().toISOString()]);
  await r.cards.saveTemplate(owner,{name:'旅人模板',workspace_id:ws.id,data:candidate.character});
  const conn=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
  await r.connections.setActive(owner,conn.id);
  let calls=0;
  r.provider.request=async()=>{calls++;return {content:JSON.stringify({scopes:[{key:'world',summary:['信使曾在渡口留下信件。']}]}),finish_reason:'stop',usage:{input_tokens:1,output_tokens:1}};};
  const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:a.id,start_chapter_index:0,characters:[],world:{title:'渡口夜话',location:{path:['渡口']},memories:['灯'.repeat(600)]}});
  const {chromium}=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  try{
    for(const [width,height] of [[1366,900],[820,1180],[390,844]]){
      const page=await browser.newPage({viewport:{width,height}});
      page.setDefaultTimeout(8000);
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto(ctx.baseUrl);
      await page.locator('#manage-places').waitFor({state:'attached'});
      await page.waitForFunction(()=>document.querySelector('#story-title').textContent==='渡口夜话');
      await page.waitForFunction(()=>document.querySelector('#story-memory-compression-eligibility').textContent.includes('信使曾在渡口'));
      if(width===1366){
        await page.locator('#open-story-candidate-depot').click();
        const depot=page.locator('#candidate-depot-dialog');
        await depot.getByText('北行',{exact:true}).waitFor();
        await depot.locator('#depot-collection').selectOption('template');
        await depot.getByText(/工作区模板 · 旅人模板/).waitFor();
        await depot.locator('#depot-collection').selectOption('candidate');
        await depot.getByText('加入当前故事',{exact:true}).click();
        await depot.getByText('✓ 已在名册中',{exact:true}).waitFor();
        await page.keyboard.press('Escape');
        await page.reload();
        const stored=await r.stories.get(owner,story.id);
        assert.equal(stored.state.world.characters[0].fixed.name,'阿青');
        assert.equal(stored.state.world.characters[0].variable.hairStyle,'齐肩直发');
      }
      await page.locator('#manage-places').click();
      await page.locator('#place-create').click();
      await page.fill('#place-name','票房');
      await page.fill('#place-description','木窗。');
      await page.locator('#place-save').click();
      const row=page.locator('#places-list article').filter({hasText:'票房'});
      await row.getByText('编辑',{exact:true}).click();
      await page.fill('#place-name','售票处');
      await page.fill('#place-description','蓝色木窗。');
      await page.locator('#place-save').click();
      await page.locator('#places-list').getByText('蓝色木窗。').waitFor();
      assert.ok(await page.locator('#place-memory-dialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await page.reload();
      await page.locator('#manage-places').click();
      const saved=page.locator('#places-list article').filter({hasText:'蓝色木窗。'});
      await saved.getByText('删除',{exact:true}).click();
      await saved.getByText('确认删除',{exact:true}).click();
      await saved.waitFor({state:'detached'});
      await page.click('#places-close');
      await page.locator('#open-story-chapters').click();
      assert.doesNotMatch(await page.locator('#story-chapter-dialog').innerText(),/摘要|梗概/);
      await page.keyboard.press('Escape');
      await page.locator('button[data-view="reader"]').first().evaluate(el=>el.click());
      await page.locator('[data-book-switch="reader"]').selectOption(b.id);
      await page.waitForFunction(()=>document.querySelector('#reader-content').textContent.includes('火车'));
      await page.reload();
      await page.waitForFunction(()=>document.querySelector('#reader-content').textContent.includes('火车'));
      assert.equal(await page.locator('[data-book-switch="reader"]').inputValue(),b.id);
      await page.locator('#sidebar-new-story').evaluate(el=>el.click());
      await page.locator('[data-book-switch="create"]').selectOption(a.id);
      await page.waitForFunction(()=>document.querySelector('#story-start-chapter').options.length===2);
      assert.equal(await page.locator('#story-create-card').isVisible(),true);
      assert.equal(await page.locator('#story-action').inputValue(),'');
      assert.deepEqual(errors,[]);
      await page.close();
    }
    assert.equal(calls,1);
    assert.equal((await r.stories.get(owner,story.id)).state.world.placeMemory.entries.length,1);
  }finally{await browser.close();}
});
