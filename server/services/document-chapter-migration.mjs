import { createHash, randomUUID } from 'node:crypto';

// Headings must begin a line. Titles without a separator need a nearby numbered
// heading or a volume marker; prose such as “第三章讲的是……” stays in the body.
const number = '[0-9０-９零〇○一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟廿白]{1,16}';
const heading = new RegExp('^((?:正文|前传)\\s*(?:[：:·—]\\s*)?)?(第'+number+'卷(?:[^第\\n]{0,24})\\s*)?第\\s*('+number+')\\s*([章回])([^\\n]*)$','u');
const divider = /^[-—=]{5,}$/u;
const punctuation = /^[\s，,、:：.．\-—（(【「《·！!?？]/u;
const misc = /^(?:序章|楔子|尾声|终章|后记|番外(?:\s*[一二三四五六七八九十百零〇0-9]+)?|完本感言|完结感言)(?:$|[\s，,、:：.．\-—（(【])/u;
// Compilations can restart the numbering for each named prequel or part.
// A prefix alone, a book description and a reference in prose are not chapters.
const partName='第'+number+'部';
const namedPrelude='前传\\s*[：:·—]\\s*(?:《[^《》\\n]{1,30}》|[^\\s：:，。！？；、【】]{1,26})';
const sectionLine=new RegExp('^('+namedPrelude+'|'+partName+')(?:[\\s：:·—]+|(?=第'+number+'[章回]))(\\S.*)$','u');
const partOnly=new RegExp('^'+partName+'$','u');
const volumeLabel=new RegExp('^(?:【第'+number+'卷[^【】\\n]{0,36}】|\\[第'+number+'卷[^\\[\\]\\n]{0,36}\\])$','u');
const frontMatter=/^(?:前言|引子|序|序言|序章|楔子|后记|尾声|终章|番外)(?:$|[ ：:·—].{1,24}$)/u;
function sectionTitle(value) {
  if (value.length>96) return null;
  const match=sectionLine.exec(value);
  if (!match) return null;
  const [,part,inner]=match;
  if (frontMatter.test(inner) && !/[。；;]$/u.test(inner)) return {title:value,part};
  const parsed=heading.exec(inner);
  if (!parsed || parsed[1]) return null;
  const numbered=numberedTitle(inner,parsed);
  return numbered ? {...numbered,title:value,part,weak:false} : null;
}

function candidate(value) {
  if (!value || value.length>96) return null;
  if (/^(?:正文\s*|第[一二三四五六七八九十]+卷.{0,15})?第\d+[-—]\d+章(?:\s|$)/u.test(value)) return {title:value};
  if (misc.test(value) || /^Chapter\s+(?:\d+|[ivxlcdm]+)\b/iu.test(value)) return {title:value};
  const match=heading.exec(value);
  if (!match) return sectionTitle(value);
  return numberedTitle(value,match);
}
function numberedTitle(value,match) {
  const [,prefix,volume,ordinal,,suffix]=match;
  if (/^白+$/u.test(ordinal) || /[。；;]$/u.test(suffix)) return null;
  const joined=!!suffix && !punctuation.test(suffix);
  if (joined && (suffix.length>30 || /^(?:的|中|里|时|所|讲|写|提到|说到|开始讲|已经|结束后)/u.test(suffix))) return null;
  return {title:value,ordinal:ordinal.normalize('NFKC'),weak:joined && !volume && !prefix};
}
export function isChapterHeading(line) {
  if(typeof line!=='string')return false;
  const c=candidate(line.trim());
  return !!c && !c.weak;
}

// Only promote two otherwise weak titles if their ordinals form a run.
// Never rewrite the title or use this conversion to sort the source lines.
function runOrdinal(ordinal) {
  const digits = ordinal.replace(/[〇零一二三四五六七八九]/gu,
    digit => String(digit === '〇' ? 0 : '零一二三四五六七八九'.indexOf(digit)));
  if (/^\d+$/u.test(digits)) return Number(digits);
  const tens = /^([1-9]?)十([1-9]?)$/u.exec(digits);
  return tens ? Number(tens[1] || 1) * 10 + Number(tens[2] || 0) : NaN;
}

function headingPositions(lines) {
  const headings=new Map();
  const list=[];
  let previous='';
  for(let i=0;i<lines.length;i++){
    const line=lines[i].trim();
    if(!line)continue;
    let item=candidate(line);
    // Recover publisher typos such as a missing 章, or 张 in place of 章,
    // only with a separate divider or an explicit 正文 marker.
    if(!item && line.length<54 && (divider.test(previous)||/^正文\s+/u.test(line)) &&
        /^(?:正文\s+)?第(?:[0-9零〇一二三四五六七八九十百千万两]{1,16}张?(?:[，,、：:]|\s)|章\s)/u.test(line)) {
      item={title:line};
    }
    if (item && divider.test(previous)) item.weak=false;
    if(item)list.push({...item,index:i});
    previous=line;
  }
  for(let j=0;j<list.length;j++){
    const item=list[j];
    // Nested headings in quoted stories can interrupt a long numbered run.
    // Keep them as prose only between consecutive outer anchors.
    const outer=Number(item.ordinal);
    if (outer>=100) {
      for(let k=j+2;k<=Math.min(j+8,list.length-1);k++){
        if (Number(list[k].ordinal)!==outer+1) continue;
        const middle=list.slice(j+1,k);
        if (middle.every(x=>x.ordinal && !/卷/.test(x.title) && (Number(x.ordinal)<100 || !Number.isFinite(Number(x.ordinal))))) {
          for(const child of middle) child.nested=true;
          list[k].weak=false;
        }
        break;
      }
    }
    if(item.nested)continue;
    if(item.weak){
      const n=runOrdinal(item.ordinal);
      const neighbor=[list[j-1],list[j+1]].some(other=>other?.ordinal &&
        (Math.abs(runOrdinal(other.ordinal)-n)===1 || (!Number.isFinite(Number(item.ordinal)) && !other.weak)));
      if(!neighbor)continue;
    }
    headings.set(item.index,item.title);
  }
  return headings;
}


/**
 * 段落整理（同原有导入器规则）
 */
function paragraphsFromLines(lines) {
  const paragraphs = [];
  let current = '';
  for (const line of lines) {
    const clean = line.trim();
    if (!clean) {
      if (current) paragraphs.push(current);
      current = '';
    } else if (Array.from(current).length + Array.from(clean).length > 1100) {
      if (current) paragraphs.push(current);
      current = clean;
    } else {
      current = [current, clean].filter(Boolean).join(' ');
    }
  }
  if (current) paragraphs.push(current);
  return paragraphs;
}

/**
 * 对规范化文本切章，并识别前缀重复/篇首说明
 */
// Some multi-volume downloads number every website entry, including recaps.
// Trust inner ordinals only when the entire series forms a continuous run.
function volumeHeadings(lines,headings){
  if(!lines.slice(0,20).some(line=>/biliwenku\.com|哔哩文库/u.test(line)))return;
  const updates=new Map(),skip=new Set();
  let volume='',count=0,volumes=0,first=-1;
  for(const [i,line] of lines.entries()){
    const value=line.trim();
    if(/^第[一二三四五六七八九十百零〇0-9]+卷$/u.test(value)&&divider.test(lines[i+1]?.trim()||lines[i+2]?.trim()||'')){
      volume=value;volumes++;skip.add(i);continue;
    }
    if(!headings.has(i))continue;
    if(!volume)return;
    const m=/^第\d+章\s+(\d+)\s+(.+)$/u.exec(value);
    if(m){
      if(Number(m[1])!==++count)return;
      if(first<0)first=i;
      updates.set(i,volume+' 第'+count+'章 '+m[2]);
    }else if(/^第\d+章\s*[~～]?前情提要/u.test(value)){
      updates.set(i,volume+' 前情提要');
    }else return;
  }
  if(count<3||volumes<2)return;
  for(const [i,title] of updates)headings.set(i,title);
  for(const i of skip)lines[i]='';
  for(let i=0;i<first;i++){
    if(/^(?:《[^》]+》$|作者[：:]|欢迎使用【哔哩文库】|https?:\/\/(?:www\.)?biliwenku\.com)/u.test(lines[i].trim()))lines[i]='';
  }
}

// A bracketed volume before a chapter belongs to that chapter. Move the
// boundary up so its epigraph survives, without making an empty volume,
// appending it to the preceding chapter, or rewriting the original file.
function compilationHeadings(lines,headings) {
  const positions=[...headings.keys()].sort((a,b)=>a-b);
  let next=0,part='',compilation=false;
  for (let i=0;i<lines.length;i++){
    while (positions[next]<=i) next++;
    const value=lines[i].trim();
    if(!value || value.length>96)continue;
    const first=positions[next], second=positions[next+1];
    if (partOnly.test(value)) {
      const following=first==null?null:heading.exec(lines[first].trim());
      if(!following || following[1] || second==null || !heading.test(lines[second].trim()))continue;
      let j=i+1;
      while(j<first && (!lines[j].trim() || divider.test(lines[j].trim())))j++;
      if(j!==first)continue;
      part=value;
      compilation=true;
      lines[i]='';
      continue;
    }
    const section=sectionLine.exec(value);
    if (section && volumeLabel.test(section[2]) && first!=null) {
      const title=headings.get(first);
      const chapter=title && sectionTitle(title);
      if (!chapter?.ordinal || chapter.part!==section[1]) continue;
      compilation=true;
      part='';
      headings.set(i,title+' '+section[2]);
      headings.delete(first);
      lines[first]='';
      continue;
    }
    if(!headings.has(i))continue;
    if(sectionTitle(value)){
      compilation=true;
      part='';
    } else if(part){
      const numbered=heading.exec(value);
      if(numbered && !numbered[1])headings.set(i,part+' '+value);
      else part='';
    }
  }
  return compilation;
}

export function sliceDocumentChapters(text) {
  const rawChapters = [];
  let title = '全文';
  let lines = [];

  const sourceLines=text.replace(/\r\n?/g,'\n').split('\n');
  const headings=headingPositions(sourceLines);
  volumeHeadings(sourceLines,headings);
  const compilation=compilationHeadings(sourceLines,headings);
  for (const [index,line] of sourceLines.entries()) {
    const clean=headings.get(index);
    if (clean) {
      if (lines.some(s=>divider.test(s.trim()))) {
        while (lines.length && (!lines.at(-1).trim() || divider.test(lines.at(-1).trim()))) lines.pop();
        if (!rawChapters.length && title==='全文' && lines.every(s=>!s.trim() || divider.test(s.trim()) || s.trim()==='正文')) lines=[];
      }
      const paragraphs=paragraphsFromLines(lines);
      if (paragraphs.length) {
        rawChapters.push({ title, paragraphs, text: paragraphs.join('\n') });
      }
      title = clean;
      lines = [];
    } else {
      lines.push(line);
    }
  }
  const paragraphs = paragraphsFromLines(lines);
  if (paragraphs.length) {
    rawChapters.push({ title, paragraphs, text: paragraphs.join('\n') });
  }

  if (!rawChapters.length && text.trim()) rawChapters.push({title:'全文',paragraphs:[text.trim()],text:text.trim()});
  if (compilation && rawChapters.length>1 && rawChapters[0].title==='全文') rawChapters[0].title='卷首说明';
  // 后处理：
  // 1. 若第0章为“全文”且第一章紧随其后，检查是否为篇首声明/简介（序言）
  // 2. 检测相邻同名章节且前者是后者的严格前缀（如《恐怖教室》“节选”片段重复），标记并进行前缀合并处理，保留原始证据
  const processed = [];
  for (let i = 0; i < rawChapters.length; i++) {
    const current = rawChapters[i];
    const next = rawChapters[i + 1];

    const numberOf=s=>s.match(/第(\d+)章/u)?.[1];
    if (next && numberOf(current.title) && numberOf(current.title)===numberOf(next.title) &&
        current.text.length<180 && !current.text.replace(/<!--[\s\S]*?-->/gu,'').trim()) {
      processed.push({...next,title:current.title,anomaly:'empty_repeated_heading'});
      i++;
      continue;
    }
    if (next && current.title === next.title) {
      // 检查 current.text 是否为 next.text 的前缀
      if (next.text.startsWith(current.text)) {
        // 发现前缀重复（例如网站节选说明重复了正文第一章开头）
        processed.push({
          ...next,
          anomaly: 'prefix_duplicate_merged',
          duplicate_prefix_length: Array.from(current.text).length,
          original_title: current.title
        });
        i++; // 跳过 next，因为已经合并记录了完整的 next
        continue;
      }
    }

    processed.push({
      ...current,
      anomaly: null
    });
  }

  // A scraper may append an earlier block of chapters. Only collapse equal
  // titles with equal substantive text, never chapters sharing a number alone.
  const seen=new Set();
  const fullNumbers=new Set(processed.filter(c=>c.text.length>=200).map(c=>c.title.match(/第(\d+)章/u)?.[1]).filter(Boolean));
  return processed.filter(chapter=>{
    const id=chapter.title.match(/第(\d+)章/u)?.[1];
    if (chapter.text.length<200 && fullNumbers.has(id) &&
        /^(?:<!--|电子书下载功能暂停使用|~日期:~)/u.test(chapter.text) &&
        !chapter.text.replace(/<!--[^]*?-->|电子书下载功能暂停使用！估计需要到下周完成！|~日期:~\d+月\d+日~|[|\s]/gu,'')) return false;
    if (chapter.text.length<200 || !/<!--\s*小\s*说/u.test(chapter.text)) return true;
    const fingerprint=chapter.title+'\n'+chapter.text.replace(/<!--[^]*?-->|\(翰林全文字小说|\s/gu,'');
    if (seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  });
}

/**
 * 只读预览重新切章结果
 * @param {Buffer} rawBytes - 存储在 blob 中的原始文件字节
 * @param {string} declaredCodec - 原始编码（如 gbk, utf-8）
 * @returns {Object} 预览结果包含章数、章节列表、长度分布与异常统计
 */
export function previewChapterReslicing(rawBytes, declaredCodec = 'gbk') {
  let text = '';
  let codecUsed = declaredCodec;
  try {
    text = new TextDecoder(declaredCodec, { fatal: true }).decode(rawBytes);
  } catch {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    codecUsed = 'utf-8';
  }

  const normalized = text.replace(/\r\n?/g, '\n');
  const chapters = sliceDocumentChapters(normalized);

  const previewList = chapters.map((ch, idx) => ({
    chapter_index: idx,
    title: ch.title,
    codepoint_length: Array.from(ch.text).length,
    anomaly: ch.anomaly
  }));

  const maxCodepoint = previewList.reduce((max, ch) => Math.max(max, ch.codepoint_length), 0);
  const minCodepoint = previewList.reduce((min, ch) => Math.min(min, ch.codepoint_length), Infinity);

  return {
    codec: codecUsed,
    chapter_count: chapters.length,
    max_chapter_length: maxCodepoint,
    min_chapter_length: minCodepoint,
    chapters: previewList
  };
}

/**
 * 计算旧章节坐标与新章节坐标的只读映射（精确比对文本，不猜测偏移）
 * @param {Array<{title: string, text: string}>} oldChapters 
 * @param {Array<{title: string, text: string}>} newChapters 
 * @param {Object} oldCoordinate { chapter_index, start, end, quote }
 * @returns {Object} { status: 'mapped' | 'conflict' | 'unmapped', newCoordinate: { chapter_index, start, end } | null, reason: string }
 */
export function mapChapterCoordinate(oldChapters, newChapters, oldCoordinate) {
  const { chapter_index: oldIndex, start: oldStart, end: oldEnd, quote } = oldCoordinate;
  const oldCh = oldChapters[oldIndex];
  if (!oldCh) {
    return { status: 'unmapped', newCoordinate: null, reason: 'old_chapter_not_found' };
  }

  // 1. 若旧章节完全匹配新章节的同索引内容
  const directNewCh = newChapters[oldIndex];
  if (directNewCh && directNewCh.text === oldCh.text) {
    return {
      status: 'mapped',
      newCoordinate: { chapter_index: oldIndex, start: oldStart, end: oldEnd },
      reason: 'exact_chapter_match'
    };
  }

  // 2. 依据 quote 寻找精确匹配位置
  if (quote && typeof quote === 'string' && quote.trim()) {
    const cleanQuote = quote.trim();
    const candidateMatches = [];

    for (let idx = 0; idx < newChapters.length; idx++) {
      const chText = newChapters[idx].text;
      const pos = chText.indexOf(cleanQuote);
      if (pos >= 0) {
        // 检查是否唯一匹配
        const lastPos = chText.lastIndexOf(cleanQuote);
        if (pos === lastPos) {
          const start=Array.from(chText.slice(0,pos)).length;
          candidateMatches.push({chapter_index:idx,start,end:start+Array.from(cleanQuote).length});
        } else {
          return {status:'conflict',newCoordinate:null,reason:'ambiguous_quote_matches'};
        }
      }
    }

    if (candidateMatches.length === 1) {
      return {
        status: 'mapped',
        newCoordinate: candidateMatches[0],
        reason: 'unique_quote_match'
      };
    } else if (candidateMatches.length > 1) {
      return {
        status: 'conflict',
        newCoordinate: null,
        reason: 'ambiguous_quote_matches',
        matches: candidateMatches
      };
    }
  }

  return {
    status: 'conflict',
    newCoordinate: null,
    reason: 'cannot_deterministically_map'
  };
}
