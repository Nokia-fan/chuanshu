import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {coverageFixture,candidate,sourceText} from './fixtures/coverage-runtime.mjs';

const out=process.env.CHUANSHU_TEST_EVIDENCE_DIR;
const engine=process.env.CHUANSHU_TEST_BROWSER==='webkit'?'webkit':'chromium';
async function flow(t,width,height) {
  const posts=[],errors=[],revisions=[];
  let failed=false,askedAboutPast=false;
  const ctx=await coverageFixture({story:true,text:sourceText([160,280,340]),respond:p=>{
    if(p.target) {
      if (!failed) {failed=true;return {patch:{fixed:{name:'禁止改名'}}};}
      if (p.instructions.includes('没有救过白鹭的细节')) {
        if (!askedAboutPast) {askedAboutPast=true;return {patch:{}};}
        return {patch:{memory_additions:['曾亲手照料救下的白鹭。']}};
      }
      if (p.target==='character') return {patch:{fixed:{age:26}}};
      return {patch:{'fixed.age':22,'variable.hairStyle':'利落短发',variable:{clothing:{top:'白色衬衫'},possibilities:[
        {condition:'听见钟声',prompt:'侧耳确认下一班车的时间'}
      ]}}};
    }
    if(p.task==='repair_missing_profile_fields')return {repairs:[{candidate_index:0,fields:{temporary:{behavior:'推开窗户',pose:{upper:'倚着窗台'}}}}]};
    const row=candidate(p.target_names[0],true);
    if(p.task==='refresh_existing_character') {
      delete row.character.temporary.behavior;
      delete row.character.temporary.pose.upper;
      row.character.temporary.holdingItem='';
      row.character.variable.clothing.outerwear='';
    }
    return {candidates:[row]};
  }});
  let browser;
  t.after(async()=>{try{await browser?.close();}finally{await ctx.cleanup();}});
  const engines=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
  browser=await engines[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE}:{})});
  const mobile=width<=860;
  const page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile});
  page.setDefaultTimeout(8000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{
    if(req.method()!=='POST')return;
    if(req.url().endsWith('/generation-jobs'))posts.push(req.postDataJSON());
    if(req.url().endsWith('/card-revisions'))revisions.push(req.postDataJSON());
  });
  const at=selector=>page.locator(selector);
  const button=(panel,name)=>panel.getByRole('button',{name,exact:true});
  const shot=async key=>{if(out)await page.screenshot({path:join(out,'web-'+engine+'-'+width+'-'+key+'.png')});};
  const cards=async()=> (await ctx.api('generation-candidates?workspace_id='+ctx.ws.id+'&document_id='+ctx.document.id)).candidates;
  const dialog=at('dialog[open]').filter({has:at('#card-revision-title')});
  const openCreate=async()=>{
    await page.waitForFunction(()=>document.querySelector('#story-title')?.textContent==='等雨停');
    if(await at('#toggle-sidebar').isVisible())await at('#toggle-sidebar').click();
    await at('#sidebar-new-story').click();
    await at('#story-create-card').waitFor({state:'visible'});
    await page.waitForFunction(()=>document.querySelector('#story-start-chapter').options.length===3);
    await at('#prestory-open-character-generation').click();
  };
  const fits=async item=>assert.ok(await item.evaluate(el=>el.scrollWidth<=el.clientWidth+2 && el.getBoundingClientRect().right<=innerWidth+1));
  try {
    await page.goto(ctx.baseUrl);
    await openCreate();
    await at('#generation-target-names').fill('阿青');
    await at('#generation-terms').fill('阿青|林溪');
    await at('#generation-left').fill('0');
    await at('#generation-right').fill('1000');
    await at('#start-character-generation').click();
    const toolbar=at('#generation-candidates .generation-candidates-toolbar').first();
    await toolbar.getByRole('button',{name:/展开候选/}).click();
    const card=at('#generation-candidates .generation-candidate').first();
    const prior=(await cards())[0];
    await button(card,'补充式生成').first().click();
    await dialog.getByText('仅补充勾选的空项').waitFor();
    await button(dialog,'取消').click();
    await button(card,'修改式生成').first().click();
    await dialog.locator('textarea').fill('改为22岁，换发型和春装，增添一个可能性。');
    assert.equal(await button(dialog,'应用修改').isVisible(),false);
    await button(dialog,'生成预览').click();
    await dialog.locator('[role=status]').filter({hasText:/没有可应用/}).waitFor();
    assert.equal(await button(dialog,'应用修改').isVisible(),false);
    assert.equal(ctx.calls.length,2);
    assert.equal((await cards())[0].data_hash,prior.data_hash);
    await button(dialog,'重新生成预览').click();
    await button(dialog,'应用修改').waitFor();
    assert.notEqual(revisions[0].request_id,revisions[1].request_id);
    assert.equal(ctx.calls.length,3);
    const content=await dialog.innerText();
    assert.match(content,/年龄/);assert.match(content,/听见钟声/);assert.match(content,/再见白鹭/);
    assert.doesNotMatch(content,/p_[0-9a-f]{24}|fixed\.age|variable\.possibilities/);
    await fits(dialog);
    await shot('revision');
    assert.equal((await cards())[0].data_hash,prior.data_hash);
    await button(dialog,'应用修改').click();
    await dialog.waitFor({state:'hidden'});
    const edited=(await cards())[0];
    assert.equal(edited.id,prior.id);
    assert.equal(edited.data.character.fixed.age,'22');
    assert.equal(edited.data.character.variable.possibilities.length,2);
    assert.deepEqual(edited.data.character.variable.memories,prior.data.character.variable.memories);
    assert.equal(ctx.calls.length,3);
    await button(card,'重新生成这张卡').first().click();
    const run=card.locator('.generation-regeneration-run').first();
    await run.getByRole('button',{name:/展开候选/}).click();
    assert.equal(posts.length,2);
    assert.equal(posts[1].base_data_hash,edited.data_hash);
    assert.equal(posts[1].regenerate_candidate_id,edited.id);
    assert.equal(ctx.calls.length,5);
    assert.deepEqual(ctx.calls[0].payload.source_ranges,ctx.calls[3].payload.source_ranges);
    assert.deepEqual(ctx.calls[4].payload.candidates[0].missing_fields.sort(),['temporary.behavior','temporary.pose.upper']);
    const latest=await cards();
    assert.equal(latest.length,2);
    assert.equal(latest.find(c=>c.id===edited.id).data_hash,edited.data_hash);
    assert.equal(latest.find(c=>c.id!==edited.id).data.character.temporary.behavior,'推开窗户');
    await run.scrollIntoViewIfNeeded();
    await shot('regenerated');
    await page.reload();
    await openCreate();
    await toolbar.getByRole('button',{name:/打开候选仓库/}).click();
    const depot=at('#candidate-depot-dialog');
    const rows=depot.locator('.depot-candidate-card');
    await rows.nth(1).waitFor();
    assert.equal(await rows.count(),2);
    await button(rows.first(),'修改式生成').click();
    await dialog.locator('textarea').fill('没有救过白鹭的细节，补充这段经历');
    await button(dialog,'生成预览').click();
    await dialog.locator('[role=status]').filter({hasText:'模型没有提出改动'}).waitFor();
    assert.equal(await button(dialog,'应用修改').isVisible(),false);
    assert.equal(ctx.calls.length,6);
    await button(dialog,'重新生成预览').click();
    await dialog.getByText('新增事件记忆 · 保留已有记忆').waitFor();
    assert.match(await dialog.innerText(),/亲手照料/);
    await fits(dialog);
    await shot('memory');
    const targetId=revisions.at(-1).id;
    const before=latest.find(row=>row.id===targetId).data.character.variable.memories;
    await button(dialog,'应用修改').click();
    await dialog.waitFor({state:'hidden'});
    const saved=(await cards()).find(row=>row.id===targetId).data.character.variable.memories;
    assert.deepEqual(saved.slice(0,-1),before);
    assert.equal(saved.at(-1).text,'曾亲手照料救下的白鹭。');
    assert.equal(ctx.calls.length,7);
    assert.deepEqual(errors,[]);
    if(width>1000) {
      await button(rows.first(),'选入新故事').click();
      await at('[data-close-dialog="candidate-depot-dialog"]').click();
      await at('[data-close-dialog="character-generation-dialog"]').click();
      const response=page.waitForResponse(r=>r.url().endsWith('/api/v1/stories')&&r.request().method()==='POST');
      await at('#create-story-button').click();
      const created=await (await response).json();
      await at('#story-action').waitFor({state:'visible'});
      const details=button(at('#right-panel'),'完整角色资料');
      if(!await details.isVisible())await at('#right-panel-tabs button').filter({hasText:'角色'}).first().click();
      if(await details.isDisabled()) {
        await at('[data-other-character-roster]').click();
        await at('dialog[open]').last().getByRole('button',{name:/编辑|资料/}).first().click();
      } else await details.click();
      await button(at('#character-ai-actions'),'修改式生成').click();
      await dialog.locator('textarea').fill('年龄改成26岁');
      await button(dialog,'生成预览').click();
      await button(dialog,'应用修改').click();
      await page.waitForFunction(()=>document.querySelector('#character-card-age')?.value==='26');
      await shot('actor');
      await page.reload();
      await at('#story-action').waitFor({state:'visible'});
      const story=await ctx.runtime.stories.get(ctx.owner,created.id);
      assert.equal(story.state.world.characters[0].fixed.age,'26');
      assert.equal(ctx.calls.length,8);
      assert.deepEqual(errors,[]);
    }
  } catch(error) {
    await shot('error');
    console.log(width,errors,await at('#generation-status').textContent().catch(()=>''),await at('dialog[open]').evaluateAll(els=>els.map(e=>[e.id,e.scrollWidth,e.clientWidth,e.querySelector('[role=status]')?.innerText])));
    throw error;
  }
}
test('desktop: explicit retry, preview, confirm, regenerate, reopen, instance revision',t=>flow(t,1366,900));
test('portrait: confirm and independently regenerate one card',t=>flow(t,390,844));
test('landscape: confirm and independently regenerate one card',t=>flow(t,810,390));
