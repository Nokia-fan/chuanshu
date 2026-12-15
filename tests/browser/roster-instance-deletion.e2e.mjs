import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startBrowserTestRuntime, completeSyntheticCharacterCandidate } from './fixtures/browser-runtime.mjs';

const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
const output=process.env.CHUANSHU_TEST_EVIDENCE_DIR;
const title='终点站的约定';
const text='我把车票留给你了。';
const here={path:['站台']};
const role=(id,name,place=here)=>({id,fixed:{name,role:'旅人',age:'32岁',mbti:'ISTP'},location:place,present:place===here,
  temporary:{location:place,expression:'微笑',behavior:'看向时刻表'},variable:{},extra:{chuanshu:{instance_active:true}}});

for(const [width,height] of [[1366,850],[390,844],[844,390],[320,568]]) {
  test(width+'x'+height+' removing a joined character, retaining dialogue and undoing just that change '+engine,{timeout:75000},async t=>{
    const ctx=await startBrowserTestRuntime();
    let browser;
    t.after(async()=>{try{await browser?.close();}finally{await ctx.cleanup();}});
    const r=ctx.runtime,owner=r.ownerId;
    const ws=await r.library.createWorkspace(owner,{name:'候车站'});
    const {document:doc}=await r.documents.importText(owner,ws.id,{title,text:'第一章 车票\n外面的雨已经停了。'});
    const conn=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
    await r.connections.setActive(owner,conn.id);
    const card=completeSyntheticCharacterCandidate().candidates[0].character;
    const template=await r.cards.saveTemplate(owner,{name:'旅人卡',workspace_id:ws.id,data:card});
    const first=await r.stories.create(owner,{workspace_id:ws.id,document_id:doc.id,world:{title,location:here,character_policy:'rumu-runtime-v2'},
      player:{name:'许青'},characters:[role('a','林澄'),role('b','沈宁'),role('c','周先生',{path:['候车厅']})]});
    let calls=0;
    r.provider.request=async()=>{
      calls++;
      return {content:JSON.stringify({narrative:'她在站台招手。',elapsedMinutes:1,replies:[{id:'a',text}]}),
        model:'synthetic',finish_reason:'stop',usage:{input_tokens:1,output_tokens:1}};
    };
    const q=await r.stories.queueTurn(owner,first.id,{base_revision:first.revision,branch_id:first.current_branch_id,
      turn_id:'platform',advance_policy:'stay',action:'我向林澄问好。'});
    r.queue.wake();
    for(let i=0;i<180;i++){
      const job=await r.jobs.get(owner,q.job_id);
      if(job.status==='ready')break;
      assert.ok(['queued','running','validating'].includes(job.status),JSON.stringify(job.error));
      await delay(20);
    }
    const read=()=>r.stories.get(owner,first.id);
    const before=await read();
    const check=async ids=>{
      const {state:{world}}=await read();
      assert.deepEqual(world.characters.map(c=>c.id),ids);
      assert.equal(world.time,before.state.world.time);
      assert.equal(world.turn,before.state.world.turn);
      const reply=world.messages.find(m=>m.type==='reply');
      assert.equal(reply?.display_name,'林澄');
      assert.equal(reply?.content,text);
    };
    const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
    browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});
    const page=await browser.newPage({viewport:{width,height},isMobile:width<1000,hasTouch:width<1000,colorScheme:width===390?'dark':'light'});
    page.setDefaultTimeout(8500);
    const errors=[],edits=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',req=>{
      if(req.method()==='POST' && req.url().endsWith('/edits'))edits.push(req.postDataJSON());
    });
    const at=s=>page.locator(s),click=s=>at(s).click();
    const shot=async suffix=>{if(output)await page.screenshot({path:join(output,'roster-'+engine+'-'+width+'-'+suffix+'.png')});};
    const opened=async()=>{
      await page.waitForFunction(t=>document.getElementById('story-title')?.textContent===t,title);
      await at('#story-action').waitFor({state:'visible'});
    };
    const roster=async id=>{
      const pick='.roster-present-entry[data-reading-key="'+id+'"]';
      if(!await at(pick).isVisible()){
        for(const s of ['#scene-cast .scene-cast-chip','#open-story-roster','#mobile-context-toggle','#portrait-right-pin','#right-panel-tabs button[data-right-tab=characters]']) {
          if(await at(s).first().isVisible()){await at(s).first().click();break;}
        }
      }
      if(!await at(pick).isVisible() && await at('#right-panel-tabs button[data-right-tab=characters]').isVisible())await click('#right-panel-tabs button[data-right-tab=characters]');
      await click(pick);
      const del='#right-panel [data-roster-delete="'+id+'"]';
      await at(del).waitFor({state:'visible'});
      await at(del).scrollIntoViewIfNeeded();
      const box=await at(del).boundingBox();
      assert.ok(box.x>=-1 && box.x+box.width<=width+1 && box.y>=-1 && box.y+box.height<=height+1,JSON.stringify(box));
      return del;
    };
    const releasePanel=async()=>{
      for(const sel of ['#right-panel.is-open #close-right-panel','#right-panel #close-right-panel']){
        if(await at(sel).isVisible()){await click(sel);break;}
      }
    };
    const confirm=async name=>{
      await at('#app-dialog[open]').waitFor();
      assert.equal(await at('#app-dialog-title').innerText(),'从本档删除「'+name+'」？');
      assert.match(await at('#app-dialog-message').innerText(),/历史对白.*仓库.*其他存档/);
      await click('#app-dialog-confirm');
    };
    const undoReady=()=>page.waitForFunction(()=>document.querySelector('#story-turn-undo').textContent==='撤回修改'&&!document.querySelector('#story-turn-undo').disabled);
    const undo=async()=>{
      await releasePanel();
      await undoReady();
      await click('#story-turn-undo');
      await at('#story-turn-redo').waitFor({state:'visible'});
    };
    const deleted=()=>at('.roster-present-entry[data-reading-key="a"]').waitFor({state:'detached'});
    try {
      await page.goto(ctx.baseUrl);await opened();
      const del=await roster('a');
      await shot('selected');
      await click(del);
      await at('#app-dialog[open]').waitFor();
      await shot('confirm');
      await click('#app-dialog-cancel');
      assert.equal(edits.length,0);
      await check(['a','b','c']);
      await click('.roster-divider-actions button[aria-label="完整角色资料"]');
      const editor='#character-ai-actions [data-roster-delete=a]';
      await at(editor).waitFor({state:'visible'});
      await page.route('**/edits',route=>route.fulfill({status:409,json:{error:{code:'story_revision_conflict',message:'隔离测试，存档已更新。'}}}),{times:1});
      await click(editor);await confirm('林澄');
      await at('#character-ai-actions [data-removal-error]').waitFor();
      await check(['a','b','c']);
      await shot('error');
      await click(editor);await confirm('林澄');
      await at('#character-card-dialog').waitFor({state:'hidden'});
      await deleted();await undoReady();
      assert.equal(edits.length,2);
      assert.deepEqual(edits[1],{base_revision:before.revision,target:'remove_character',character_id:'a',patch:{detach_references:true}});
      await check(['b','c']);
      await page.reload();await opened();
      await undoReady();
      await page.getByText(text,{exact:false}).first().waitFor({state:'visible'});
      await undo();await check(['a','b','c']);
      await click('#story-turn-redo');await undoReady();await check(['b','c']);
      await undo();await check(['a','b','c']);
      await click(await roster('a'));await confirm('林澄');await deleted();await undoReady();await check(['b','c']);
      await roster('b');
      await click('[data-other-character-roster]');
      const off='.roster-other-dialog[open] [data-roster-delete=c]';
      await at(off).waitFor();
      await at(off).scrollIntoViewIfNeeded();await shot('offsite');
      const overflow=await at(off).evaluate(el=>el.closest('dialog').scrollWidth-el.closest('dialog').clientWidth);
      assert.ok(overflow<=2,'offsite overflow '+overflow);
      await click(off);await confirm('周先生');
      await at('.roster-other-dialog[open]').waitFor({state:'hidden'});
      await check(['b']);await undo();await check(['b','c']);
      if(width===1366) {
        await click('#open-story-candidate-depot');
        await at('#depot-collection').selectOption('template');
        const depot=at('#depot-candidates-list');
        const add=depot.getByRole('button',{name:'加入当前故事',exact:true});
        const remove=depot.getByRole('button',{name:'从本档移除',exact:true});
        await add.click();await remove.waitFor();
        const instance=(await read()).state.world.characters.find(c=>c.fixed.name==='阿青');
        assert.ok(instance);
        assert.equal(await remove.getAttribute('data-roster-delete'),instance.id);
        await shot('depot');
        await remove.click();await confirm('阿青');await add.waitFor();
        await check(['b','c']);
        await add.click();await remove.waitFor();
        assert.notEqual(await remove.getAttribute('data-roster-delete'),instance.id);
        assert.deepEqual(await r.cards.getTemplate(owner,template.id),template);
      }
      assert.equal(calls,1);
      assert.deepEqual(errors,[]);
    } catch(error) {
      console.error('page errors',errors);
      await shot('failure');
      throw error;
    }
  });
}
