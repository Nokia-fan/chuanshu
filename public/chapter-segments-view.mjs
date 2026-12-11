export function renderChapterSegments({container,data,story,request,onStory,onLocate,onError}){
  const segments=data?.chapter_segments||[];
  const make=(tag,text='',className='')=>{const element=document.createElement(tag);element.textContent=text;element.className=className;return element;};
  const root=make('section','','chapter-segments');
  root.append(make('h4','全章分段 · 作者视角'));
  container.append(root);
  if(!segments.length){root.append(make('p','本章没有已保存的分段，可使用原文窗口推进。','muted tiny'));return root;}
  const storyId=story?.id;
  const currentChapter=Number(story?.state?.cursor?.chapter_index)===Number(data.chapter?.chapter_index);
  let navigation=null;
  const status=make('p','','muted tiny');root.append(status);
  const report=(error)=>{status.textContent=error.message;onError?.(error);};
  const saveRules=async(rules)=>{
    const saved=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation`,{method:'PATCH',body:{base_revision:navigation.base_revision,artifact_id:navigation.artifact_id,rules}});
    await onStory?.(saved);await refresh();
  };
  const addRule=(condition,targetSegmentId,mode='suggest',timeCostMinutes=0)=>saveRules([
    ...navigation.rules,
    {id:crypto.randomUUID(),enabled:true,condition,target_segment_id:targetSegmentId,mode,priority:0,once:true,time_cost_minutes:timeCostMinutes}
  ]);
  const move=async(segment,ruleId)=>{
    try{
      const payload={base_revision:navigation.base_revision,artifact_id:navigation.artifact_id,target_segment_id:segment.id,...(ruleId?{rule_id:ruleId}:{})};
      const preview=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation/preview`,{method:'POST',body:payload});
      const dialog=make('dialog','','card-editor');
      dialog.append(make('h3',`从「${segment.title}」继续`),make('p',`略过原文码点 ${preview.skipped.start}–${preview.skipped.end}；略过事件不会成为角色经历。${preview.time_cost_minutes?`明确等待 ${preview.time_cost_minutes} 分钟。`:'故事时间保持当前值。'}`),make('blockquote',preview.target_window?.text||''));
      const cancel=make('button','取消','secondary-button');cancel.type='button';cancel.onclick=()=>{dialog.close();dialog.remove();};
      const apply=make('button','确认快进','primary-button');apply.type='button';
      apply.onclick=async()=>{apply.disabled=true;try{const saved=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation/confirm`,{method:'POST',body:{...payload,preview_id:preview.preview_id}});dialog.close();dialog.remove();await onStory?.(saved);await refresh();}catch(error){dialog.append(make('p',error.message,'notice error'));apply.disabled=false;}};
      dialog.append(cancel,apply);document.body.append(dialog);dialog.showModal();
    }catch(error){report(error);}
  };
  const stableDraftRequestId=async(segment,naturalLanguage)=>{
    if(!globalThis.crypto?.subtle)throw new Error('此浏览器不支持安全的草案请求标识；没有提交请求。');
    const scope=JSON.stringify([storyId,navigation.base_revision,navigation.artifact_id,segment.id,naturalLanguage]);
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(scope)));
    return `chapter-navigation-draft-${Array.from(digest,(byte)=>byte.toString(16).padStart(2,'0')).join('')}`;
  };
  const showDraft=({response,segment,result})=>{
    result.replaceChildren();
    if(response?.status!=='draft'||!response.draft?.condition){
      result.append(make('p',response?.message||response?.explanation||'这条描述无法安全映射为有限条件，请改为手动编辑或由作者判断。','notice'));
      return;
    }
    const draft=response.draft;
    const draftBinding=response.binding;
    const proposed={condition:draft.condition,time_cost_minutes:Number.isSafeInteger(draft.time_cost_minutes)&&draft.time_cost_minutes>=0?draft.time_cost_minutes:0};
    result.append(make('p',response.explanation||'模型提出了以下有限条件。该草案尚未启用。','notice'));
    result.append(make('pre',JSON.stringify(proposed,null,2),'code-preview'));
    const mode=make('select');
    for(const [value,label] of [['suggest','启用为建议规则'],['auto','启用自动快进']]){const option=make('option',label);option.value=value;mode.append(option);}
    const confirm=make('button','确认并启用','secondary-button');confirm.type='button';
    confirm.onclick=async()=>{confirm.disabled=true;try{ const current=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation`); if(!root.isConnected||!draftBinding||draftBinding.story_id!==storyId||draftBinding.base_revision!==current.base_revision||draftBinding.artifact_id!==current.artifact_id||draftBinding.target_segment_id!==segment.id)throw new Error("草案对应的故事或章节资料已变化，请重新核对，未启用。"); const rules=[...current.rules,{id:crypto.randomUUID(),enabled:true,condition:proposed.condition,target_segment_id:segment.id,mode:mode.value,priority:0,once:true,time_cost_minutes:proposed.time_cost_minutes}]; const saved=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation`,{method:"PATCH",body:{base_revision:draftBinding.base_revision,artifact_id:draftBinding.artifact_id,rules}}); await onStory?.(saved);await refresh();result.append(make("p","规则已保存。","muted tiny"));}catch(error){report(error);confirm.disabled=false;}};
    result.append(mode,confirm);
  };
  const readDraftJob=async(jobId,segment,result)=>{
    const job=await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
    if(job.status==='ready'){showDraft({response:job.result,segment,result});return true;}
    if(['failed','cancelled','unknown','interrupted_unknown'].includes(job.status)){
      result.replaceChildren(make('p',job.error?.message||`草案任务状态为 ${job.status}，没有启用条件；未知结果不会自动重发。`,'notice'));
      return true;
    }
    result.replaceChildren(make('p',`草案任务状态：${job.status}。尚未启用条件。`,'muted tiny'));
    return false;
  };
  const createDraft=async(segment,naturalLanguage,button,result)=>{
    button.disabled=true;result.replaceChildren();
    try{
      const requestId=await stableDraftRequestId(segment,naturalLanguage);
      const queued=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation/draft`,{method:'POST',body:{base_revision:navigation.base_revision,artifact_id:navigation.artifact_id,target_segment_id:segment.id,natural_language:naturalLanguage,request_id:requestId}});
      if(!queued?.job_id)throw new Error('草案任务未返回 job_id；没有再次提交。');
      result.replaceChildren(make('p',`草案任务 ${queued.job_id} · ${queued.status||'queued'}；未完成前不会启用。`,'muted tiny'));
      let complete=false;
      for(let attempt=0;attempt<30&&root.isConnected&&!complete;attempt+=1){
        await new Promise((resolve)=>setTimeout(resolve,1000));
        try{complete=await readDraftJob(queued.job_id,segment,result);}catch(error){result.replaceChildren(make('p',`暂时无法读取任务状态：${error.message}。再次点击会使用同一请求标识，不会创建重复任务。`,'notice'));break;}
      }
      if(!complete&&root.isConnected){
        const check=make('button','检查草案任务','quiet-button compact');check.type='button';
        check.onclick=async()=>{check.disabled=true;try{complete=await readDraftJob(queued.job_id,segment,result);if(!complete)check.disabled=false;}catch(error){result.append(make('p',error.message,'notice'));check.disabled=false;}};
        result.append(check);
      }
    }catch(error){report(error);}
    finally{button.disabled=false;}
  };
  const render=()=>{
    root.querySelectorAll('.chapter-navigation-undo').forEach((element)=>element.remove());
    if(navigation?.can_undo){const undo=make('button','撤回本次快进','secondary-button chapter-navigation-undo');undo.type='button';undo.onclick=async()=>{undo.disabled=true;try{await onStory?.(await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation/undo`,{method:'POST',body:{base_revision:navigation.base_revision}}));await refresh();}catch(error){report(error);undo.disabled=false;}};root.append(undo);}
    root.querySelectorAll('.chapter-segment-card').forEach((element)=>element.remove());
    for(const [index,segment] of segments.entries()){
      const ref=segment.source_ref;
      const offset=story?.state?.cursor?.active_window?.consumption_range?.start??story?.state?.cursor?.next_offset??0;
      const position=currentChapter?(ref.end<=offset?'已过':ref.start<=offset?'当前':'未来'):'其他章节';
      const card=make('article','','chapter-segment-card archive-action-preview');
      card.append(make('strong',`${index+1}. ${segment.title} · ${position}`),make('p',segment.location?`地点：${segment.location}`:'地点：原文未明示','tiny'),make('p',segment.summary),make('p',`第 ${ref.chapter_index+1} 章 · 第 ${ref.line_start}–${ref.line_end} 行 · 字符 ${ref.start}–${ref.end}`,'muted tiny'));
      const locate=make('button','定位原文','quiet-button compact');locate.type='button';locate.onclick=()=>onLocate?.(segment);card.append(locate);
      if(navigation&&currentChapter){
        const forward=ref.start>offset;
        const continueBtn=make('button','从此段继续','secondary-button compact');continueBtn.type='button';continueBtn.disabled=!forward;continueBtn.onclick=()=>move(segment);card.append(continueBtn);
        for(const option of navigation.options.filter((option)=>option.target?.id===segment.id)){
          const line=make('p',`${option.rule.mode==='auto'?'自动':'建议'} · ${option.reason}${option.remaining_minutes==null?'':` · 剩余 ${option.remaining_minutes} 分钟`}`,'tiny');
          if(option.satisfied&&option.rule.mode==='suggest'){const trigger=make('button','条件已满足，预览快进','secondary-button compact');trigger.type='button';trigger.onclick=()=>move(segment,option.rule.id);line.append(trigger);}
          const remove=make('button','删除此条件','quiet-button compact');remove.type='button';remove.onclick=()=>saveRules(navigation.rules.filter((rule)=>rule.id!==option.rule.id)).catch(report);line.append(remove);card.append(line);
        }
        const editor=make('details');editor.append(make('summary','添加快进条件'));
        const form=make('form','','form-grid');
        const type=make('select');
        for(const [value,label] of [['chapter_elapsed_gte','进入本章后经过分钟'],['segment_elapsed_gte','进入当前段后经过分钟'],['event_status','已有事件达到状态'],['at_story_time','到达明确故事时刻']]){const option=make('option',label);option.value=value;type.append(option);}
        const value=make('input');value.type='number';value.min='0';value.value='15';value.setAttribute('aria-label','条件阈值');
        const events=make('select');events.setAttribute('aria-label','已有事件');
        const worldEvents=story.state.world.events||{};
        for(const [id,event] of Array.isArray(worldEvents)?worldEvents.map((event)=>[event.id,event]):Object.entries(worldEvents)){const option=make('option',event.title||event.name||id);option.value=id;events.append(option);}
        events.hidden=true;
        type.onchange=()=>{events.hidden=type.value!=='event_status';value.type=type.value==='at_story_time'?'text':type.value==='event_status'?'text':'number';value.value=type.value==='at_story_time'?'2026-01-01T18:00:00+08:00':type.value==='event_status'?'occurred':'15';};
        const mode=make('select');for(const [v,label] of [['suggest','到期后建议，由我确认'],['auto','启用自动快进']]){const option=make('option',label);option.value=v;mode.append(option);}
        const astDetails=make('details');astDetails.append(make('summary','可选：组合条件 JSON（all / any）'));
        const ast=make('textarea');ast.rows=5;ast.placeholder='例如：{"type":"all","conditions":[{"type":"chapter_elapsed_gte","minutes":15},{"type":"event_status","event_id":"…","status":"occurred"}]}';ast.setAttribute('aria-label','组合条件 JSON');
        astDetails.append(ast);
        const submit=make('button','保存并启用条件','secondary-button');submit.type='submit';submit.disabled=!forward;
        form.append(type,events,value,mode,astDetails,submit);form.onsubmit=async(event)=>{event.preventDefault();submit.disabled=true;try{let condition;if(ast.value.trim())condition=JSON.parse(ast.value);else condition={type:type.value,...(type.value==='event_status'?{event_id:events.value,status:value.value}:type.value==='at_story_time'?{time:value.value}:{minutes:Number(value.value)})};await addRule(condition,segment.id,mode.value);}catch(error){report(error instanceof SyntaxError?new Error('组合条件必须是有效 JSON。'):error);submit.disabled=false;}};
        editor.append(form);card.append(editor);

        const naturalEditor=make('details');naturalEditor.append(make('summary','用自然语言拟定条件（需人工确认）'));
        const naturalInput=make('textarea');naturalInput.rows=3;naturalInput.maxLength=500;naturalInput.placeholder='例如：进入本章后经过 15 分钟';naturalInput.setAttribute('aria-label','自然语言快进条件');
        const draftButton=make('button','生成未启用草案','secondary-button');draftButton.type='button';draftButton.disabled=!forward;
        const draftResult=make('div','','chapter-navigation-draft');
        draftButton.onclick=()=>{const text=naturalInput.value.trim();if(!text){report(new Error('请先写下条件描述。'));return;}createDraft(segment,text,draftButton,draftResult);};
        naturalEditor.append(naturalInput,draftButton,draftResult);card.append(naturalEditor);
      }
      root.append(card);
    }
    if(navigation?.receipts.length)status.textContent=`已记录 ${navigation.receipts.length} 次快进；略过区间未作为事件发生。`;
  };
  const refresh=async()=>{
    if(storyId&&currentChapter){try{navigation=await request(`/api/v1/stories/${encodeURIComponent(storyId)}/chapter-navigation`);}catch(error){status.textContent=error.message;}}
    if(root.isConnected)render();
  };
  render();refresh();
  return root;
}
