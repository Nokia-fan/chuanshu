import test from 'node:test';
import assert from 'node:assert/strict';
import { STORY_ASSISTANT_PROTOCOL_VERSION, STORY_ASSISTANT_TOOL_REGISTRY, STORY_ASSISTANT_TOOLS, validateStoryAssistantToolArguments } from '../../server/services/assistant-tool-registry.mjs';

test('assistant tool registry is the provider schema source and exposes scoped reads plus confirmed write proposals', () => {
  assert.equal(STORY_ASSISTANT_PROTOCOL_VERSION,'story_assistant_tools_v5');
  assert.equal(STORY_ASSISTANT_TOOLS.length,STORY_ASSISTANT_TOOL_REGISTRY.length);
  assert.ok(STORY_ASSISTANT_TOOL_REGISTRY.every((tool)=>['read','propose','generate'].includes(tool.mode)));
  assert.equal(STORY_ASSISTANT_TOOL_REGISTRY.find((tool)=>tool.name==='propose_archive_change').mode,'propose');
  assert.equal(STORY_ASSISTANT_TOOL_REGISTRY.find((tool)=>tool.name==='generate_character_cards').mode,'generate');
  assert.deepEqual(STORY_ASSISTANT_TOOLS.map((tool)=>tool.function.name),STORY_ASSISTANT_TOOL_REGISTRY.map((tool)=>tool.name));
});

test('assistant tool arguments enforce the registry schema and reject unknown or prototype keys', () => {
  assert.equal(validateStoryAssistantToolArguments('search_source',{query:'钥匙',max_results:3}),true);
  assert.equal(validateStoryAssistantToolArguments('search_source',{query:'x',scope:'another-story'}),false);
  assert.equal(validateStoryAssistantToolArguments('search_source',{query:'',max_results:3}),false);
  assert.equal(validateStoryAssistantToolArguments('inspect_story_state',{section:'overview',__proto__:null}),true);
  const poisoned=JSON.parse('{"section":"overview","__proto__":{"polluted":true}}');
  assert.equal(validateStoryAssistantToolArguments('inspect_story_state',poisoned),false);
  assert.equal(validateStoryAssistantToolArguments('delete_story',{story_id:'x'}),false);
});

test('native archive-change tool accepts one scoped proposal and rejects malformed or prototype-bearing patches', () => {
  const proposal={summary:'连通两个已存在地点',command:{id:'connect-rooms',op:'create',entity_type:'spatial_link',entity_id:'room-a-room-b',patch:{aId:'room-a',bId:'room-b',travelMinutes:3}}};
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',proposal),true);
  const createLocation={summary:'新增地点',command:{id:'create-location',op:'create',entity_type:'location',entity_id:'location-library',patch:{name:'旧书店'}}};
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',createLocation),true);
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',{...createLocation,command:{...createLocation.command,op:'update',patch:{name:'新书店'}}}),true);
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',{...createLocation,command:{...createLocation.command,op:'delete',patch:{}}}),true);
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',{...createLocation,command:{...createLocation.command,op:'delete',patch:{name:'旧书店'}}}),false);
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',{...proposal,extra:true}),false);
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',{...proposal,command:{...proposal.command,patch:{aId:'room-a'}}}),true,'endpoint completeness is checked against the domain contract during dry-run');
  const poisoned=JSON.parse('{"summary":"提案","command":{"id":"x","op":"update","entity_type":"record","entity_id":"r","patch":{"constructor":{"prototype":{"polluted":true}}}}}');
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',poisoned),false);
  assert.equal(validateStoryAssistantToolArguments('propose_archive_change',{...proposal,command:{...proposal.command,op:'delete',patch:{aId:'room-a'}}}),false);
});

test('native character generation accepts bounded add and stable-ID refresh proposals only', () => {
  const add={intent:'add',target_names:['阿青'],selected_chapter_indices:[0,3],candidate_limit:2,input_budget:16000};
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',add),true);
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',{...add,target_character_id:'character-1'}),false);
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',{intent:'refresh',target_names:['阿青'],target_character_id:'character-1'}),true);
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',{intent:'refresh',target_names:['阿青','阿红'],target_character_id:'character-1'}),false);
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',{intent:'refresh',target_names:['阿青']}),false);
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',{...add,target_names:[]}),false);
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',{...add,selected_chapter_indices:Array.from({length:25},(_,index)=>index)}),false);
  assert.equal(validateStoryAssistantToolArguments('generate_character_cards',{...add,untrusted_scope:'another-story'}),false);
});
