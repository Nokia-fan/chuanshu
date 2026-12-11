const record=(value)=>value&&typeof value==='object'&&!Array.isArray(value);
const fail=(message)=>{throw new TypeError(message);};
const integer=(value,min=0,max=1e9)=>Number.isSafeInteger(value)&&value>=min&&value<=max;
const MAX_CHAPTER_SEGMENTS=10_000;

export function normalizeChapterSegments(raw,{text,document_id,source_revision,chapter_id,chapter_index,start=0,end=Array.from(text).length}={}){
  if(raw==null)return [];
  if(!Array.isArray(raw)||!raw.length||raw.length>MAX_CHAPTER_SEGMENTS)fail(`章节分段必须包含 1 到 ${MAX_CHAPTER_SEGMENTS} 段。`);
  const chars=Array.from(text);
  const newlineOffsets=[];
  chars.forEach((char,index)=>{if(char==='\n')newlineOffsets.push(index);});
  const lineAt=(offset)=>{
    let low=0,high=newlineOffsets.length;
    while(low<high){const middle=(low+high)>>>1;if(newlineOffsets[middle]<offset)low=middle+1;else high=middle;}
    return low+1;
  };
  let previous=start;
  const segments=raw.map((item)=>{
    const a=item?.source_ref?.start??item?.start,b=item?.source_ref?.end??item?.end;
    if(!integer(a,start,end)||!integer(b,a+1,end)||a<previous||chars.slice(previous,a).join('').trim())fail('分段必须按码点顺序覆盖原文，不能重叠、越界或漏掉非空白内容。');
    if(typeof item.summary!=='string'||!item.summary.trim()||Array.from(item.summary).length>600)fail('每段需要不超过 600 字的简短事件摘要。');
    const title=typeof item.title==='string'?item.title.trim().slice(0,120):`段落 ${a}–${b}`;
    const location=typeof item.location==='string'?item.location.trim().slice(0,200):'';
    previous=b;
    return {id:`segment:${chapter_id}:${a}:${b}`,title,location,summary:item.summary.trim(),source_ref:{document_id,source_revision,chapter_id,chapter_index,start:a,end:b,offset_basis:'source_normalized_v1',line_start:lineAt(a),line_end:lineAt(b-1)},navigation_rules:[]};
  });
  if(chars.slice(previous,end).join('').trim())fail('分段没有覆盖章节末尾。');
  return segments;
}

export function normalizeNavigationRules(raw,segments,events={}){
  if(!Array.isArray(raw)||raw.length>32)fail('最多支持 32 条快进规则。');
  const eventIds=new Set(Array.isArray(events)?events.map((event)=>String(event.id)):Object.keys(events||{}));
  const targets=new Set(segments.map((segment)=>segment.id));
  const ids=new Set();
  let nodes=0;
  function condition(value,depth=0){
    if(!record(value)||depth>4||++nodes>128)fail('条件结构过深或过大。');
    const type=value.type;
    if(type==='all'||type==='any'){
      if(Object.keys(value).some((key)=>!['type','conditions'].includes(key))||!Array.isArray(value.conditions)||!value.conditions.length||value.conditions.length>16)fail('组合条件无效。');
      return {type,conditions:value.conditions.map((child)=>condition(child,depth+1))};
    }
    const allowed={event_status:['type','event_id','status'],chapter_elapsed_gte:['type','minutes'],segment_elapsed_gte:['type','minutes'],at_story_time:['type','time']}[type];
    if(!allowed||Object.keys(value).some((key)=>!allowed.includes(key)))fail('仅支持事件状态、章节/段落经过分钟和明确故事时刻条件。');
    if(type==='event_status'){
      if(!eventIds.has(String(value.event_id))||typeof value.status!=='string'||!value.status||value.status.length>60)fail('事件条件必须指向已有事件和有效状态。');
      return {type,event_id:String(value.event_id),status:value.status};
    }
    if(type==='at_story_time'){
      if(typeof value.time!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value.time)||!Number.isFinite(Date.parse(value.time)))fail('故事截止时间需要带时区的 ISO 时间。');
      return {type,time:new Date(value.time).toISOString()};
    }
    if(!integer(value.minutes,0))fail('经过分钟必须是非负整数。');
    return {type,minutes:value.minutes};
  }
  return raw.map((rule)=>{
    if(!record(rule)||Object.keys(rule).some((key)=>!['id','enabled','condition','target_segment_id','mode','priority','once','time_cost_minutes'].includes(key)))fail('快进规则字段无效。');
    if(typeof rule.id!=='string'||!rule.id||rule.id.length>120||ids.has(rule.id))fail('规则 ID 必须非空且唯一。');
    ids.add(rule.id);
    if(!targets.has(rule.target_segment_id)||!['suggest','auto',undefined].includes(rule.mode)||rule.once===false||typeof rule.enabled!=='boolean'||!integer(rule.priority??0,-1000,1000)||!integer(rule.time_cost_minutes??0,0,1440))fail('规则目标、启用状态、优先级或耗时无效。');
    return {id:rule.id,enabled:rule.enabled,condition:condition(rule.condition),target_segment_id:rule.target_segment_id,mode:rule.mode||'suggest',priority:rule.priority??0,once:true,time_cost_minutes:rule.time_cost_minutes??0};
  });
}

