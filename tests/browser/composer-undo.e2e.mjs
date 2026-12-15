import assert from 'node:assert/strict';
import test from 'node:test';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startBrowserTestRuntime} from './fixtures/browser-runtime.mjs';

const iPad='Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const android='Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36';

async function fixture(t) {
  const ctx=await startBrowserTestRuntime();
  let browser;
  t.after(async()=>{try{ await browser?.close(); } finally { await ctx.cleanup(); }});
  const r=ctx.runtime, owner=r.ownerId;
  const ws=await r.library.createWorkspace(owner,{name:'合成测试'});
  const {document}=await r.documents.importText(owner,ws.id,{title:'雨声',text:'第一章 风雨\n'+'阁楼窗前传来风声。树叶上还沾着雨水。\n'.repeat(110)});
  const connection=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
  await r.connections.setActive(owner,connection.id);
  let calls=0;
  r.provider.request=async()=>({
    content:JSON.stringify({narrative:'这场雨终于停了。'+'窗外的风吹过树叶。'.repeat(60)+'第'+(++calls)+'轮结束。',elapsedMinutes:5,sourceAdvanceCodepoints:5}),
    finish_reason:'stop',model:'synthetic',usage:{input_tokens:1,output_tokens:1}
  });
  const story=await r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,start_chapter_index:0,characters:[{id:'qing',fixed:{name:'阿青',role:'旅人'},temporary:{present:true,location:{path:['阁楼']},behavior:'在窗边读书',expression:'专心'},variable:{},present:true,location:{path:['阁楼']},sceneParticipation:{mode:'local'}}],world:{title:'雨中阁楼',location:{path:['阁楼']}}});
  const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
  const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
  browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});
  const errors=[];
  async function open(width,height,desktop=false) {
    const page=await browser.newPage({viewport:{width,height},colorScheme:width===890?'dark':'light',isMobile:!desktop,hasTouch:!desktop,...(desktop?{}:{userAgent:width===890?iPad:android})});
    page.setDefaultTimeout(8000);
    page.on('pageerror',error=>errors.push(error.message));
    // Simulate the visual viewport on touch devices, including browsers which pan the
    // viewport without resizing the layout. Do not inject app or API state.
    await page.addInitScript(()=>{
      const vv=window.visualViewport;
      const keyboard=new EventTarget();
      Object.defineProperty(navigator,'virtualKeyboard',{value:keyboard});
      window.testOverlay=h=>{
        keyboard.boundingRect=new DOMRect(0,innerHeight-h,innerWidth,h);
        keyboard.dispatchEvent(new Event('geometrychange'));
      };
      const native=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(vv),'height').get;
      let height=0, top=0, scale=1;
      Object.defineProperties(vv,{
        height:{get:()=>height||native.call(vv)},
        offsetTop:{get:()=>top},
        scale:{get:()=>scale}
      });
      window.testKeyboard=(h=0,y=0,s=1,notify=true)=>{
        height=h;top=y;scale=s;
        if (notify) {
          vv.dispatchEvent(new Event('resize'));
          vv.dispatchEvent(new Event('scroll'));
        }
      };
    });
    await page.goto(ctx.baseUrl);
    await page.waitForFunction(()=>document.querySelector('#story-title').textContent==='雨中阁楼');
    await page.locator('#story-action').waitFor({state:'visible'});
    return page;
  }
  return {open,errors,calls:()=>calls,read:()=>r.stories.get(owner,story.id)};
}

async function checkAttached(page,selector='#story-action') {
  await page.waitForFunction(selector=>{
    const vv=visualViewport;
    const text=document.querySelector(selector).getBoundingClientRect();
    const story=selector==='#story-action';
    const edge=story?document.querySelector('#story-controls .composer-actions').getBoundingClientRect():text;
    const top=(vv.pageTop||scrollY+vv.offsetTop)-scrollY;
    const button=story?'#send-story-action':selector==='#chat-input'?'#chat-form button':'#send-assistant-message';
    const box=document.querySelector(button).getBoundingClientRect();
    return text.height>=41 && text.top>=top-1 && Math.abs(edge.bottom-vv.height-top)<=1 &&
      (!story || (edge.top>=text.bottom && edge.top-text.bottom<8)) &&
      Math.abs(box.bottom-text.bottom)<=1 &&
      document.elementFromPoint(box.left+box.width/2,box.top+box.height/2)?.closest('button')===document.querySelector(button);
  },selector);
}

