import { CHARACTER_CLOTHING_LAYERS } from '../../shared/domain/character-state-schema.mjs';

// A previous item can help with “put it back on”. It is never a current
// garment or an instruction to move someone, and never crosses a save.
function previousGarments(context, messages) {
  const visible = new Map();
  for (const actor of [...(context.characters || []), ...(context.scene_npcs || [])]) {
    if (!actor.can_reply || actor.present === false) continue;
    const outfit = actor.variable?.clothing ?? actor.clothing;
    if (!outfit || outfit.format) continue;
    visible.set(String(actor.id), { name:actor.fixed?.name || actor.name, outfit });
  }
  const seen = new Set(), items = [];
  for (let i=messages.length-1; i>=Math.max(0,messages.length-60); i--) {
    const row = messages[i];
    if (row?.type !== 'state_changes' || !Array.isArray(row.state_changes)) continue;
    for (const change of row.state_changes) {
      if (typeof change?.path!=='string' || !change.path.startsWith('variable.clothing.')) continue;
      const actor = visible.get(String(change.character_id));
      const layer = change.path.slice('variable.clothing.'.length);
      if (!actor?.name || !CHARACTER_CLOTHING_LAYERS.includes(layer)) continue;
      const key = JSON.stringify([change.character_id,layer]);
      if (seen.has(key)) continue;
      seen.add(key);
      const current = actor.outfit[layer];
      if (current !== (change.after || '无') || typeof change.before !== 'string' ||
          !change.before.trim() || change.before === '无' || change.before === current) continue;
      const name=Array.from(actor.name).slice(0,12).join('');
      items.push([name,layer,Array.from(change.before).slice(0,24).join('')]);
      if (items.length===3) return items;
    }
  }
  return items;
}

export function sceneContinuity(action,context,messages=[]) {
  const notes = ['核对衣物遮挡、姿势高差和距离。隔衣只写面料和受力，遮挡处不写皮肤。够不着先合理换位，不替玩家动。'];
  if (/[穿脱戴披摘褪衣裙裤鞋袜袖帽]|套[上回好]|换[上下装]|赤[足脚]|光[脚着]|解开|拉链|纽扣/u.test(action)) {
    notes.push('穿脱同轮更新 variable.clothing，写身上最终所穿，不能只改动作。递来不等于穿上。');
    if (/(?:重新|原来|之前|先前|穿回|套回|戴回|换回|又穿|那[件双条顶])/u.test(action)) {
      const items=previousGarments(context,messages);
      if (items.length) notes.push('复穿原件沿用原名，曾脱下：'+JSON.stringify(items));
    }
  }
  return notes.join('');
}

// Supply short, current facts for the pair in view. An unrelated onlooker
// must not impose their clothing or posture on a different interaction.
function visiblePair(action,context) {
  const actors=[...(context.characters||[]),...(context.scene_npcs||[])]
    .filter(c=>c.can_reply && c.present!==false && c.id!==context.player_character_id);
  const named=actors.filter(c=>{const name=c.fixed?.name || c.name;return name && action.includes(name);});
  if (named.length===2) return named;
  const target=named.length===1 ? named[0] : actors.length===1 ? actors[0] : null;
  return target ? [context.player,target].filter(Boolean) : [];
}

function level(actor) {
  const pose=actor.temporary?.pose ?? actor.pose;
  const line=typeof pose==='string' ? pose : [pose?.lower,pose?.upper].join(' ');
  if (/站立|站着|高脚|高凳|吧台椅|坐在高处/u.test(line)) return 1;
  if (/跪|蹲|坐在地|坐地|伏地|趴在地|膝(?:盖)?(?:着地|落地|贴地|撑地)|坐在脚跟/u.test(line)) return -1;
  return 0;
}

export function contactConstraint(action,context) {
  const fixed=/(?:保持.{0,12}不动|原姿势不变|一动不动|都不动|原地不动|不改变.{0,6}姿势)/u.test(action);
  const pair=visiblePair(action,context);
  const notes=[];
  const face=/吻|额(?:头|角)|脸贴|贴脸|耳语|贴耳|碰鼻|嘴唇|亲一/u.test(action);
  if (face && pair.length===2 && level(pair[0])*level(pair[1])<0) {
    notes.push('双方有明显头部高差，仅仰头不够。'+(fixed?'保持不动就碰不到，只回答，不接触。':'先起身或俯身到同高，接触时保持新姿势并更新 pose，不替玩家动。'));
  } else if (fixed) notes.push('不动者保持原姿势和距离，只问能否就按现状回答，不代演。');
  const layers=/脚踝|踝骨|脚背|小腿|脚腕|脚趾|足踝/u.test(action) ? ['socks','shoes'] :
    /手臂|小臂|胳膊|手肘|肩头|肩膀|后背|腰侧/u.test(action) ? ['outerwear','top'] :
    /手背|手掌|握手|握住.{0,6}手|手腕|指尖/u.test(action) ? ['other'] : [];
  if (layers.length) for (const actor of pair) {
    const raw=actor.variable?.clothing ?? actor.clothing;
    const outfit=raw?.layers ?? raw;
    const item=layers.map(k=>outfit?.[k]).find(v=>typeof v==='string' && v && v!=='无');
    if (!item) continue;
    const name=Array.from(actor.fixed?.name || actor.name || '玩家').slice(0,12).join('');
    notes.push(JSON.stringify([name, Array.from(item).slice(0,32).join('')])+'，只按实际露出描写，隔着就写材料，别擅自移开。');
  }
  return notes.join('');
}
