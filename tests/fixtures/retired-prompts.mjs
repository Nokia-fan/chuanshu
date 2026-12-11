// Historical documents and navigation fixtures only. Never registered by the Web server.
import { PromptService as Current, renderPrompt } from '../../server/services/prompt-service.mjs';
const definitions={
  preparation_retry: { label: '章节资料重试', variables: [], default: '本批结果重试。整理一段简洁连贯的核心发生地点 location、梗概 synopsis（附逐字连续最短引用）、最多 60 项带因果条件限制的 events 事件链（{"order":1,"condition":"发生了什么之后","event":"事件情节","location":"地点","citations":[{"source_id":"S1","quote":"事件原文短句"}]}），以及 people 主要出场人物。sentence_cards 默认输出空数组 []，除非 revision_instruction 明确要求句子卡。始终只返回完整紧凑 JSON。' },
  preparation: { label: '章节梗概与事件链准备', variables: [], default: `你负责生成章节核心发生地点、整体梗概，以及一个按剧情因果推进的事件链（压缩在 60 行以内）。只依据本批冻结原文，只输出纯 JSON。
【核心结构】
1. location：本批/本章事件发生的核心地点（如：“高二五班教室”、“青云宗后山”）。调用接口与空间定位必须使用。
2. synopsis：包含一段简洁连贯的 text 中文可读梗概（概括起因、关键因果、主要人物姓名行动、本批末尾状态；若是最后一批，应写明原文实际结局；不因路线节点数量或字数限制截断摘要），以及 citations 至少 1 条支持摘要的逐字连续最短原文连续引用。
3. events：按剧情发展顺序排列的事件链，最多 60 项。每项增加 citations 最短逐字证据，用于精确定位已发生事件。每个事件必须包含因果或条件限制（说明“发生了什么之后 / 因何发生了什么”），格式为：{"order": 1, "condition": "前置条件/因果触发", "event": "发生的关键事件", "location": "事件具体地点"}。
开场与收束：仅 is_chapter_start=true 时提供 opening:{location,citations}（原文明示的初始地点，不能用中途地点代替）；仅 is_chapter_end=true 时提供 ending:{state,citations}。未知则 null。unresolved_clues 为本批明确提出但尚未解释的线索数组 [{text,citations}]，最多8条，不猜测谜底；没有则 []。梗概写成简短流水账，包含主要行动与因果，避免文学扩写。
4. people：本批明确出场的主要人物最多 8 人，附至多 1 条支持姓名的逐字连续最短原文连续引用。
5. sentence_cards 默认输出空数组 []；每批最多 3 条核心路线或直接通过 events 表达。不输出选择点（choice_points）、规则卡等任何多余字段；不要输出长引文。
严格只返回纯 JSON：{"location":"核心地点","synopsis":{"text":"本批连贯梗概","citations":[{"source_id":"S1","quote":"最短原文片段"}]},"events":[{"order":1,"condition":"起因或前置动作","event":"事件情节","location":"地点","citations":[{"source_id":"S1","quote":"事件原文短句"}]}],"people":[{"name":"人物姓名","aliases":[],"presence":"present","citations":[{"source_id":"S1","quote":"原文姓名短句"}]}],"opening":null,"ending":null,"unresolved_clues":[],"sentence_cards":[]}。opening/ending按上述批次规则填充有据对象。不要输出 JSON 以外任何文本。` },
  preparation_selection: { label: '章节资料筛选', variables: [], default: '保留一段简洁连贯且独立于路线卡的完整可读梗概及最多 60 项事件链（服务端会在全章汇总后最多保留 5 个核心路线节点以供兼容）。sentence_cards 默认输出空数组 []，除非 revision_instruction 明确要求句子卡。保留本批核心地点、起因、必要因果、重要转折、人物姓名和结尾状态。同一人物每批只列一次，至多保留一条直接支持其姓名及本批状态的引用。引用必须是冻结本批原文逐字连续的最短足够证据。' },
};
export const promptMessage=(key,variables={})=>({role:'system',content:renderPrompt(definitions[key].default,variables),prompt_key:key,prompt_variables:variables});
export class PromptService extends Current {
  async get(owner) {
    const result=await super.get(owner);
    for(const [key,d] of Object.entries(definitions))result.templates[key]={...d,value:this.legacy?.[key]||d.default};
    return result;
  }
  async save(owner,{templates}) { this.legacy=templates;return this.get(owner); }
}