async function checkRestored(page) {
  await page.waitForFunction(()=>{
    const root=document.documentElement;
    return !root.hasAttribute('data-composer-viewport') && !root.style.getPropertyValue('--composer-height') &&
      !root.style.getPropertyValue('--composer-page-top') && !root.style.getPropertyValue('--composer-top') && !window.scrollY &&
      Math.abs(document.querySelector('#app-shell').getBoundingClientRect().bottom-innerHeight)<2;
  });
}

test('mobile composers follow visual and layout keyboard changes, clear all offsets and preserve drafts', {timeout:120000}, async t=>{
  const f=await fixture(t);
  for (const [width,height] of [[320,560],[390,844],[800,360],[820,1180],[915,412]]) {
    t.diagnostic('keyboard '+width+'×'+height);
    const page=await f.open(width,height);
    const input=page.locator('#story-action');
    if(width<600) await page.locator('#scene-cast .scene-cast-chip').first().waitFor({state:'visible'});
    const visible=Math.round(height*.52);
    for (const offset of [0,24,0]) {
      await input.tap();
      await page.evaluate(([h,y])=>testKeyboard(h,y),[visible,offset]);
      await checkAttached(page);
      await input.fill('我想了想，又停下脚步。\n'.repeat(15));
      await checkAttached(page);
      assert.ok(await input.evaluate(e=>e.scrollHeight>e.clientHeight && e.clientHeight>42));
      await input.fill('等一下');
      await page.evaluate(()=>testKeyboard());
      await checkRestored(page);
      await input.blur();
    }
    await input.focus();
    await page.evaluate(h=>testOverlay(innerHeight-h),visible);
    await page.waitForFunction(h=>Math.abs(document.querySelector('#story-controls .composer-actions').getBoundingClientRect().bottom-h)<2,visible);
    await page.evaluate(h=>testKeyboard(h),visible);
    await checkAttached(page);
    await page.evaluate(()=>{testOverlay(0);testKeyboard()});
    await checkRestored(page);
    await page.setViewportSize({width,height:visible});
    await checkAttached(page);
    await page.setViewportSize({width,height});
    await checkRestored(page);
    await page.evaluate(h=>testKeyboard(h,25),visible);
    await checkAttached(page);
    await page.evaluate(()=>{
      window.dispatchEvent(new Event('pagehide'));
      testKeyboard(0,0,1,false);
      window.dispatchEvent(new Event('pageshow'));
    });
    await checkRestored(page);
    await page.evaluate(h=>testKeyboard(h,0),visible);
    await checkAttached(page);
    await page.evaluate(h=>testKeyboard(h,0,1.25),visible);
    await checkRestored(page);
    await page.evaluate(h=>testKeyboard(h),visible);
    await checkAttached(page);
    await input.blur();
    await checkRestored(page);
    await page.evaluate(()=>testKeyboard());
    await page.reload();
    await input.waitFor({state:'visible'});
    await checkRestored(page);
    assert.equal(await input.inputValue(),'等一下');
    await page.locator('#story-mode-switch [data-story-mode="assistant"]').click();
    await page.locator('#story-assistant-panel').waitFor({state:'visible'});
    if (width<=860 && (await page.locator('#workspace-layout').getAttribute('data-right-pinned'))!=='true') {
      await page.locator('#right-panel.is-open #close-right-panel').tap();
      await page.waitForFunction(()=>!document.querySelector('#right-panel').classList.contains('is-open'));
    }
    await page.locator('#story-assistant-input').tap();
    await page.evaluate(h=>testKeyboard(h),visible);
    await checkAttached(page,'#story-assistant-input');
    await page.evaluate(()=>{testKeyboard();document.activeElement.blur()});
    await checkRestored(page);
    await page.locator('button[data-view="chat"]').first().evaluate(b=>b.click());
    await page.locator('#chat-input').tap();
    await page.evaluate(h=>testKeyboard(h),visible);
    await checkAttached(page,'#chat-input');
    await page.close();
  }
  assert.deepEqual(f.errors,[]);
  assert.equal(f.calls(),0);
});

