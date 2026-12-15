import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {profileReply,runtimeProfileFixture} from '../browser/fixtures/runtime-profile.mjs';

async function fixture(t,respond) {
  const ctx=await runtimeProfileFixture(respond);
  t.after(ctx.cleanup);
  const {baseUrl,story}=ctx;
  const url=baseUrl+'/api/v1/stories/'+story.id;
  const read=async()=> {
    const reply=await fetch(url+'?summary=1');
    assert.equal(reply.status,200);
    return reply.json();
  };
  const prepare=async(base_revision=story.revision)=>{
    const response=await fetch(url+'/prepare-characters',{
      method:'POST',headers:{Origin:baseUrl,'Content-Type':'application/json'},
      body:JSON.stringify({base_revision,character_ids:['qing'],request_id:randomUUID()})
    });
    const queued=await response.json();
    assert.equal(response.status,202,JSON.stringify(queued.error));
    if (!queued.job_id) return queued;
    for(let i=0;i<240;i++) {
      const job=await ctx.runtime.jobs.get(ctx.owner,queued.job_id);
      if (!['queued','running','validating'].includes(job.status)) return job;
      await delay(30);
    }
    throw Error('Timed out waiting for character preparation');
  };
  return {...ctx,prepare,read};
}

test('prepare-characters persists empty wear slots, hand and home in one call and skips a second click',async t=>{
  const {story,calls,prepare,read}=await fixture(t,()=>{
    const card=profileReply();
    card.variable.relationship={affection:100,trust:100,familiarity:100};
    card.temporary.behavior='被模型改写';
    return card;
  });
  const job=await prepare();
  assert.equal(job.status,'ready',JSON.stringify(job.error));
  const after=await read();
  assert.equal(after.revision,story.revision+1);
  const [character]=after.state.world.characters;
  assert.equal(character.fixed.body,'身形匀称');
  assert.equal(character.temporary.behavior,'读书');
  assert.deepEqual(character.variable.relationship,story.state.world.characters[0].variable.relationship);
  assert.deepEqual(character.variable.clothing,profileReply().variable.clothing);
  assert.equal(character.temporary.holdingItem,'');
  assert.deepEqual(character.variable.residentLocation.path,[]);
  assert.equal((await prepare(after.revision)).job_id,null);
  assert.equal(calls.length,1);
});

test('incomplete preparation can resume only the missing field on an explicit retry',async t=>{
  const {story,calls,prepare,read}=await fixture(t,attempt=>{
    const card=profileReply();
    if (attempt===1) {
      delete card.fixed.body;
      return card;
    }
    return {id:'qing',fixed:{name:'阿青',appearance:'不应覆盖',...(attempt===3?{body:'身形匀称'}:{})}};
  });
  const first=await prepare();
  assert.equal(first.status,'failed');
  assert.equal(first.error?.code,'character_profile_incomplete',JSON.stringify(first.error));
  assert.equal((await read()).revision,story.revision);
  assert.equal(calls.length,2);
  const next=await prepare();
  assert.equal(next.status,'ready',JSON.stringify(next.error));
  assert.equal(calls.length,3);
  for (const call of calls.slice(1)) assert.deepEqual(call.missing,[{id:'qing',paths:['fixed.body']}]);
  const after=await read();
  assert.equal(after.revision,story.revision+1);
  assert.equal(after.state.world.characters[0].fixed.appearance,profileReply().fixed.appearance);
  assert.equal(after.state.world.characters[0].fixed.body,'身形匀称');
});

test('a saved mismatched identity neither mutates the story nor blocks a valid fresh response',async t=>{
  const {story,calls,prepare,read}=await fixture(t,attempt=>({...profileReply(),id:attempt===1?'wrong':'qing'}));
  const first=await prepare();
  assert.equal(first.status,'failed');
  assert.equal(first.error?.code,'character_identity_mismatch');
  assert.equal((await read()).revision,story.revision);
  assert.equal(calls.length,1);
  const next=await prepare();
  assert.equal(next.status,'ready',JSON.stringify(next.error));
  assert.equal(calls.length,2);
  assert.equal((await read()).revision,story.revision+1);
});

test('omitted empty slots after a targeted supplement never imply gear or a home',async t=>{
  const {calls,prepare,read}=await fixture(t,attempt=>{
    if (attempt>1) return {id:'qing',fixed:{name:'阿青'}};
    const card=profileReply();
    delete card.variable.clothing.other;
    delete card.temporary.holdingItem;
    delete card.variable.residentLocation;
    return card;
  });
  const job=await prepare();
  assert.equal(job.status,'ready',JSON.stringify(job.error));
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1].missing,[{id:'qing',paths:['variable.clothing.other','temporary.holdingItem','variable.residentLocation']}]);
  const after=await read();
  const [character]=after.state.world.characters;
  assert.equal(character.variable.clothing.other,'');
  assert.equal(character.temporary.holdingItem,'');
  assert.deepEqual(character.variable.residentLocation.path,[]);
  assert.deepEqual(character.location.path,['阁楼']);
  assert.equal((await prepare(after.revision)).job_id,null);
  assert.equal(calls.length,2);
});
