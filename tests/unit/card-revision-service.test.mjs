import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startBrowserTestRuntime } from '../browser/fixtures/browser-runtime.mjs';
import { makeInlineCharacterCardAction } from '../fixtures/assistant-inline-character-card.mjs';
import { CardRevisionService } from '../../server/services/card-revision-service.mjs';

const decision = { name:'旧规', instructions:'旧指令', state:{ counters:{ a:1, b:2 } }, extra:{ preserved:true } };

async function fixture(t) {
  const ctx = await startBrowserTestRuntime();
  t.after(() => ctx.cleanup());
  const r = ctx.runtime;
  const owner = r.ownerId;
  const calls = [];
  const mock = {
    snapshot: async () => ({ id:'mock', model:'simulated', revision:1, api_key:'must-be-filtered' }),
    fromSnapshot: async (_, snapshot) => snapshot,
    request: async args => {
      calls.push(args);
      assert.equal(args.maxTokens, 0);
      assert.equal(args.jsonOutput, true);
      assert.equal(args.connection.api_key, undefined);
      if (mock.error) throw mock.error;
      return { finish_reason:mock.finish || 'stop', content:mock.raw || JSON.stringify({ patch:mock.patch }) };
    }
  };
  const service = new CardRevisionService({ ...r, connections:mock, provider:mock });
  r.queue.handlers.card_revision = job => service.execute(job);
  const workspace = await r.library.createWorkspace(owner, { name:'模拟工作区' });
  const document = (await r.documents.importText(owner, workspace.id, { title:'模拟原文', text:'第一章 风起\n甲。' })).document;
  const run = async (payload, patch, expected = 'ready') => {
    mock.patch = patch;
    const input = { request_id:randomUUID(), instructions:'仅修改指定内容', ...payload };
    const { id } = await service.enqueue(owner, input);
    assert.equal((await service.enqueue(owner, input)).id, id);
    r.queue.wake();
    for (let i = 0; i < 300; i++) {
      const job = await r.jobs.get(owner, id);
      if (!['queued','running'].includes(job.status)) {
        assert.equal(job.status, expected, JSON.stringify(job.error));
        return job;
      }
      await delay(20);
    }
    assert.fail('模拟任务超时');
  };
  return { r, owner, mock, calls, service, workspace, document, run };
}

test('decision previews preserve sibling state, independent template names, stable IDs and frozen branch', async t => {
  const { r, owner, calls, service, workspace, document, run } = await fixture(t);
  const template = await r.cards.saveTemplate(owner, { workspace_id:workspace.id, kind:'decision', name:'仓库名', data:decision });
  const templateInput = { target:'decision_template', id:template.id, base_revision:template.current_revision };
  const job = await run(templateInput, { name:'新规', state:{ counters:{ a:3 } } });
  assert.deepEqual((await r.cards.getTemplate(owner,template.id)).data, decision);
  assert.deepEqual(job.result.after.state.counters, { a:3, b:2 });
  await assert.rejects(service.apply('another-owner',job.id), { code:'job_not_found' });
  const applied = await service.apply(owner, job.id);
  assert.equal(applied.template.name,'仓库名');
  assert.deepEqual(applied.template.data,job.result.after);
  await assert.rejects(service.apply(owner,job.id), { code:'card_revision_conflict' });
  assert.equal(calls.length,1);

  const story = await r.stories.create(owner, { workspace_id:workspace.id, document_id:document.id, start_chapter_index:0, characters:[] });
  const created = await r.archiveCommands.createDecisionCard(owner,story.id,{base_revision:story.revision,card:{id:'rule',...decision}});
  const instance = { target:'decision_instance', id:'rule', story_id:story.id, base_revision:created.revision };
  const change = await run(instance, { instructions:'新指令', state:{ counters:{ b:7 } } });
  assert.equal((await r.stories.get(owner,story.id)).revision,created.revision);
  const updated = (await service.apply(owner, change.id)).story;
  assert.equal(updated.revision,created.revision+1);
  assert.deepEqual(Object.values(updated.state.world.decisionCards)[0], change.result.after);
  assert.equal((await r.cards.getTemplate(owner,template.id)).data.instructions,'旧指令');
  const frozen = await run({...instance,base_revision:updated.revision}, {name:'待改'});
  await r.db.run('UPDATE sessions SET current_branch_id=? WHERE id=?', ['simulated-other-branch',story.id]);
  await assert.rejects(service.apply(owner,frozen.id), { code:'card_revision_conflict' });
  assert.equal(calls.length,3);
});