test('touch undo, cancel after refresh, re-edit and desktop restore keep the exact turn without additional generation', {timeout:90000},async t=>{
  const f=await fixture(t);
  const page=await f.open(320,560), input=page.locator('#story-action');
  const undo=page.locator('#story-turn-undo'), redo=page.locator('#story-turn-redo');
  const send=page.locator('#send-story-action');
  assert.equal(await redo.isVisible(),false);
  await page.selectOption('#story-advance-policy','codepoints');
  const action='我走到窗边，推开了窗。';
  await input.fill(action);
  await input.dispatchEvent('keydown',{key:'Enter',isComposing:true});
  await input.dispatchEvent('keydown',{key:'Enter',keyCode:229});
  await page.evaluate(()=>testKeyboard(305,20));
  await checkAttached(page);
  assert.equal(f.calls(),0);
  await send.tap();
  await page.evaluate(()=>testKeyboard());
  await page.waitForFunction(()=>!document.querySelector('#send-story-action').disabled && document.querySelector('#story-message-list').textContent.includes('第1轮结束'));
  assert.equal(f.calls(),1);
  const before=await f.read();
  assert.equal(before.state.world.turn,1);
  const list=page.locator('#story-message-list');
  await page.waitForFunction(()=>{const e=document.querySelector('#story-message-list');return e.scrollHeight>e.clientHeight && e.scrollHeight-e.scrollTop-e.clientHeight<4});
  await input.tap();
  await page.evaluate(()=>testKeyboard(288));
  await checkAttached(page);
  await page.waitForFunction(()=>{const e=document.querySelector('#story-message-list');return e.scrollHeight-e.scrollTop-e.clientHeight<4});
  await list.evaluate(e=>{e.scrollTop=100});
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  await page.evaluate(()=>testKeyboard(330));
  await checkAttached(page);
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  assert.ok(Math.abs(await list.evaluate(e=>e.scrollTop)-100)<3);
  await page.evaluate(()=>testKeyboard());
  await checkRestored(page);
  await input.fill('留在本机的草稿');
  await undo.tap();
  await redo.waitFor({state:'visible'});
  assert.equal((await f.read()).state.world.turn,0);
  const bounds=await redo.boundingBox();
  assert.ok(bounds.x>=0 && bounds.x+bounds.width<=320 && bounds.y+bounds.height<=560);
  await page.reload();
  await redo.waitFor({state:'visible'});
  assert.equal(await input.inputValue(),'留在本机的草稿');
  const result=page.waitForResponse(r=>r.url().endsWith('/redo')&&r.request().method()==='POST');
  await redo.tap();
  assert.deepEqual(Object.keys(await (await result).json()).sort(),['id','revision']);
  await redo.waitFor({state:'hidden'});
  const restored=await f.read();
  assert.deepEqual(restored.state.world,before.state.world);
  assert.deepEqual(restored.state.cursor,before.state.cursor);
  assert.equal(await input.inputValue(),'留在本机的草稿');
  await page.locator('#story-turn-resay').tap();
  await redo.waitFor({state:'visible'});
  assert.equal(await input.inputValue(),action);
  await redo.tap();
  await redo.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),'留在本机的草稿');
  await page.locator('#story-turn-resay').tap();
  await redo.waitFor({state:'visible'});
  await input.fill('已由玩家编辑');
  await redo.tap();
  await redo.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),'已由玩家编辑');
  await undo.tap();
  await redo.waitFor({state:'visible'});
  const other=await f.open(1366,900,true);
  await other.locator('#story-turn-redo').click();
  await other.locator('#story-turn-redo').waitFor({state:'hidden'});
  const after=await f.read();
  assert.deepEqual(after.state.world,before.state.world);
  await redo.tap();
  await redo.waitFor({state:'hidden'});
  await page.locator('#story-error').waitFor({state:'visible'});
  assert.equal((await f.read()).revision,after.revision);
  assert.equal(await input.inputValue(),'已由玩家编辑');
  assert.equal(f.calls(),1);
  assert.deepEqual(f.errors,[]);
});

