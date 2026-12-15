import test from 'node:test';
import assert from 'node:assert/strict';
import { sceneContinuity, contactConstraint } from '../../server/services/scene-continuity.mjs';
import { describeIntimacyPartners } from '../../shared/domain/character-profile-contract.mjs';

test('a rewear reminder is sparse, current, visible and never pulled into idle dialogue',()=>{
  const actor=(id,name,can_reply,clothing)=>({id,fixed:{name},can_reply,variable:{clothing}});
  const context={characters:[actor('a','小周',true,{socks:'无',shoes:'皮鞋'}),actor('b','离场者',false,{socks:'无'})],
    scene_npcs:[{id:'n',name:'老师',can_reply:true,clothing:{outerwear:'无'}}]};
  const row=(id,layer,before,after='')=>({character_id:id,path:'variable.clothing.'+layer,before,after});
  const messages=[{type:'state_changes',state_changes:[
    row('a','socks','OLD_PAIR'),row('a','shoes','OLD_SHOES'),row('a','other','UNSET'),row('b','socks','PRIVATE'),
    row('missing','socks','RETIRED'),row('n','outerwear','短风衣')]},
    {type:'state_changes',state_changes:[row('a','socks','过踝灰袜')]}];
  const prompt=sceneContinuity('重新套好袜子，穿回外套',context,messages);
  assert.match(prompt,/过踝灰袜/);
  assert.match(prompt,/短风衣/);
  assert.doesNotMatch(prompt,/PRIVATE|OLD_PAIR|OLD_SHOES|UNSET|RETIRED/);
  assert.doesNotMatch(sceneContinuity('我问几点了',context,messages),/过踝|短风衣|clothing/);
  assert.doesNotMatch(sceneContinuity('换双新袜子',context,messages),/过踝灰袜/);
  assert.doesNotMatch(sceneContinuity('穿回袜子',context,[...messages,...Array(70).fill({})]),/过踝灰袜/);
});

test('legacy totals are attributed on a copy, leaving named counts and unknown IDs intact',()=>{
  const raw={totalCount:7,partnerCounts:[{name:'丈夫',count:3,source:'old'},{id:'unknown',count:1}]};
  const clone=structuredClone(raw);
  const view=describeIntimacyPartners(raw);
  assert.deepEqual(raw,clone);
  assert.deepEqual(view.partnerCounts,[raw.partnerCounts[0],{name:'对象不详',id:'unknown',count:1},{name:'对象不详',count:3}]);
  assert.deepEqual(describeIntimacyPartners(view),view);
  assert.deepEqual(describeIntimacyPartners({totalCount:0,partnerCounts:[]}).partnerCounts,[]);
  assert.deepEqual(describeIntimacyPartners({totalCount:9,partnerCounts:[{count:4}]}).partnerCounts,[{name:'对象不详',count:9}]);
});

test('同义的低姿势与高座位能识别高差，不把不相干的人加入互动',()=>{
  const player={pose:{lower:'坐在高脚凳上'}};
  const scene={player,characters:[{id:'a',can_reply:true,fixed:{name:'小陈'},temporary:{pose:{lower:'双膝着地，坐在脚跟上'}}}]};
  assert.match(contactConstraint('我请她靠近碰额头',scene),/同高.*更新 pose/);
  assert.match(contactConstraint('我们都不动，能碰到额头吗',scene),/碰不到/);
  assert.equal(contactConstraint('我问她星期几',scene),'');
  scene.characters.push({id:'another',can_reply:true,fixed:{name:'赵老师'},temporary:{pose:{lower:'站立'}}});
  assert.equal(contactConstraint('我想和赵老师碰额头',scene),'');
  assert.match(contactConstraint('我想和小陈碰额头',scene),/高差/);
  assert.doesNotThrow(()=>sceneContinuity('我让她穿回旧袜子',scene,[{type:'state_changes',state_changes:[{path:123}]}]));
});