test('candidate patch preserves source, evidence boundaries, pose siblings and memories, checks exact status and hash', async t => {
  const { r, owner, calls, service, workspace, document, run } = await fixture(t);
  const { fixed, temporary, variable } = makeInlineCharacterCardAction().character;
  const character = { id:'person', cardVersion:2, schemaVersion:'rumu-parity-v1', fixed, temporary, variable };
  const data = { workspace_id:workspace.id, character, field_evidence:[{field:'fixed.description'},{field:'fixed.name'}],
    source:{document_id:document.id,document_revision:document.source_revision} };
  await r.db.run('INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
    ['candidate',owner,document.id,document.source_revision,'request','partial',JSON.stringify(data),new Date().toISOString()]);
  const get = () => r.generations.getCandidate(owner,'candidate');
  const input = { target:'candidate', id:'candidate', base_data_hash:(await get()).data_hash };
  const change = await run(input, { fixed:{description:'新简介'}, temporary:{pose:{upper:'抬手'}} });
  assert.equal((await get()).data_hash, input.base_data_hash);
  assert.equal(change.result.before.variable.memories,undefined);
  assert.equal(calls[0].messages[1].content.includes('后文剧情经历'),false);
  const { candidate } = await service.apply(owner,change.id);
  assert.equal(calls.length,1);
  assert.equal(candidate.status,'partial');
  assert.deepEqual(candidate.data.source,data.source);
  assert.equal(candidate.data.character.id,'person');
  assert.deepEqual(candidate.data.character.temporary.pose, {upper:'抬手',lower:temporary.pose.lower});
  assert.deepEqual(candidate.data.character.variable.memories,variable.memories);
  assert.deepEqual(candidate.data.field_evidence,[{field:'fixed.name'}]);
  await assert.rejects(service.apply(owner,change.id), { code:'card_revision_conflict' });
  input.base_data_hash = candidate.data_hash;
  for (const patch of [{id:'foreign'},{variable:{memories:[]}},{extra:{}},{fixed:{age:{source:'fake'}}},{fixed:{name:'另一人'}},{fixed:{firstMessage:'旧字段'}}]) {
    const rejected = await run(input,patch,'failed');
    assert.equal(rejected.error.code,'card_revision_invalid');
  }
  const stale = await run(input,{fixed:{role:'新职业'}});
  const originalEdit = r.generations.editCandidate.bind(r.generations);
  r.generations.editCandidate = async (...args) => {
    await r.db.run("UPDATE generation_candidates SET status='ready' WHERE id=?",['candidate']);
    return originalEdit(...args);
  };
  await assert.rejects(service.apply(owner,stale.id), { code:'candidate_version_conflict' });
  await assert.rejects(service.apply(owner,stale.id), { code:'card_revision_conflict' });
  assert.equal((await get()).data_hash,input.base_data_hash);
  r.generations.editCandidate = originalEdit;
  const pending = await run(input,{fixed:{role:'拟改职业'}});
  const manual = await originalEdit(owner,'candidate',{base_data_hash:input.base_data_hash,role:'人工职业'});
  await assert.rejects(service.apply(owner,pending.id), { code:'card_revision_conflict' });
  assert.equal((await get()).data.character.fixed.role,'人工职业');
  input.base_data_hash = manual.data_hash;
  const sourcePin = await run(input,{fixed:{role:'新职业'}});
  await r.db.run('UPDATE documents SET source_revision=? WHERE id=?',['reimported',document.id]);
  await assert.rejects(service.apply(owner,sourcePin.id), { code:'card_revision_conflict' });
  assert.equal((await get()).data_hash,manual.data_hash);
});

