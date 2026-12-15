import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {canonicalJson} from '../../shared/schema/canonical.mjs';
import {startBrowserTestRuntime} from './fixtures/browser-runtime.mjs';

const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
const output=process.env.CHUANSHU_TEST_EVIDENCE_DIR;
const memo='陈岚悄悄把最后一张车票留给了陆闻。';
const fact='全组约好明早八点在北门集合。';
const title='雨夜的末班车';
for(const [width,height] of [[390,844],[1366,850],[320,568],[844,390],[890,1136]]) {
  test(width+'x'+height+' memory panel and save point roundtrip '+engine,{timeout:100000},async t=>{
    const ctx=await startBrowserTestRuntime();
    const r=ctx.runtime,owner=r.ownerId;
    let browser;
    t.after(async()=>{try{await browser?.close();}finally{await ctx.cleanup();}});
    const ws=await r.library.createWorkspace(owner,{name:'演出'});
    const {document:doc}=await r.documents.importText(owner,ws.id,{title,text:'第一章 候车\n'+Array.from({length:320},(_,i)=>'候车的旅客翻开手中的第'+i+'页书。').join('\n')});
    const conn=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
    await r.connections.setActive(owner,conn.id);
    const location={path:['临川','车站','候车厅']};
    const first=await r.stories.create(owner,{workspace_id:ws.id,document_id:doc.id,advance_mode:'codepoints',
      world:{title,location,time:'2026-12-14T18:35'},player:{name:'陆闻'},characters:[
        {id:'chen',fixed:{name:'陈岚',role:'同事'},location,present:true,temporary:{},variable:{},extra:{chuanshu:{instance_active:true}}}
      ]});
    let calls=0;
    r.provider.request=async()=>{
      calls++;
      return {content:JSON.stringify({elapsedMinutes:1,narrative:'大家收拾好行李，只等广播通知。',sourceAdvanceCodepoints:0,
        worldMemoryAdditions:[fact],characterChanges:[{id:'chen',memoryAdditions:[memo]}]}),
        model:'synthetic',finish_reason:'stop',usage:{input_tokens:1,output_tokens:1}};
    };
    const q=await r.stories.queueTurn(owner,first.id,{base_revision:first.revision,branch_id:first.current_branch_id,
      turn_id:'station',advance_policy:'codepoints',action:'和陈岚商量集合时间。'});
    r.queue.wake();
    for(let i=0;i<180;i++){
      const job=await r.jobs.get(owner,q.job_id);
      if(job.status==='ready')break;
      assert.ok(['queued','running','validating'].includes(job.status),JSON.stringify(job.error));
      await delay(20);
    }
    const read=()=>r.stories.get(owner,first.id);
    const before=await read();
    const row=await r.db.get('SELECT state_json FROM session_revisions WHERE id=?',[before.current_revision_id]);
    const raw=JSON.parse(row.state_json);
    const c=raw.world.characters[0],m=c.variable.memories[0];
    delete m.known_from.basis;
    m.known_from.offset=2000;
    const entry=c.extra.chuanshu.character_state.observations.find(a=>a.item_id===m.id);
    entry.known_from=m.known_from;entry.effective_at=m.known_from;entry.value=structuredClone(m);
    raw.world.memories[0].known_from={offset:2000,chapter_index:0,document_revision:m.known_from.document_revision};
    const stateJson=canonicalJson(raw);
    await r.db.run('UPDATE session_revisions SET state_json=?,canonical_hash=? WHERE id=?',[stateJson,createHash('sha256').update(stateJson).digest('hex'),before.current_revision_id]);

    const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
    browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});
    const page=await browser.newPage({viewport:{width,height},isMobile:width<1000,hasTouch:width<1000,colorScheme:width===890?'dark':'light'});
    page.setDefaultTimeout(14000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const at=s=>page.locator(s),click=s=>at(s).click();
    const shot=async suffix=>{if(output)await page.screenshot({path:join(output,'points-'+engine+'-'+width+'-'+suffix+'.png')});};
    const modal=at('#story-checkpoints-dialog'),close=()=>click('[data-close-dialog=story-checkpoints-dialog]');
    const opened=()=>page.waitForFunction(t=>document.getElementById('story-title')?.textContent===t,title);
    const count=n=>page.waitForFunction(n=>document.getElementById('checkpoint-count').textContent===String(n)&&!document.getElementById('checkpoint-create').disabled,n);
    const action=a=>'[data-checkpoint-action='+a+']';
    const inspect=async()=>{
      const box=await modal.evaluate(d=>{
        const b=d.getBoundingClientRect(),t=d.querySelector('.checkpoints-body');
        return {outside:Math.max(-b.left,b.right-innerWidth,-b.top,b.bottom-innerHeight),wide:t.scrollWidth-t.clientWidth,read:t.clientHeight};
      });
      assert.ok(box.outside<2&&box.wide<2&&box.read>120,JSON.stringify(box));
    };
    try {
      await page.goto(ctx.baseUrl);await opened();
      const layout=await page.evaluate(()=>{
        const buttons=['#open-active-source','#story-checkpoints-open','#story-record-open'].map(s=>document.querySelector(s));
        return {wide:document.documentElement.scrollWidth-innerWidth,
          buttons:buttons.map(btn=>{const b=btn.getBoundingClientRect();return [b.left,b.top,b.right,b.height,btn.scrollWidth-btn.clientWidth];})};
      });
      await shot('story');
      const clock = at('#story-location-bar .story-location-time-block');
      assert.match(await clock.getAttribute('aria-label'),/18:36/);
      if (width <= 390) {
        const clipped=await clock.locator('.story-location-time-compact').evaluate(el=>el.scrollWidth-el.clientWidth>1||el.scrollHeight-el.clientHeight>1);
        assert.equal(clipped,false,'the date or time is clipped');
      }
      assert.ok(layout.wide<2&&layout.buttons.every(([l,y,r,h,extra])=>l>=0&&y>=0&&r<=width+1&&h>=25&&extra<2),JSON.stringify(layout));
      assert.ok(Math.abs(layout.buttons[0][1]-layout.buttons[2][1])<5,JSON.stringify(layout));
      if(width===390) {
        await page.route('**/checkpoints',route=>route.fulfill({status:503,json:{error:{code:'fixture',message:'隔离测试暂不可用'}}}),{times:1});
        await click('#story-checkpoints-open');
        await at('#checkpoint-feedback.danger-text').waitFor();
        await shot('error');
        await click('#checkpoint-refresh');
      } else await click('#story-checkpoints-open');
      await count(0);
      await inspect();await shot('empty');
      await click('#checkpoint-create');
      await count(1);
      assert.match(await at('.checkpoint-info strong').textContent(),/第 1 轮.*候车厅/);
      await click(action('rename'));
      const newName='候车厅 · 出发前';
      await at('#app-dialog-input').fill(newName);await click('#app-dialog-confirm');
      await at('.checkpoint-info strong').filter({hasText:newName}).waitFor();
      await at('#checkpoint-name').fill('雨停之前 · 换票窗口');
      await click('#checkpoint-create');await count(2);await inspect();await shot('saved');
      await click(action('rename')+':visible >> nth=1');
      assert.equal(await at('#app-dialog-input').inputValue(),newName);
      await click('#app-dialog-cancel');
      await at(action('delete')).first().click();
      await click('#app-dialog-confirm');await count(1);
      await close();
      await click('#player-state-line button');
      const editor=at('#player-state-editor-dialog');
      await editor.locator('[name=situation]').fill('已在南站会合。');
      await editor.getByRole('button',{name:'保存玩家状态'}).click();
      await editor.waitFor({state:'hidden'});
      await page.waitForFunction(()=>document.getElementById('player-state-line').textContent.includes('南站'));
      await page.reload();await opened();
      await click('#story-checkpoints-open');await count(1);
      assert.equal(await at('.checkpoint-info strong').textContent(),newName);
      await click(action('restore'));
      await modal.waitFor({state:'hidden'});
      const restored=await read();
      assert.notEqual(restored.current_branch_id,before.current_branch_id);
      assert.ok(!restored.state.world.player.situation);
      assert.equal(restored.state.world.turn,1);
      assert.equal(restored.state.world.time,'2026-12-14T18:36:00.000Z');
      await page.reload();await opened();
      const undo=at('#story-turn-undo');
      assert.equal(await undo.textContent(),'撤回修改');
      await undo.click();
      await page.waitForFunction(()=>document.getElementById('player-state-line').textContent.includes('南站'));
      await click('#story-turn-redo');
      await page.waitForFunction(()=>!document.getElementById('player-state-line').textContent.includes('南站'));
      const tab=at('#right-panel-tabs [data-right-tab="memories"]');
      const hidden=await tab.evaluate(el=>{const r=el.getBoundingClientRect();return r.width===0||r.left>=innerWidth||r.right<=0||r.top<0;});
      if(hidden)for(const sel of ['#mobile-context-toggle','#portrait-right-pin','#open-story-roster'])if(await at(sel).isVisible()){await click(sel);break;}
      if(!await tab.isVisible() && await at('#mobile-context-menu-button').isVisible())await click('#mobile-context-menu-button');
      await tab.click();
      const counts=at('.memory-source-counts');
      await counts.waitFor();
      assert.match(await counts.textContent(),/世界记忆 1 条.*角色记忆 1 条/);
      const rows=at('.memory-usage-row');
      assert.equal(await rows.count(),2);
      await rows.nth(1).locator('summary').click();
      assert.equal(await rows.nth(1).locator('p').innerText(),memo);
      await shot('memory');
      if(width===390||width===1366){
        await click('.memory-history > summary');
        const field=page.getByLabel('世界长期记忆（每行一条）');
        assert.equal(await field.inputValue(),fact);
        await field.fill(fact+'\n大巴准时抵达。');
        const response=page.waitForResponse(res=>res.url().endsWith('/edits')&&res.request().method()==='POST');
        await page.getByRole('button',{name:'保存长期记忆',exact:true}).click();
        assert.equal((await response).ok(),true);
        const updated=await read();
        assert.equal(updated.state.world.memories.length,2);
        assert.equal(updated.state.world.memories[0].known_from.offset,2000);
        assert.equal(updated.state.world.memories[1].known_from.offset,updated.state.cursor.next_offset);
        await page.waitForFunction(()=>document.querySelector('.memory-source-counts')?.textContent.includes('世界记忆 2 条'));
      }
      assert.equal(calls,1);
      assert.deepEqual(errors,[]);
    } catch(error) {
      await shot('failure').catch(()=>{});
      console.error('page errors',errors,'feedback',await at('#checkpoint-feedback').textContent().catch(()=>''));
      throw error;
    }
  });
}