test('manual edits before play, undoing a single change and the whole turn, then restoring from another viewport', {timeout:100000}, async t=>{
  const f=await fixture(t);
  const page=await f.open(320,640);
  page.setDefaultTimeout(18000);
  const input=page.locator('#story-action');
  const undo=page.locator('#story-turn-undo');
  const whole=page.locator('#story-turn-whole');
  const redo=page.locator('#story-turn-redo');
  const change=async situation=>{
    await page.locator('#player-state-line button').tap();
    const editor=page.locator('#player-state-editor-dialog');
    await editor.locator('[name=situation]').fill(situation);
    await editor.getByRole('button',{name:'保存玩家状态'}).click();
    await editor.waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.getElementById('story-turn-undo').textContent==='撤回修改');
  };
  const navigate=async (button,scope)=>{
    const before=await f.read();
    const operation=page.waitForResponse(res=>res.request().method()==='POST' && res.url().includes(scope?'/undo':'/redo'));
    await button.tap();
    const res=await operation;
    assert.equal(res.status(),200);
    if(scope)assert.equal(res.request().postDataJSON().scope,scope);
    await page.waitForFunction(()=>!document.querySelector('#story-controls .composer-actions').hasAttribute('aria-busy'));
    const after=await f.read();
    assert.equal(after.revision,before.revision+1);
    return after;
  };
  await change('第一步，赶路。');
  assert.equal(await whole.isVisible(),false);
  assert.ok(!(await navigate(undo,'step')).state.world.player.situation);
  assert.equal((await navigate(redo)).state.world.player.situation,'第一步，赶路。');
  await input.fill('听听外面的雨。');
  await page.locator('#send-story-action').tap();
  await page.waitForFunction(()=>!document.getElementById('send-story-action').disabled && document.querySelector('#story-message-list').textContent.includes('第1轮结束'));
  assert.equal(f.calls(),1);
  const played=await f.read();
  await change('独自一人。');
  await change('我还在窗边。');
  await whole.waitFor({state:'visible'});
  await input.fill('还没发送的内容');
  const one=await navigate(undo,'step');
  assert.equal(one.state.world.player.situation,'独自一人。');
  assert.equal(one.state.world.turn,1);
  await redo.waitFor({state:'visible'});
  const actions=page.locator('#story-controls .composer-actions');
  const sizes=await actions.evaluate(row=>({width:row.clientWidth,total:row.scrollWidth,
    bounds:[...row.querySelectorAll('button')].filter(b=>b.getClientRects().length).map(b=>b.getBoundingClientRect().right)}));
  if(process.env.CHUANSHU_TEST_EVIDENCE_DIR)
    await page.screenshot({path:process.env.CHUANSHU_TEST_EVIDENCE_DIR+'/undo-changes-'+process.env.CHUANSHU_TEST_BROWSER+'.png'});
  assert.ok(sizes.total<=sizes.width+1 && Math.max(...sizes.bounds)<=320,JSON.stringify(sizes));
  assert.equal(await input.inputValue(),'还没发送的内容');
  await navigate(redo);
  const restored=await navigate(whole,'turn');
  assert.equal(restored.state.world.turn,0);
  assert.equal(restored.state.world.player.situation,'第一步，赶路。');
  assert.equal(await input.inputValue(),'还没发送的内容');
  const desktop=await f.open(1280,800,true);
  await desktop.locator('#story-turn-redo').click();
  await desktop.locator('#story-turn-redo').waitFor({state:'hidden'});
  assert.equal((await f.read()).state.world.player.situation,'我还在窗边。');
  assert.equal((await f.read()).state.world.turn,played.state.world.turn);
  assert.equal(f.calls(),1);
  await page.reload();
  await whole.waitFor({state:'visible'});
  const rewrite=await navigate(page.locator('#story-turn-resay'),'turn');
  assert.equal(rewrite.state.world.turn,0);
  assert.equal(await input.inputValue(),'听听外面的雨。');
  assert.equal((await navigate(redo)).state.world.player.situation,'我还在窗边。');
  assert.equal(f.calls(),1);
  assert.deepEqual(f.errors,[]);
});

