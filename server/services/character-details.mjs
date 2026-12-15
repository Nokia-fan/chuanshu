import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from '../http/errors.mjs';

export const CHARACTER_PROFILE_GUIDE = `固定资料简洁、稳定、通用，同一事实只写一次。性格不得从单次行动猜测。
role 只写身份。description 只写最有辨识度的社会印象；background侧重通用来历与重要关系，只取一项新增事实。两栏合计尽量不超过30字，不复述姓名、身份、关键词、外形、住处、经历或彼此内容。线索少就少写，别虚构家庭来凑字。
appearance 只写外貌：选两三个有辨识度的脸型、眉眼、五官细节，必须明确写出相符的颜值观感，如“圆脸，眉眼柔和，五官标致漂亮”。原文已有明确的外貌形容词时，优先直接沿用原词，保留原有程度和语气，不用模板替换。按原文区分清秀、明艳、英俊、相貌平常等，不一律美化。发色只填 fixed.hairColor，发型只填 variable.hairStyle；外貌不写头发、衣着、表情、动作或性格评判，写完静态特征和颜值就停。
body 只写身材：用身高、骨架、肩腰比例、体型等勾勒轮廓，突出整体视觉特点，如“中等身高，窄肩长腿，身形轻盈匀称”。成年角色可按依据写胸腰轮廓等特征；未成年人仅用日常中性描述。不写临时体态、步态、动作习惯、衣着或虚构尺寸。每人选不同的特征组合，避免套用示例。`;

export const SHORT_MEMORY_GUIDE = '记忆一事一条，尽量用8至20字，只留动作、对象和关键结果，主语明确可省。保留关键因果、否定、承诺与不确定性。省去对白、神态、评论和重复资料。';

export const CONSEQUENCE_GUIDE = '原文明写的不可逆转折优先独立一条。condition 取能提前开启的场景或话题。若说话时被灭口或意外中断，用“被问及…”作条件。prompt 按“先透露什么，接着说『最后一句原话』，刚要继续就发生什么”写清。点明当事人的最终状态，如身亡，别只写异象。未出口的内容留白。';

export const CHARACTER_DETAIL_GUIDE = `${CHARACTER_PROFILE_GUIDE}
variable.memories=[{text,citation_ids:["E1"]}]。只记开局前本人已知或亲历的要事，包括后文才证实的旧事。引用实际证据，不把后来的调查或揭露过程写进开局，不把传闻当事实。秘密不写入简介、背景、关键词或条件。时间有冲突就省略时间。保留本人做过的关键行为及隐瞒的往事，别只写事后处置。记清亲眼所见、转述及明确不知的部分。身份、日常和群体常识不凑成记忆，没有依据就留空。${SHORT_MEMORY_GUIDE}
variable.intimacy={totalCount,partnerCounts:[{name,count}]} 只计开局前实际性交，接吻、抚摸、口交不计次数或对象。0即未有性交。原文优先，已有性交经历但次数不详时结合关系长短和实际相处情况估计。区分亲生与继养。非零须分对象列足次数，优先姓名，无名按原文称呼（丈夫、朋友甲、陌生人等），不明部分写“对象不详”，不臆造姓名。
variable.possibilities=[{condition,prompt,citation_ids:["E2"]}]，可多条，初始关闭。condition 每轮都发送，只写当前可判断的触发情境，尽量4至12字。不写开关词、解除条件、原因或反应。相近情境合并，按人物特征选取，不凑数。prompt 仅开启时发送，写人物反应或外部后果，不重复条件或规定退出步骤。${CONSEQUENCE_GUIDE}记忆和可能性均引用本卡 citations 中的有效编号。`;

function invalid(message) { throw new HttpError(422,'character_details_invalid',message); }
function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value.trim()).length > max)
    invalid(label+'应为 1 至 '+max+' 字。');
  return value.trim();
}
const key = value => createHash('sha256').update(value).digest('hex').slice(0,24);

export function normalizePossibilities(rows = [], {generated = false} = {}) {
  if (!Array.isArray(rows)) invalid('可能性需要逐条填写。');
  const seen = new Set(), conditions = new Set();
  return rows.map(row => {
    const condition = text(row?.condition,'条件',500);
    const prompt = text(row?.prompt,'提示词',2000);
    const id = generated ? 'p_'+key(condition) : row.id ?? randomUUID();
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,90}$/.test(id) || seen.has(id) || conditions.has(condition))
      invalid('条件或编号重复，请检查角色的可能性。');
    if (!generated && row.enabled !== undefined && typeof row.enabled !== 'boolean') invalid('可能性开关必须为布尔值。');
    seen.add(id); conditions.add(condition);
    return {id,condition,prompt,enabled:!generated && row.enabled === true};
  });
}

