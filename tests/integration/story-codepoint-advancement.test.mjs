import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';

test('visual source pages read adjacent Unicode ranges across chapters without advancing the story', async t=>{
  const {runtime,baseUrl,cleanup}=await startBrowserTestRuntime();
  t.after(cleanup);
  const owner=runtime.ownerId;
  const workspace=await runtime.library.createWorkspace(owner,{name:'翻阅原文'});
  const {document}=await runtime.documents.importText(owner,workspace.id,{title:'翻阅测试',text:`第一章 门口\n\n${'甲📚乙丙。'.repeat(31)}\n\n第二章 走廊\n\n${'丁戊己庚。'.repeat(29)}`});
  const story=await runtime.stories.create(owner,{workspace_id:workspace.id,document_id:document.id,source_window_chars:50});
  const url=baseUrl+`/api/v1/stories/${story.id}/source-map`;
  const read=async params=>{
    const result=await fetch(url+'?'+new URLSearchParams(params));
    assert.equal(result.status,200);
    return result.json();
  };
  const anchor={display_size:100,display_chapter:0,display_offset:110};
  const page=await read(anchor);
  assert.deepEqual(page.chapters.map(c=>c.chapter_index),[0,1]);
  assert.equal(page.chapters[0].start,110);
  assert.equal(page.chapters[1].start,0);
  assert.equal(page.chapters.reduce((sum,c)=>sum+Array.from(c.text).length,0),100);
  const previous=await read({...anchor,display_chapter:page.display.previous.chapter_index,display_offset:page.display.previous.offset,display_direction:'backward'});
  assert.deepEqual(previous.display.end,page.display.start);
  const next=await read({...anchor,display_chapter:page.display.next.chapter_index,display_offset:page.display.next.offset});
  assert.deepEqual(next.display.start,page.display.end);
  const larger=await read({...anchor,display_size:120});
  assert.deepEqual(larger.model_window,page.model_window);
  const unchanged=await runtime.stories.get(owner,story.id);
  assert.equal(unchanged.current_revision_id,story.current_revision_id);
  assert.deepEqual(unchanged.state.cursor,story.state.cursor);
});