test('tablet viewport pan plus innerHeight shrink keeps actions below input without a keyboard-sized gap', {timeout:60000}, async t=>{
  const f=await fixture(t);
  // 890 x 1280 screen minus 144 browser pixels. The docked keyboard covers
  // 365 px. Safari can update its visual and layout origin in separate events.
  const page=await f.open(890,1136);
  await page.locator('#theme-select').selectOption('dark',{force:true});
  const pin=page.locator('#portrait-right-pin');
  await pin.tap();
  await page.waitForFunction(()=>document.querySelector('#workspace-layout').dataset.rightPinned==='true');
  await page.locator('#right-panel').getByText('原文',{exact:true}).first().tap();
  await page.locator('#right-panel').getByText('定位当前原文',{exact:true}).first().waitFor({state:'visible'});
  await page.selectOption('#story-advance-policy','codepoints');
  const input=page.locator('#story-action');
  const ordered=()=>page.evaluate(()=>document.querySelector('#story-controls .composer-actions').getBoundingClientRect().top>=document.querySelector('#story-action').getBoundingClientRect().bottom);
  assert.ok(await ordered());
  await input.tap();
  await input.fill('等一等，先核对时间。');
  await page.evaluate(()=>{
    const vv=visualViewport;
    const full=window.innerHeight;
    let layout=full,pageY=0;
    Object.defineProperty(window,'innerHeight',{configurable:true,get:()=>layout});
    Object.defineProperty(vv,'pageTop',{configurable:true,get:()=>pageY});
    window.simulateTablet=(visible,offset,pageTop,inner)=>{
      layout=inner;pageY=pageTop;
      testKeyboard(visible,offset);
      window.dispatchEvent(new Event('resize'));
    };
  });
  const geometry=()=>page.evaluate(()=>{
    const box=s=>document.querySelector(s).getBoundingClientRect();
    const text=box('#story-action'),actions=box('#story-controls .composer-actions'),send=box('#send-story-action');
    const top=visualViewport.pageTop-window.scrollY;
    return {top,visible:visualViewport.height,gap:top+visualViewport.height-Math.max(actions.bottom,text.bottom),
      inputBottom:text.bottom,sendBottom:send.bottom,buttonsTop:actions.top,buttonsBottom:actions.bottom,
      clipped:actions.left<0 || actions.right>innerWidth+1,
      labels:[...document.querySelectorAll('#story-controls .composer-actions button')].filter(b=>b.getClientRects().length).map(b=>b.textContent)};
  });
  for (const [offset,y,inner] of [[365,365,771],[0,365,771],[365,365,1136],[0,0,1136],[0,0,771]]) {
    await page.evaluate(([y,p,h])=>simulateTablet(771,y,p,h),[offset,y,inner]);
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const g=await geometry();
    t.diagnostic('tablet '+JSON.stringify(g));
    if(process.env.CHUANSHU_TEST_EVIDENCE_DIR && offset===365 && inner===771) {
      await page.screenshot({path:process.env.CHUANSHU_TEST_EVIDENCE_DIR+'/'+(process.env.TABLET_CAPTURE||'tablet')+'.png',clip:{x:0,y:365,width:890,height:771}});
    }
    assert.ok(Math.abs(g.gap)<2,'keyboard gap '+g.gap);
    assert.ok(g.buttonsTop>=g.inputBottom);
    assert.ok(Math.abs(g.inputBottom-g.sendBottom)<1);
    assert.ok(!g.clipped);
    assert.deepEqual(g.labels,['撤回重编','重新生成','撤回上一轮']);
  }
  await page.evaluate(()=>simulateTablet(1136,0,0,1136));
  await checkRestored(page);
  await input.blur();
  for(let i=0;i<2;i++){
    await input.tap();
    await page.evaluate(()=>simulateTablet(771,365,365,771));
    await page.waitForFunction(()=>document.documentElement.dataset.composerViewport==='regular');
    assert.ok(Math.abs((await geometry()).gap)<2);
    await page.evaluate(()=>{document.activeElement.blur();simulateTablet(1136,0,0,1136);});
    await checkRestored(page);
    assert.ok(await ordered());
    assert.equal(await input.inputValue(),'等一等，先核对时间。');
  }
  // Safari can move the layout viewport itself instead of offsetting just
  // the visual viewport. Exercise real document scroll with a resized page.
  await input.tap();
  await page.evaluate(()=>simulateTablet(771,365,365,771));
  await page.setViewportSize({width:890,height:771});
  await page.waitForFunction(()=>document.documentElement.dataset.composerViewport==='regular');
  await page.evaluate(()=>{window.scrollTo(0,365);simulateTablet(771,0,365,771);});
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const pan=await page.evaluate(()=>window.scrollY);
  t.diagnostic('tablet scrollY='+pan);
  assert.ok(Math.abs(pan-365)<2);
  const panned=await geometry();
  assert.ok(Math.abs(panned.gap)<2,'document pan gap '+panned.gap);
  assert.ok(panned.buttonsTop>=panned.inputBottom);
  await input.blur();
  await page.setViewportSize({width:890,height:1136});
  await page.evaluate(()=>simulateTablet(1136,0,0,1136));
  await checkRestored(page);
  assert.equal(await input.inputValue(),'等一等，先核对时间。');
  assert.deepEqual(f.errors,[]);
  assert.equal(f.calls(),0);
});


