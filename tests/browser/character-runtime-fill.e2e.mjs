import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {profileReply,runtimeProfileFixture} from './fixtures/runtime-profile.mjs';

const android='Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36';
const draft='窗外的雨停了，我们再多等一会。';
const ready=()=>document.querySelector('#story-title')?.textContent==='雨中阁楼';
async function play(t,width,height,{fail=false,reload=false}={}) {
  const gate=Promise.withResolvers();
  const ctx=await runtimeProfileFixture(async()=>{
    await gate.promise;
    const reply=profileReply();
    if (fail) delete reply.fixed.body;
    return reply;
  });
  let browser;
  t.after(async()=>{gate.resolve();try{await browser?.close()}finally{await ctx.cleanup()}});
  const {chromium}=await import(pathToFileURL(process.env.CHUANSHU_TEST_PLAYWRIGHT_MODULE).href);
  browser=await chromium.launch({headless:true,executablePath:process.env.CHUANSHU_TEST_CHROMIUM_EXECUTABLE});
  const mobile=width<=860;
  const page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,...(mobile?{userAgent:android}:{})});
  page.setDefaultTimeout(7500);
  const errors=[],posts=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{if(req.method()==='POST' && req.url().endsWith('/prepare-characters'))posts.push(req.postDataJSON())});
  await page.goto(ctx.baseUrl);
  await page.waitForFunction(ready);
  const input=page.locator('#story-action');
  await input.waitFor({state:'visible'});
  if (mobile) {
    const chip=page.locator('#scene-cast .scene-cast-chip').first();
    if (await chip.isVisible()) await chip.tap();
    else if (await page.locator('#open-story-roster').isVisible()) await page.locator('#open-story-roster').tap();
    else await page.locator('#mobile-context-toggle').tap();
  }
  const button=page.locator('#right-panel').getByRole('button',{name:'补充缺少资料',exact:true});
  await button.click();
  await page.waitForFunction(()=>document.querySelector('#send-story-action').disabled);
  if (mobile && await page.locator('#right-panel.is-open #close-right-panel').isVisible()) {
    await page.locator('#close-right-panel').tap();
  }
  await input.click();
  await input.fill(draft);
  if (reload) {
    await page.waitForFunction(()=>Object.keys(localStorage).some(key=>key.includes('cs-character-preparation:')));
    await page.reload();
    await page.waitForFunction(ready);
    await page.waitForFunction(()=>document.querySelector('#send-story-action').disabled);
    assert.equal(await input.inputValue(),draft);
    await input.click();
  }
  await input.evaluate(el=>el.setSelectionRange(4,4));
  gate.resolve();
  await page.waitForFunction(()=>!document.querySelector('#send-story-action').disabled);
  assert.equal(await input.inputValue(),draft);
  assert.deepEqual(await input.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd]),[true,4,4]);
  assert.equal(await page.locator('#story-controls .generation-failure-details').count(),0);
  assert.doesNotMatch(await page.locator('#story-controls').innerText(),/character_profile_incomplete|variable\.clothing|fixed\.body|查看失败阶段/);
  if (mobile && width>height) await page.locator('#open-story-roster').tap();
  assert.equal(await page.locator('#right-panel .roster-profile-preparation').count(),fail?1:0);
  if (fail) await button.waitFor({state:'visible'});
  await page.reload();
  await page.waitForFunction(ready);
  await input.waitFor({state:'visible'});
  assert.equal(await input.inputValue(),draft);
  const after=await ctx.runtime.stories.get(ctx.owner,ctx.story.id);
  assert.equal(after.revision,ctx.story.revision+(fail?0:1));
  assert.equal(posts.length,1);
  assert.deepEqual(posts[0].character_ids,['qing']);
  assert.equal(ctx.calls.length,fail?2:1);
  assert.deepEqual(errors,[]);
}
test('desktop preserves draft and caret during profile fill',t=>play(t,1366,900));
test('portrait resumes an in-flight preparation after reload without resubmitting',t=>play(t,390,844,{reload:true}));
test('landscape keeps a failed profile attempt out of the composer',t=>play(t,800,360,{fail:true}));
