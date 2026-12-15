import test from 'node:test';
import assert from 'node:assert/strict';
import { dialogueHistory, buildStoryContext } from '../../server/services/story-context.mjs';

test('按玩家回合保留各个发言者，排除系统回执和助手，不把后一个人的回答归给前一个人',()=>{
  const messages=Array.from({length:7},(_,i)=>[
    {role:'user',type:'action',content:'问题'+i},
    {role:'assistant',type:'narrative',content:'钟响。'},
    ...['林','徐','何'].map(display_name=>({role:'assistant',type:'reply',display_name,content:'答'+i})),
    {role:'system',type:'state_changes',content:'数值'},
    {role:'system',type:'turn_receipt'},
    {role:'assistant',type:'assistant_response',content:'助手'}
  ]).flat();
  assert.deepEqual(dialogueHistory(messages,0),[]);
  const recentHistory=dialogueHistory(messages,5);
  assert.equal(recentHistory.length,25);
  const {serialized}=buildStoryContext({world:{},cursor:{},action:'继续',sourceText:'',recentHistory,visibleCharacters:[],visibleEvents:[],budgetChars:40000});
  const rows=JSON.parse(serialized).recent_history;
  assert.equal(rows[0].content,'问题2');
  assert.deepEqual(rows.slice(-5).map(m=>m.speaker),['玩家','旁白','林','徐','何']);
  assert.equal(rows.length,25);
});