for(const extra of [0,2]) test('Unicode chapter crossing with next offset '+extra, { timeout: 15000 }, async (t) => {
  const { runtime, baseUrl, cleanup } = await startBrowserTestRuntime();
  t.after(cleanup);
  const owner = runtime.ownerId;
  const workspace = await runtime.library.createWorkspace(owner, { name: '进阶推进' });
  const text = '📚甲乙丙丁。'.repeat(39)+'独特结尾。';
  const { document } = await runtime.documents.importText(owner, workspace.id, {
    title: '测试原文', text: '第一章 开始\n\n' + text + '\n\n第二章 下一章\n\n另一章正文。'
  });
  const connection = await runtime.connections.save(owner, {
    name: '模拟', provider: 'test', base_url: 'http://127.0.0.1:9/v1', chat_model: 'test', api_key: 'synthetic-only'
  });
  await runtime.connections.setActive(owner, connection.id);
  let story = await runtime.stories.create(owner, {
    workspace_id: workspace.id, document_id: document.id, source_window_chars: 50, player:{name:'陆旅人'}
  });
  const path = '/api/v1/stories/' + story.id;
  const initialWindow = story.state.cursor.active_window;
  const initialPoints = Array.from(initialWindow.text);
  const unicodeIndex = initialPoints.indexOf('📚');
  assert.ok(unicodeIndex >= 0);
  const firstAdvance = unicodeIndex + 2;
  let calls = 0;
  let responseAmount;
  runtime.provider.request = async (request) => {
    calls++;
    const prompt = request.messages.map((message) => message.content).join('\n');
    assert.match(prompt, /"sourceAdvanceCodepoints": 0/u);
    assert.match(prompt, /不要返回 sourceProgression/u);
    assert.match(prompt,/【自然因果】/u);
    assert.match(prompt,/死后不行动、不答话/u);
    assert.doesNotMatch(prompt,/即便快节奏也不演后文|纯问答只处理问到的事/u);
    assert.doesNotMatch(prompt, /"advance_cursor":true/u);
    assert.match(prompt, /【玩家身份】"陆旅人" 是独立进入故事的玩家/u);
    assert.match(prompt, /原文中的第一人称、主角及其他原作人物保留各自身份/u);
    return {
      content: JSON.stringify({ narrative: '我停下来听了听大厅里的声音。', elapsedMinutes: 0, sourceAdvanceCodepoints: responseAmount,...(prompt.includes('【本轮任务】接回')?{sourceAdvanceThrough:'独特结尾。'}:{}) }),
      finish_reason: 'stop', model: 'test', usage: { input_tokens: 1, output_tokens: 1 }, attempt_id: 'synthetic-' + calls
    };
  };
  async function play(amount,action='我观察周围。') {
    responseAmount = amount;
    const turnId = 'codepoints-' + (calls + 1);
    const reply = await fetch(baseUrl + path + '/turns', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ turn_id: turnId, action, advance_policy: 'codepoints',
        base_revision: story.revision, branch_id: story.current_branch_id })
    });
    assert.equal(reply.status, 202);
    const { job_id } = await reply.json();
    for (let attempt = 0; attempt < 160; attempt++) {
      const job = await runtime.jobs.get(owner, job_id);
      assert.notEqual(job.status, 'failed', JSON.stringify(job.error));
      if (job.status === 'ready') {
        const res = await fetch(baseUrl + path);
        assert.equal(res.status, 200);
        story = await res.json();
        assert.equal((await runtime.stories.turnReceipt(owner, story.id, turnId)).status, 'committed');
        return story.state.cursor;
      }
      await delay(25);
    }
    assert.fail('turn did not finish');
  }
  const cursor = await play(firstAdvance);
  assert.equal(cursor.next_offset, initialWindow.consumption_range.start + firstAdvance);
  assert.equal(cursor.last_consumed_window.text, initialPoints.slice(0, firstAdvance).join(''));
  assert.equal(cursor.last_consumed_window.consumption_range.end, cursor.next_offset);
  assert.equal(cursor.active_window.consumption_range.start, cursor.next_offset);
  assert.equal(story.state.world.last_source_progression.codepoints, firstAdvance);
  for (const invalid of [0, -4, 1.25, '8', undefined]) {
    const previousCalls = calls;
    assert.equal((await play(invalid,'“窗外是什么？”')).next_offset, cursor.next_offset);
    assert.equal(story.state.world.last_source_progression.codepoints, 0);
    assert.equal(calls, previousCalls + 1);
  }
  const endMap=await (await fetch(baseUrl+path+'/source-map?display_size=2000&advance_policy=codepoints')).json();
  assert.ok(endMap.chapters[1].model_ranges.length);
  const crossed=extra?await play(endMap.model_window.range.end-cursor.next_offset+extra):await play(0,'继续');
  assert.equal(crossed.chapter_index,1);
  assert.equal(crossed.next_offset,extra);
  assert.equal(crossed.active_window.text,extra?'章正文。':'另一章正文。');
  for (let i = 0; i < 20 && !story.state.cursor.chapter_end; i++) await play(999999);
  assert.equal(story.state.cursor.chapter_end, true);
  const finalOffset = story.state.cursor.next_offset;
  assert.equal((await play(999999)).next_offset, finalOffset);
  assert.equal(story.state.cursor.chapter_index, 1);
  assert.equal(story.state.world.player.name,'陆旅人');
  assert.equal(story.state.world.player.character_id,null);
});