// A later citation proves a past event. It does not schedule when its participant knows it.
export function generatedDetails(variable, citations) {
  const refs = new Map(citations.map(c=>[c.id,c]));
  const claims = [];
  const result = {};
  for (const field of ['memories','possibilities']) {
    const items = variable?.[field] ?? [];
    if (!Array.isArray(items)) invalid('角色记忆和可能性必须是列表。');
    const used = new Set(), seen = new Set(), values = [];
    const possibilities = field === 'possibilities' ? normalizePossibilities(items,{generated:true}) : [];
    for (const [i,item] of items.entries()) {
      // Older outputs used unreferenced strings for live interaction history. Never import those.
      if (field === 'memories' && !item?.citation_ids) continue;
      if (!Array.isArray(item?.citation_ids) || !item.citation_ids.length || item.citation_ids.some(id=>!refs.has(id)))
        invalid('每条原文记忆或可能性都要引用本次选取范围内的有效证据。');
      const ids = [...new Set(item.citation_ids)];
      const sources = ids.map(id=>refs.get(id));
      const last = sources.sort((a,b)=>a.chapter_index-b.chapter_index || a.end-b.end).at(-1);
      if (!last.document_revision || !Number.isSafeInteger(last.chapter_index) || !Number.isSafeInteger(last.end) ||
          sources.some(c=>c.document_revision!==last.document_revision || c.document_id!==last.document_id))
        invalid('原文证据的版本或位置不完整。');
      if (field === 'memories') {
        const value = text(item.text,'记忆',240);
        if (seen.has(value)) continue;
        seen.add(value);

        values.push({id:'m_'+key(JSON.stringify([last.document_revision,value])),text:value,source:'original',document_revision:last.document_revision,
          evidence:sources.map(({chapter_id,chapter_index,start,end})=>({chapter_id,chapter_index,start,end}))});
      } else values.push(possibilities[i]);
      ids.forEach(id=>used.add(id));
    }
    if (values.length) {
      result[field]=values;
      claims.push({field:'variable.'+field,citation_ids:[...used]});
    }
  }
  return {result,claims};
}

export function possibilityContext(characters, visibleIds) {
  return characters.flatMap(c=>(c.variable?.possibilities || []).map(({id,condition,prompt,enabled})=>({
    // Never introduce an unseen character by name through its card identifier.
    character_id:!visibleIds || visibleIds.has(String(c.id)) ? String(c.id) : 'unseen_'+key(String(c.id)),
    id,condition,enabled:enabled===true,...(enabled===true?{prompt}:{})
  })));
}

// A turn uses short 1-based numbers so the model need not transcribe UUIDs.
// Resolve against this request's immutable list, never the post-turn roster.
// Older clients may still send full {character_id,id} pairs.
export function resolvePossibilityToggles(toggles, references = []) {
  if (!Array.isArray(toggles)) return [];
  const result = [];
  for (const row of toggles) {
    if (typeof row?.character_id === 'string' && typeof row.id === 'string' && row.n === undefined) {
      result.push({character_id:row.character_id,id:row.id});
      continue;
    }
    let n = row?.n ?? row;
    if (typeof n === 'string' && /^[1-9]\d*$/u.test(n)) n = Number(n);
    if (!Number.isSafeInteger(n) || n < 1 || n > references.length) continue;
    const target = references[n-1];
    if (row?.character_id !== undefined && row.character_id !== target.character_id) continue;
    if (row?.id !== undefined && row.id !== target.id) continue;
    result.push({character_id:target.character_id,id:target.id});
  }
  return result;
}

export function applyPossibilityToggles(world, toggles, allowed, turnId) {
  if (!Array.isArray(toggles)) return;
  const targets = new Set();
  for (const row of toggles) {
    if (!allowed.has(row?.character_id) || typeof row?.id!=='string') continue;
    const c = world.characters.find(c=>String(c.id)===row.character_id);
    const item = c?.variable?.possibilities?.find(p=>p.id===row.id);
    if (!item) continue;
    targets.add(item);
  }
  for (const item of targets) {
    if (item.last_turn_id === turnId) continue;
    item.enabled = !item.enabled;
    item.last_turn_id = turnId;
  }
}