const inspectTurnControls=async page=>page.evaluate(()=>{
  const box=el=>el.getBoundingClientRect();
  const row=document.querySelector('#story-controls .composer-actions');
  const input=box(document.getElementById('story-action'));
  const items=[...row.querySelectorAll('button'),document.getElementById('send-story-action')].filter(n=>n.getClientRects().length);
  const missing=items.filter(n=>{
    const b=box(n);
    return b.x<-.5 || b.right>innerWidth+1 || b.top<-.5 || b.bottom>innerHeight+1 ||
      n.scrollWidth>n.clientWidth+1 || n.scrollHeight>n.clientHeight+1 ||
      !n.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)) ||
      (n.id!=='send-story-action' && b.top<input.bottom-1) || n.disabled;
  }).map(n=>n.id);
  const rect=box(row);
  return {missing,reader:document.getElementById('story-message-list').clientHeight,wide:row.scrollWidth>row.clientWidth+1,n:items.length,top:Math.round(rect.top),bottom:Math.round(rect.bottom),
    label:document.getElementById('story-turn-undo').textContent,scroll:document.documentElement.scrollWidth-innerWidth};
});

const viewports={
  desktop:[[1920,1080],[1536,864],[1440,810],[1366,768],[1366,640],[1280,720],[1280,600],[1194,680],[1115,591],[1093,525],[1024,768],[1024,560],[960,500],[911,427],[880,480],[864,450],[820,460],[768,415],[680,365],[1440,480],[1280,420],[1101,420],[1366,768]],
  phone:[[390,844],[320,568],[360,640],[412,915],[428,926]],
  tablet:[[890,1136],[768,1024],[820,1180],[1024,1366],[1180,820],[1024,768],[1366,1024],[1194,834]],
  landscape:[[844,390],[740,360],[667,375],[932,430],[960,500],[1024,500],[844,390]]
};
for(const [kind,sizes] of Object.entries(viewports)) {
  test('turn controls remain reachable after edits and undo on '+kind,{timeout:90000},async t=>{
    const f=await fixture(t);
    const page=await f.open(...sizes[0],kind==='desktop');
    page.setDefaultTimeout(12500);
    const input=page.locator('#story-action'),undo=page.locator('#story-turn-undo'),redo=page.locator('#story-turn-redo');
    const change=async text=>{
      await page.locator('#player-state-line button').click();
      const d=page.locator('#player-state-editor-dialog');
      await d.locator('[name=situation]').fill(text);
      await d.getByRole('button',{name:'保存玩家状态'}).click();
      await d.waitFor({state:'hidden'});
      await page.waitForFunction(()=>document.getElementById('story-turn-undo').textContent==='撤回修改');
    };
    await input.fill('我向阿青问好。');
    await page.locator('#send-story-action').click();
    await page.waitForFunction(()=>!document.getElementById('send-story-action').disabled && document.querySelector('#story-message-list').textContent.includes('第1轮结束'));
    const played=await f.read();
    assert.equal(played.state.world.turn,1);
    await change('留在阁楼。');
    await change('往窗边走了两步。');
    const draft='我暂时没有出门的打算。'.repeat(28);
    await input.fill(draft);
    await undo.click();
    await redo.waitFor({state:'visible'});
    await page.waitForFunction(()=>!document.querySelector('#story-controls .composer-actions').hasAttribute('aria-busy'));
    const restored=await f.read();
    assert.equal(restored.state.world.player.situation,'留在阁楼。');
    assert.equal(restored.state.world.turn,1);
    assert.equal(restored.state.world.time,played.state.world.time);
    const failures=[];let minReader=Infinity;
    for(const [width,height] of sizes){
      await page.setViewportSize({width,height});
      await page.waitForFunction(([w,h])=>innerWidth===w && innerHeight===h,[width,height]);
      // A breakpoint can turn an inline column into an animated drawer.
      // Verify hit targets after that transition has finished.
      await page.evaluate(async()=>{
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
        const drawers=[...document.querySelectorAll('.left-panel,.right-panel')];
        const transitions=drawers.flatMap(d=>d.getAnimations()).filter(a=>a.transitionProperty==='transform'||a.transitionProperty==='visibility');
        await Promise.allSettled(transitions.map(a=>a.finished));
      });
      const stats=await inspectTurnControls(page);
      minReader=Math.min(minReader,stats.reader);
      const failed=stats.label!=='撤回修改'||stats.n!==6||stats.reader<44||stats.missing.length||stats.wide||stats.scroll>1;
      if(failed)failures.push([width,height,stats]);
      if(process.env.CHUANSHU_TEST_EVIDENCE_DIR && (failed || [320,390,844,890,911,1194,1366].includes(width))) {
        await page.screenshot({path:join(process.env.CHUANSHU_TEST_EVIDENCE_DIR,'undo-'+kind+'-'+width+'x'+height+'.png')});
      }
    }
    console.log('controls',kind,sizes.length,'minReader',minReader,JSON.stringify(failures));
    assert.deepEqual(failures,[]);
    if(kind==='desktop')await page.setViewportSize({width:911,height:427});
    await redo.click();
    await redo.waitFor({state:'hidden'});
    assert.equal((await f.read()).state.world.player.situation,'往窗边走了两步。');
    assert.equal(await input.inputValue(),draft);
    await undo.click();await redo.waitFor({state:'visible'});
    assert.equal((await f.read()).state.world.player.situation,'留在阁楼。');
    await page.reload();
    await redo.waitFor({state:'visible'});
    await redo.click();await redo.waitFor({state:'hidden'});
    const last=await f.read();
    assert.equal(last.state.world.player.situation,'往窗边走了两步。');
    assert.equal(last.state.world.turn,1);
    assert.equal(last.state.world.time,played.state.world.time);
    assert.equal(f.calls(),1);
    assert.deepEqual(f.errors,[]);
  });
}