test('invalid, truncated and unknown model outcomes never apply or automatically retry', async t => {
  const { r, owner, mock, calls, workspace, service, run } = await fixture(t);
  const template = await r.cards.saveTemplate(owner, { workspace_id:workspace.id, kind:'decision', name:'测试', data:decision });
  const input = { target:'decision_template', id:template.id, base_revision:template.current_revision };
  for (const patch of [{}, {id:'foreign'}, {state:{constructor:{}}}, {instructions:decision.instructions}]) {
    assert.equal((await run(input,patch,'failed')).error.code,'card_revision_invalid');
  }
  mock.raw = '{"patch":';
  assert.equal((await run(input,null,'failed')).error.code,'card_revision_invalid');
  mock.raw = null;
  mock.finish = 'length';
  assert.equal((await run(input,{name:'新规'},'failed')).error.code,'card_revision_truncated');
  mock.error = Object.assign(new Error('模拟结果未知'), { code:'provider_result_unknown' });
  const unknown = await run(input,null,'interrupted_unknown');
  await assert.rejects(service.apply(owner,unknown.id), {code:'card_revision_conflict'});
  await assert.rejects(r.jobs.retry(owner,unknown.id,false), {status:409});
  assert.equal(calls.length,7);
  assert.deepEqual((await r.cards.getTemplate(owner,template.id)).data,decision);
});

test('存档角色按需补空和修改预览，不能覆盖已填项或锁，确认不再调用',async t=>{
  const {r,owner,calls,service,workspace,document,run}=await fixture(t);
  const character=makeInlineCharacterCardAction().character;
  character.id='person';
  character.fixed.appearance='';
  character.extra={chuanshu:{field_locks:{'fixed.role':{locked:true}}}};
  const story=await r.stories.create(owner,{workspace_id:workspace.id,document_id:document.id,characters:[character]});
  const input={target:'character',id:'person',story_id:story.id,base_revision:story.revision};
  const job=await run({...input,supplement_fields:['fixed.appearance']},{fixed:{appearance:'圆脸，眉眼清秀。',body:'不应覆盖'}});
  assert.equal((await r.stories.get(owner,story.id)).revision,story.revision);
  assert.deepEqual(JSON.parse(calls[0].messages[1].content).editable,{fixed:['appearance']});
  const first=(await service.apply(owner,job.id)).story;
  assert.equal(first.state.world.characters[0].fixed.appearance,'圆脸，眉眼清秀。');
  assert.equal(first.state.world.characters[0].fixed.body,character.fixed.body);
  await assert.rejects(service.apply(owner,job.id),{code:'card_revision_conflict'});
  const edit=await run({...input,base_revision:first.revision},{fixed:{role:'不许改',body:'身材高挑。'}});
  const result=(await service.apply(owner,edit.id)).story;
  assert.equal(result.state.world.characters[0].fixed.role,character.fixed.role);
  assert.equal(result.state.world.characters[0].fixed.body,'身材高挑。');
  assert.equal(calls.length,2);
});
test('候选补充只写指定空字段',async t=>{
  const { r, owner, calls, service, workspace, document, run } = await fixture(t);
  const { fixed, temporary, variable } = makeInlineCharacterCardAction().character;
  const character = { id:'person', cardVersion:2, schemaVersion:'rumu-parity-v1', fixed, temporary, variable };
  fixed.appearance='';
  const data = { workspace_id:workspace.id, character, field_evidence:[{field:'fixed.description'},{field:'fixed.name'}],
    source:{document_id:document.id,document_revision:document.source_revision} };
  await r.db.run('INSERT INTO generation_candidates(id,owner_id,document_id,source_revision,request_hash,status,data_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
    ['candidate',owner,document.id,document.source_revision,'request','partial',JSON.stringify(data),new Date().toISOString()]);
  const get = () => r.generations.getCandidate(owner,'candidate');
  const input = { target:'candidate', id:'candidate', base_data_hash:(await get()).data_hash };
  const job=await run({...input,supplement_fields:['fixed.appearance']},{fixed:{appearance:'圆脸',body:'不改'}});
  const saved=(await service.apply(owner,job.id)).candidate;
  assert.equal(saved.data.character.fixed.appearance,'圆脸');
  assert.equal(saved.data.character.fixed.body,fixed.body);
  assert.equal(calls.length,1);
});
