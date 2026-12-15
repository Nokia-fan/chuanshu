import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startBrowserTestRuntime} from './fixtures/browser-runtime.mjs';

const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
const output=process.env.CHUANSHU_TEST_EVIDENCE_DIR;
const place=['陈家','二楼','书房'];
for (const [width,height] of [[1366,850],[890,1136],[390,844],[844,390],[340,740]]) {
  test(width+'x'+height+' starting place, card chooser and authoring dialog',{timeout:100000},async t=>{
    const ctx=await startBrowserTestRuntime();
    const r=ctx.runtime, owner=r.ownerId;
    let browser;
    t.after(async()=>{try {await browser?.close();}finally{await ctx.cleanup();}});
    const ws=await r.library.createWorkspace(owner,{name:'画室'});
    const {document:doc}=await r.documents.importText(owner,ws.id,{title:'相逢',text:'第一章 拜访\n陈岚在客厅翻书，她还在等快递。门外刚下过雨。\n第二章 天晴\n日落西山。'});
    const common={workspace_id:ws.id,document_id:doc.id,player:{name:'张明'}};
    await r.stories.create(owner,{...common,world:{title:'原来存档'}});
    const count=width===1366?32:7;
    for(let i=0;i<count;i++) {
      const id='role'+i,name=i===0?'陈岚':i===1?'林松':'画师'+i;
      await r.cards.saveArtifact(owner,doc.id,{logical_key:'character:'+id,base_revision:0,
        data:{id,fixed:{name,role:i===1?'邮递员':'美术老师'},variable:{},temporary:{},location:{path:['陈家','客厅']},extra:{}}});
    }
    const connection=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'local-fixture'});
    await r.connections.setActive(owner,connection.id);
    const calls=[];
    r.provider.request=async req=>{
      calls.push(req);
      return {content:JSON.stringify({narrative:'你在书房听见钟响。',elapsedMinutes:1,sourceAdvanceCodepoints:0}),finish_reason:'stop',model:'synthetic',usage:{input_tokens:1,output_tokens:1}};
    };
    const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
    browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});
    const page=await browser.newPage({viewport:{width,height},colorScheme:width===890?'dark':'light',isMobile:width<1000,hasTouch:width<1000});
    page.setDefaultTimeout(22000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const at=s=>page.locator(s),click=s=>at(s).click();
    const shot=async suffix=>{if(output)await page.screenshot({path:join(output,'start-'+engine+'-'+width+'-'+suffix+'.png')});};
    const cards=at('#story-card-picker-dialog'),editor=at('#character-card-editor');
    const row=name=>at('#story-card-library .card-choice').filter({hasText:name});
    const input=at('#story-initial-location');
    const compact=async dialog=>{
      const sizes=await dialog.evaluate(d=>{
        const rect=d.getBoundingClientRect(),foot=d.querySelector('.seed-card-footer').getBoundingClientRect();
        return {wide:d.scrollWidth-d.clientWidth,out:Math.max(rect.bottom-innerHeight,foot.bottom-innerHeight,-rect.top,rect.right-innerWidth),body:d.querySelector('.seed-card-scroll').clientHeight};
      });
      assert.ok(sizes.wide<2&&sizes.out<2&&sizes.body>65,JSON.stringify(sizes));
    };
    const openNew=async()=>{
      if(await at('#toggle-sidebar').isVisible())await click('#toggle-sidebar');
      await click('#sidebar-new-story');
      await at('#story-create-card').waitFor({state:'visible'});
      await page.waitForFunction(()=>document.querySelector('#story-start-chapter').options.length>0);
      assert.equal(await input.inputValue(),'');
    };
    const submit=async()=>{
      const response=page.waitForResponse(res=>res.url().endsWith('/api/v1/stories')&&res.request().method()==='POST');
      await click('#create-story-button');
      const res=await response;
      const body=await res.json();
      assert.equal(res.status(),201,JSON.stringify(body.error));
      await at('#story-create-card').waitFor({state:'hidden'});
      return {created:body,request:res.request().postDataJSON()};
    };
    const checkPlace=async()=> {
      await page.waitForFunction(()=>document.querySelector('#story-location-bar .story-location-current')?.textContent.includes('书房'));
      assert.deepEqual(await at('#story-location-bar .story-location-crumb').allTextContents(),place);
    };
    try {
      await page.goto(ctx.baseUrl);
      await page.waitForFunction(()=>document.querySelector('#story-title')?.textContent==='原来存档');
      await openNew();
      const raw=' 陈家 ／ 二楼 / 书房 ';
      await input.fill(raw);
      await at('#story-initial-time').fill('2026-12-14T10:30');
      await at('#story-step-mode').selectOption('codepoints');
      await at('#player-name').fill('张明');
      await at('#player-situation-seed').fill('张明独自拜访陈家。');
      await input.scrollIntoViewIfNeeded();
      await shot('place');
      assert.equal(await at('#story-create-card .story-card-check').count(),0);
      assert.equal(await at('#story-create-card #card-name').count(),0);
      await click('#open-story-card-picker');
      await page.waitForFunction(n=>document.querySelectorAll('.story-card-check').length===n,count);
      await compact(cards);
      await at('#story-card-search').fill('邮递员');
      assert.equal(await at('.story-card-check:visible').count(),1);
      await row('林松').locator('input').check();
      await at('#story-card-search').fill('陈岚');
      await row('陈岚').locator('input').check();
      await at('#story-card-search').fill('');
      await shot('picker');
      await click('#refresh-cards');
      await page.waitForFunction(()=>!document.getElementById('refresh-cards').disabled);
      assert.equal(await at('.story-card-check:checked').count(),2);
      await row('林松').getByRole('button',{name:'编辑',exact:true}).click();
      await editor.waitFor({state:'visible'});
      await at('#card-role').fill('报社投递员');
      await click('#save-character-card');
      await editor.waitFor({state:'hidden'});
      await row('报社投递员').waitFor();
      assert.equal(await at('.story-card-check:checked').count(),2);
      await click('#story-card-done');
      await click('#new-character-card');
      await compact(editor);
      if(width===1366 ||width===340) {
        await at('#card-extra-json').fill('{');
        await click('#save-character-card');
        await page.waitForFunction(()=>document.getElementById('card-editor-notice').textContent.trim().length);
        assert.ok(await editor.isVisible());
        await at('#card-extra-json').fill('');
      }
      await at('#card-name').fill('许晴');
      await at('#card-role').fill('画商');
      await shot('edit');
      await click('#save-character-card');
      await editor.waitFor({state:'hidden'});
      assert.equal(await input.inputValue(),raw);
      assert.equal(await at('#chosen-workspace-roles button').count(),3);
      await click('#open-story-card-picker');
      assert.equal(await at('.story-card-check:checked').count(),3);
      await page.keyboard.press('Escape');
      await cards.waitFor({state:'hidden'});
      await at('#chosen-workspace-roles button').filter({hasText:'林松'}).click();
      assert.equal(await at('.story-card-check:checked').count(),2);
      await at('#create-story-button').scrollIntoViewIfNeeded();
      assert.ok(await at('body').evaluate(d=>d.scrollWidth<=innerWidth+1));
      await shot('seed');
      assert.equal(calls.length,0);
      const {created,request}=await submit();
      assert.deepEqual(request.world.location,{path:place});
      assert.equal(request.world.time,'2026-12-14T10:30');
      assert.equal(request.advance_mode,'codepoints');
      assert.equal(request.artifact_ids.length,2);
      const w=created.state.world;
      assert.deepEqual(w.player.location.path,place);
      assert.deepEqual(w.location.path,place);
      assert.deepEqual(w.characters.map(c=>c.fixed.name).sort(),['许晴','陈岚'].sort());
      assert.deepEqual(w.characters.find(c=>c.fixed.name==='陈岚').location.path,['陈家','客厅']);
      await checkPlace();
      await page.reload();
      await checkPlace();
      await at('#story-action').fill('我留在书房。');
      await click('#send-story-action');
      await page.waitForFunction(()=>document.querySelector('#story-message-list')?.textContent.includes('听见钟响'));
      assert.equal(calls.length,1);
      await checkPlace();
      await openNew();
      assert.equal(await at('#chosen-workspace-roles button').count(),0);
      if (width===1366 || width===390) {
        await input.fill('  /  ');
        await click('#create-story-button');
        await page.waitForFunction(()=>document.getElementById('toast').textContent.includes('请填写地点'));
        await input.fill('   ');
        await at('.world-seed-editor summary').click();
        await at('#world-seed-json').fill('{"location":{"path":["旧巷"]},"background":"下雨"}');
        const second=await submit();
        assert.deepEqual(second.request.world.location.path,['旧巷']);
        assert.equal(second.request.world.background,'下雨');
        assert.equal(second.created.state.world.characters.length,0);
      }
      assert.equal(calls.length,1);
      assert.deepEqual(errors,[]);
    } catch (error) {
      console.log('BROWSER_ERROR',width,error.message.slice(0,160),JSON.stringify(errors.slice(0,2)),(await at('#card-editor-notice').textContent().catch(()=>'')).slice(0,70));
      await shot('error').catch(()=>{});
      throw error;
    }
  });
}
