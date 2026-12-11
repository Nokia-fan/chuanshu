import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { StoryPrefetchService } from '../../server/services/story-prefetch-service.mjs';
import { normalizePossibilities, applyPossibilityToggles, generatedDetails, possibilityContext } from '../../server/services/character-details.mjs';
import { projectCharacterAtSource } from '../../shared/domain/character-visibility.mjs';

test('preview spans chapters by Unicode codepoint, validates content and never moves the current range', async () => {
  const texts = ['当前🙂','甲'.repeat(700),'乙'.repeat(1400)];
  const rows=texts.map((s,i)=>({chapter_index:i,id:String(i),blob_hash:i,codepoint_length:Array.from(s).length,
    text_hash:createHash('sha256').update(s).digest('hex')}));
  const service=new StoryPrefetchService({db:{get:async(_sql,params)=>rows[params[2]]},blobs:{get:async i=>Buffer.from(texts[i])}});
  const story={document_id:'d',state:{source_binding:{document_revision:'rev'}}};
  const w={text:'当前',consumption_range:{chapter_id:'0',chapter_sha256:rows[0].text_hash,chapter_index:0,start:0,end:2}};
  const preview=await service.lookaheadForTurn('owner',story,w);
  assert.equal(preview.map(p=>p.text).join(''),'🙂'+'甲'.repeat(700)+'乙'.repeat(1299));
  assert.equal(w.consumption_range.end,2);
  story.state.settings={auto_prepare_next_chapter:false};
  assert.equal((await service.lookaheadForTurn('owner',story,w,2,{authorView:true})).length,3);
  assert.equal((await service.lookaheadForTurn('owner',story,w)).length,1);
  assert.deepEqual(await service.lookaheadForTurn('owner',story,w,0,{authorView:true}),[]);
  story.state.settings={};
  texts[1]='坏'.repeat(700);
  await assert.rejects(service.lookaheadForTurn('owner',story,w),{code:'chapter_source_integrity_failed'});
});

test('a past deed documented in a late chapter belongs to its participant from chapter one, with no timer', () => {
  const refs=[1,2].map(i=>({document_id:'d',document_revision:'rev',chapter_index:i,chapter_id:'ch'+i,start:3,end:15,id:'C'+i}));
  const variable={memories:[{text:'此事后来才被证实。',citation_ids:['C2','C1'],known_from:{chapter_index:0}}]};
  const {result}=generatedDetails(variable,refs);
  const c={id:'npc',fixed:{name:'阿青'},temporary:{},variable:result};
  const at=(offset,revision='rev')=>projectCharacterAtSource(c,{chapter_index:0,active_end:offset,document_revision:revision},
    {sourceRevision:revision,requireKnown:false,audience:'story_reader'}).variable.memories || [];
  assert.equal(at(0)[0].text,variable.memories[0].text);
  assert.equal(at(0)[0].known_from,undefined);
  assert.equal(at(0)[0].evidence.at(-1).chapter_index,2);
  assert.equal(at(15)[0].text,variable.memories[0].text);
  assert.deepEqual(at(15,'different'),[]);
  assert.throws(()=>generatedDetails(variable,[refs[0]]),{code:'character_details_invalid'});
});

test('possibilities are unlimited by an arbitrary slot count, independent, scoped, atomic and idempotent', () => {
  const rows=normalizePossibilities(Array.from({length:43},(_,i)=>({condition:'遇到情况'+i,prompt:'行为'+i})));
  const c={id:'a',variable:{possibilities:rows}},world={characters:[c]};
  const toggle=(indices,t='turn')=>applyPossibilityToggles(world,indices.map(i=>({character_id:'a',id:rows[i].id})),new Set(['a']),t);
  assert.equal(possibilityContext([c]).length,43);
  assert.ok(possibilityContext([c]).every(r=>!Object.hasOwn(r,'prompt')));
  toggle([0,1,0]);
  assert.deepEqual(rows.filter(r=>r.enabled).map(r=>r.prompt),['行为0','行为1']);
  toggle([0,1],'reset');
  applyPossibilityToggles(world,[{character_id:'a',id:rows[0].id}],new Set(),'x');
  assert.ok(rows.every(r=>!r.enabled));
  toggle([0,42]);toggle([0,42]);toggle([0],'next');
  assert.deepEqual(possibilityContext([c]).filter(r=>r.enabled).map(r=>r.prompt),['行为42']);
  assert.throws(()=>normalizePossibilities([rows[0],rows[0]]),{code:'character_details_invalid'});
});

test('conditions remain available for the full roster without introducing unseen names or disabled prompts', () => {
  const npc={id:'hidden-name',variable:{possibilities:[{id:'a',condition:'遇到压力',prompt:'PRIVATE_CLOSED',enabled:false}]}};
  const payload=JSON.stringify(possibilityContext([npc],new Set()));
  assert.match(payload,/遇到压力/);
  assert.doesNotMatch(payload,/hidden-name|PRIVATE_CLOSED/);
});