export function evaluateNavigationCondition(condition,{world={},anchor={}}={}){
  const elapsed=Number(world.elapsed_minutes)||0;
  switch(condition.type){
    case 'all':return condition.conditions.every((child)=>evaluateNavigationCondition(child,{world,anchor}));
    case 'any':return condition.conditions.some((child)=>evaluateNavigationCondition(child,{world,anchor}));
    case 'event_status':{
      const event=Array.isArray(world.events)?world.events.find((item)=>String(item.id)===condition.event_id):world.events?.[condition.event_id];
      return event?.status===condition.status;
    }
    case 'chapter_elapsed_gte':return Number.isFinite(anchor.chapter_entry_elapsed)&&elapsed-anchor.chapter_entry_elapsed>=condition.minutes;
    case 'segment_elapsed_gte':return Number.isFinite(anchor.segment_entry_elapsed)&&elapsed-anchor.segment_entry_elapsed>=condition.minutes;
    case 'at_story_time':return Boolean(world.time)&&Number.isFinite(Date.parse(world.time))&&Date.parse(world.time)>=Date.parse(condition.time);
    default:return false;
  }
}

export function navigationAnchor(previous,{chapter_id,source_revision,segments,offset,elapsed_minutes,branch_id}){
  const segment=segments.find((item)=>item.source_ref.start<=offset&&offset<item.source_ref.end)||null;
  const same=previous?.chapter_id===chapter_id&&previous?.source_revision===source_revision&&previous?.branch_id===branch_id;
  return {chapter_id,source_revision,branch_id,chapter_entry_elapsed:same?previous.chapter_entry_elapsed:elapsed_minutes,current_segment_id:segment?.id||null,segment_entry_elapsed:same&&previous.current_segment_id===segment?.id?previous.segment_entry_elapsed:elapsed_minutes};
}

export function navigationOptions({segments=[],rules=[],world={},anchor={},offset=0,triggered=[]}={}){
  return rules.map((rule)=>{
    const target=segments.find((segment)=>segment.id===rule.target_segment_id);
    const eligible=rule.enabled&&!triggered.includes(rule.id)&&Boolean(target)&&target.source_ref.start>offset;
    const satisfied=eligible&&evaluateNavigationCondition(rule.condition,{world,anchor});
    const simple=rule.condition;
    const entry=simple.type==='chapter_elapsed_gte'?anchor.chapter_entry_elapsed:simple.type==='segment_elapsed_gte'?anchor.segment_entry_elapsed:null;
    return {rule,target,satisfied,remaining_minutes:entry==null?null:Math.max(0,simple.minutes-((Number(world.elapsed_minutes)||0)-entry)),reason:!rule.enabled?'规则未启用':triggered.includes(rule.id)?'本分支已触发':!target||target.source_ref.start<=offset?'目标不在当前位置之后':!satisfied?'条件尚未满足':'条件已满足'};
  }).sort((a,b)=>b.rule.priority-a.rule.priority||(a.target?.source_ref.start??Infinity)-(b.target?.source_ref.start??Infinity)||a.rule.id.localeCompare(b.rule.id));
}