test('model source size and step are saved separately and reach the final turn payload', async t=>{
  const {runtime,baseUrl,cleanup}=await startBrowserTestRuntime();
  t.after(cleanup);
  const owner=runtime.ownerId;
  const workspace=await runtime.library.createWorkspace(owner,{name:'模型窗口测试'});
  const {document}=await runtime.documents.importText(owner,workspace.id,{title:'双设置',text:'第一章 开始\n\n'+
    Array.from({length:60},(_,i)=>'这是第'+i+'段。📖'+ '春风轻轻经过站台。'.repeat(5)).join('\n\n')});
  const connection=await runtime.connections.save(owner,{name:'模拟',provider:'test',base_url:'http://127.0.0.1:9/v1',chat_model:'test',api_key:'synthetic-only'});
  await runtime.connections.setActive(owner,connection.id);
  let story=await runtime.stories.create(owner,{workspace_id:workspace.id,document_id:document.id,source_window_chars:420});
  const path=baseUrl+'/api/v1/stories/'+story.id;
  const post=async(route,body)=>fetch(path+route,{method:'POST',headers:{origin:baseUrl,'content-type':'application/json'},
    body:JSON.stringify({base_revision:story.revision,branch_id:story.current_branch_id,...body})});
  const set=async patch=>{
    const response=await post('/edits',{target:'settings',patch});
    assert.equal(response.status,200,await response.clone().text());
    story=await response.json();
  };
  let calls=0;
  runtime.provider.request=async({messages})=>{
    calls++;
    const raw=messages.find(item=>item.content.startsWith('【当前原文窗口】')).content.split('\n\n【玩家行动】')[0].slice('【当前原文窗口】\n'.length);
    const prompt=messages.find(item=>item.content.startsWith('本轮使用进阶推进。')).content;
    assert.equal(Array.from(raw).length,157);
    assert.match(prompt,/sourceAdvanceCodepoints/u);
    assert.doesNotMatch(prompt,/sourceAdvanceParagraphs|范围 0 至/u);
    return {content:JSON.stringify({narrative:'观察前方的路。',elapsedMinutes:1,
      sourceAdvanceCodepoints:calls===1?110:30}),finish_reason:'stop',model:'test'};
  };
  async function play(turnId){
    const response=await post('/turns',{action:'我留意周围。',advance_policy:'codepoints',turn_id:turnId});
    assert.equal(response.status,202,await response.clone().text());
    const {job_id}=await response.json();
    for(let attempt=0;attempt<160;attempt++){
      const job=await runtime.jobs.get(owner,job_id);
      assert.notEqual(job.status,'failed',JSON.stringify(job.error));
      if(job.status==='ready'){
        story=await (await fetch(path)).json();
        return;
      }
      await delay(25);
    }
    assert.fail('turn did not finish');
  }
  const defaultMap=await (await fetch(path+'/source-map?display_size=2500&advance_policy=codepoints')).json();
  assert.equal(defaultMap.model_window.range.end-defaultMap.model_window.range.start,2000);
  await set({model_source_window_chars:157,advance_chars:71});
  assert.equal(story.state.cursor.next_offset,0);
  const display=await (await fetch(path+'/source-map?display_size=2000&advance_policy=codepoints')).json();
  assert.equal(display.model_window.range.end-display.model_window.range.start,157);
  assert.ok(Array.from(display.chapters[0].text).length>157);
  await play('window-chars');
  assert.equal(story.state.cursor.next_offset,110);
  await set({step_mode:'paragraphs',advance_paragraphs:2});
  assert.equal(story.state.cursor.next_offset,110);
  await play('window-ignores-paragraph-step');
  assert.equal(story.state.cursor.next_offset,140);
  assert.equal(story.state.world.last_source_progression.codepoints,30);
  const before=story.state.cursor.next_offset;
  const jump=await post('/source-shift',{unit:'rounds',delta:1});
  assert.equal(jump.status,200,await jump.clone().text());
  story=(await jump.json()).story;
  assert.ok(story.state.cursor.next_offset>before);
  assert.equal(story.state.settings.model_source_window_chars,157);
  const back=await post('/source-shift',{unit:'codepoints',delta:-3});
  assert.equal(back.status,200);
  assert.equal((await back.json()).story.state.cursor.next_offset,story.state.cursor.next_offset-3);
  assert.equal(calls,2);
});
