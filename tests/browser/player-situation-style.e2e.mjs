import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startBrowserTestRuntime} from './fixtures/browser-runtime.mjs';
import {getStoryStyles,saveStoryStyle} from '../../server/services/story-style-service.mjs';

const out=process.env.CHUANSHU_TEST_EVIDENCE_DIR;
const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
const situation='张明独自一人拜访陈家。';
const behavior='推开院子里的旧木门，停在门槛前等陈岚把车次说完';
const upper='左手扶住门框，右手拿着刚收好的车票';
const lower='左脚还在石阶上，右脚向前跨过门槛';
const touch='Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36';
const ipad='Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
for(const [width,height] of [[1366,850],[890,1136],[390,844],[844,390],[340,740]]) {
  test(width+'x'+height+' player line, editor and text style', {timeout:110000},async t=>{
    const ctx=await startBrowserTestRuntime();
    const r=ctx.runtime,owner=r.ownerId;
    let browser;
    t.after(async()=>{try{await browser?.close();}finally{await ctx.cleanup();}});
    const ws=await r.library.createWorkspace(owner,{name:'清晨的风铃'});
    const {document}=await r.documents.importText(owner,ws.id,{title:'家访',text:'第一章 门前\n陈岚刚从屋里走出来，手里拿着回程的车票。风铃轻响。\n第二章 月台\n回程那班车七点十分开。'});
    const conn=await r.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'synthetic',api_key:'test-only'});
    await r.connections.setActive(owner,conn.id);
    let calls=0;
    r.provider.request=async req=>{
      calls++;
      return {content:JSON.stringify({narrative:'陈岚在门口朝你点头。',elapsedMinutes:1,player:{situation:'不应覆盖已锁定的情境',behavior,pose:{upper,lower}},sourceAdvanceCodepoints:0}),finish_reason:'stop',model:'synthetic',usage:{input_tokens:1,output_tokens:1}};
    };
    let st=await r.stories.create(owner,{workspace_id:ws.id,document_id:document.id,player:{name:'张明',situation},world:{title:'门前的风铃',prompt:'自定义内容仍在。',location:{path:['陈家','门口']}}});
    st=await r.stories.edit(owner,st.id,{base_revision:st.revision,target:'player',patch:{behavior,pose:{upper,lower}}});
    const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
    browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});
    const page=await browser.newPage({viewport:{width,height},colorScheme:width===890?'dark':'light',isMobile:width<1000,hasTouch:width<1000,...(width<1000?{userAgent:width===890?ipad:touch}:{})});
    page.setDefaultTimeout(10000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const at=s=>page.locator(s);
    const shot=async key=>{if(out)await page.screenshot({path:join(out,'layout-'+'web-'+engine+'-'+width+'-'+key+'.png')});};
    const get=()=>r.stories.get(owner,st.id);
    const opened=()=>page.waitForFunction(()=>document.querySelector('#story-title')?.textContent==='门前的风铃');
    const editor=at('#player-state-editor-dialog');
    async function settings(){
      const tab=at('#right-panel-tabs [data-right-tab="settings"]');
      const hidden=await tab.evaluate(el=>{const r=el.getBoundingClientRect();return r.width===0||r.left>=innerWidth||r.right<=0||r.top<0;});
      if(hidden){
        const opener=['#mobile-context-toggle','#portrait-right-pin','#open-story-roster'].map(at);
        for(const b of opener)if(await b.isVisible()){await b.click();break;}
      }
      if(!await tab.isVisible() && await at('#mobile-context-menu-button').isVisible())await at('#mobile-context-menu-button').click();
      await tab.click();
      await at('#story-style-open').click();
      await at('#story-style-dialog').waitFor({state:'visible'});
    }
    try{
      await page.goto(ctx.baseUrl);
      await opened();
      await at('.player-state-copy').waitFor({state:'visible'});
      await shot('player');
      const size=await page.evaluate(()=>{
        const $=s=>document.querySelector(s), rect=s=>$(s).getBoundingClientRect();
        const copy=$('.player-state-copy'), desc=[...copy.querySelectorAll('span')];
        return {width:copy.clientWidth,contentWidth:copy.scrollWidth,height:copy.clientHeight,contentHeight:copy.scrollHeight,
          overflow:desc.some(d=>getComputedStyle(d).textOverflow==='ellipsis'),text:copy.textContent,
          input:rect('#story-action').top,actions:rect('.composer-actions').top,button:rect('#player-state-line button').right,
          history:rect('#story-message-list').height,bottom:rect('.composer-actions').bottom,doc:document.documentElement.scrollWidth};
      });
      console.log('LAYOUT',width,JSON.stringify({...size,text:undefined}));
      for(const value of [behavior,upper,lower,situation])assert.ok(size.text.includes(value));
      assert.ok(size.width>200&&size.contentWidth<=size.width+1&&!size.overflow);
      assert.ok(size.contentHeight<=size.height+1);
      assert.ok(size.actions>size.input && size.button<=width+1 && size.doc<=width+1 && size.bottom<=height+2);
      assert.ok(size.history>0);
      await at('#player-state-line button').click();
      const current=editor.locator('[name=situation]');
      assert.equal(await current.inputValue(),situation);
      await editor.getByRole('button',{name:'清空情境'}).click();
      assert.equal(await current.inputValue(),'');
      await current.fill('张明赴约，独自一人。');
      await editor.locator('[name=lock-situation]').check();
      await shot('editor');
      await editor.getByRole('button',{name:'保存玩家状态'}).click();
      await editor.waitFor({state:'hidden'});
      await page.reload();
      await opened();
      assert.match(await at('.player-state-copy').textContent(),/张明赴约，独自一人/);
      await at('#story-action').fill('问问车次。');
      await at('#send-story-action').click();
      await page.waitForFunction(()=>document.querySelector('#story-message-list')?.textContent.includes('陈岚在门口朝你点头'));
      assert.equal(calls,1);
      assert.equal((await get()).state.world.player.situation,'张明赴约，独自一人。');
      {
        if(await at('#open-story-chapters').isVisible()){
          await at('#open-story-chapters').click();
          const chapter=at('#story-chapter-dialog');
          await chapter.waitFor({state:'visible'});
          assert.equal(await chapter.getByText('阅读本章',{exact:true}).count(),0);
          assert.equal(await chapter.getByText('跳转到本章',{exact:true}).count(),1);
          assert.equal(await chapter.getByText('从本章生成角色',{exact:true}).count(),1);
          await chapter.getByRole('button',{name:'关闭',exact:true}).click();
          assert.equal(await at('#open-story-reader').count(),0);
          assert.equal(await at('#mobile-nav button[data-view=reader]').count(),1);
        }
        await settings();
        assert.equal(await at('#style-name').inputValue(),'近景白描');
        const presetText=(await getStoryStyles(r.db,owner)).items[0].text;
        assert.equal(await at('#style-select').inputValue(),'close-detail');
        assert.equal(await at('#style-text').inputValue(),'');
        assert.equal(await at('#style-text').isVisible(),false);
        assert.equal(await at('#style-name').isVisible(),false);
        assert.ok(await at('#style-edit').isVisible());
        await shot('styles');
        assert.ok(await at('#story-style-dialog').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
        await at('#style-apply').click();
        await at('#story-style-dialog').waitFor({state:'hidden'});
        assert.equal((await get()).state.world.textStyle.id,'close-detail');
        await at('#story-style-open').click();
        await at('#style-edit').click();
        await at('#style-text').waitFor({state:'visible'});
        assert.equal(await at('#style-text').inputValue(),presetText);
        await at('#style-copy').click();
        assert.equal(await at('#style-text').inputValue(),presetText);
        await at('#style-text').fill('本档的特别文风');
        await at('#style-apply').click();
        await at('#story-style-dialog').waitFor({state:'hidden'});
        await page.reload();
        await opened();
        await settings();
        assert.equal(await at('#style-text').isVisible(),false);
        await at('#style-edit').click();
        await at('#style-text').waitFor({state:'visible'});
        assert.equal(await at('#style-text').inputValue(),'本档的特别文风');
        await at('#style-new').click();
        await at('#style-name').fill('淡笔');
        await at('#style-text').fill('多用短句');
        await at('#style-save').click();
        await at('#style-notice').getByText('已保存到提示词库。').waitFor();
        await at('#style-name').fill('淡笔细节');
        await at('#style-save').click();
        await page.waitForFunction(()=>document.querySelector('#style-select').selectedOptions[0]?.textContent==='淡笔细节');
        await at('#style-delete').click();
        await at('#app-dialog-confirm').click();
        await page.waitForFunction(()=>document.querySelector('#style-notice').textContent.includes('已从提示词库删除'));
        assert.equal((await get()).state.world.textStyle.text,'本档的特别文风');
        await at('#style-detach').click();
        await at('#story-style-dialog').waitFor({state:'hidden'});
        assert.equal((await get()).state.world.textStyle,null);
        assert.equal((await get()).state.world.prompt,'自定义内容仍在。');
      }
      if(width===1366){
        if(await at('#toggle-sidebar').isVisible())await at('#toggle-sidebar').click();
        await at('#sidebar-new-story').click();
        await at('#story-create-card').waitFor({state:'visible'});
        await at('#player-situation-seed').fill('张明独自游览。');
        const listing=page.waitForResponse(res=>res.url().endsWith('/api/v1/story-styles?view=titles'));
        await at('#seed-style-open').click();
        const titles=await (await listing).json();
        assert.ok(titles.items.every(row=>!Object.hasOwn(row,'text')));
        await at('#style-edit').waitFor({state:'visible'});
        assert.equal(await at('#style-text').isVisible(),false);
        await at('#style-edit').click();
        await at('#style-text').waitFor({state:'visible'});
        await at('#style-edit').click();
        await at('#style-text').waitFor({state:'hidden'});
        await at('#style-apply').click();
        await at('#story-style-dialog').waitFor({state:'hidden'});
        const response=page.waitForResponse(res=>res.url().endsWith('/api/v1/stories')&&res.request().method()==='POST');
        await at('#create-story-button').click();
        const created=await (await response).json();
        assert.equal(created.state.world.textStyle.id,'close-detail');
        assert.equal(created.state.world.player.situation,'张明独自游览。');
      }
      if(width===390){
        await at('#open-system-prompts').click();
        await at('#style-library-open').click();
        await at('#story-style-dialog').waitFor({state:'visible'});
        assert.ok(!await at('#style-apply').isVisible());
        assert.equal(await at('#style-name').inputValue(),'近景白描');
        const data=await getStoryStyles(r.db,owner);
        await saveStoryStyle(r.db,owner,{op:'update',base_revision:data.revision,id:data.items[0].id,name:'别处改名',text:'另一个设备上写好的内容'});
        await at('#style-text').fill('还没提交的草稿');
        await at('#style-save').click();
        await at('#style-reload').waitFor({state:'visible'});
        assert.equal(await at('#style-text').inputValue(),'还没提交的草稿');
        await at('#style-reload').click();
        await at('#app-dialog-confirm').click();
        await page.waitForFunction(()=>document.querySelector('#style-name').value==='别处改名');
        assert.equal(await at('#style-text').inputValue(),'另一个设备上写好的内容');
        await at('#style-close').click();
      }
      assert.deepEqual(errors,[]);
      assert.equal(calls,1);
    }catch(e){
      console.log('BROWSER_ERROR',width,e.message.slice(0,260),JSON.stringify(errors.slice(0,3)));
      await shot('error').catch(()=>{});
      throw e;
    }
  });
}
