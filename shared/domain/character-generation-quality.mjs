const CHINESE_DIGITS = Object.freeze({ 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });

function parseChineseInteger(value) {
  if (/^\d+$/u.test(value)) return Number(value);
  if (!/^[零〇一二两三四五六七八九十百]+$/u.test(value)) return NaN;
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of value) {
    if (Object.hasOwn(CHINESE_DIGITS, char)) digit = CHINESE_DIGITS[char];
    else if (char === '十') {
      section += (digit || 1) * 10;
      digit = 0;
    } else if (char === '百') {
      section += (digit || 1) * 100;
      digit = 0;
    }
  }
  total += section + digit;
  return total;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Find an explicitly stated age in the first source clause that introduces this character.
 * Only direct/current-age constructions are accepted; past ages and nearby third-person ages
 * are deliberately left for a cited, reasoned inference instead of being copied as facts.
 */
export function findExplicitCharacterAge(ranges, characterName, knownNames = []) {
  const name = typeof characterName === 'string' ? characterName.trim() : '';
  if (!name || !Array.isArray(ranges)) return null;
  const names = [...new Set([name, ...knownNames].filter((item) => typeof item === 'string' && item.trim()))];
  const sortedRanges = ranges.map((range, index) => ({ range, index }))
    .sort((left, right) => Number(left.range.chapter_index || 0) - Number(right.range.chapter_index || 0)
      || Number(left.range.start || 0) - Number(right.range.start || 0));
  const namePattern = new RegExp(escapeRegExp(name), 'gu');
  const number = '(?<age>\\d{1,3}|[零〇一二两三四五六七八九十百]{1,4})';
  const suffix = '(?<unit>周岁|岁)(?<approxSuffix>左右|上下)?';
  const afterName = new RegExp(`${escapeRegExp(name)}(?<middle>今年|现年|年仅|年龄(?:是|为)?|年方)?(?<approx>约|大约|将近)?${number}${suffix}`, 'gu');
  const beforeName = new RegExp(`(?<approx>约|大约|将近|年方|年仅)?${number}${suffix}的${escapeRegExp(name)}`, 'gu');
  for (const { range, index: rangeIndex } of sortedRanges) {
    const chars = Array.from(range.text || '');
    const text = chars.join('');
    let baseOffset = 0;
    for (const clause of text.split(/(?<=[，,。；;！？!?\n：:])/u)) {
      const clauseChars = Array.from(clause);
      const clauseStart = baseOffset;
      baseOffset += clauseChars.length;
      if (!clause.trim()) continue;
      namePattern.lastIndex = 0;
      const nameMatches = [...clause.matchAll(namePattern)];
      if (!nameMatches.length) continue;
      // Only the character's first mention can establish the initial-age fact.
      const firstNameCodePoint = Array.from(clause.slice(0, nameMatches[0].index)).length;
      afterName.lastIndex = 0;
      beforeName.lastIndex = 0;
      const afterNameMatches = [...clause.matchAll(afterName)];
      const beforeNameMatches = [...clause.matchAll(beforeName)];
      const ageRows = [
        ...afterNameMatches.map((row) => ({ row, startUtf16: row.index, endUtf16: row.index + row[0].length, direction: 'after' })),
        ...beforeNameMatches.map((row) => ({ row, startUtf16: row.index, endUtf16: row.index + row[0].length, direction: 'before' }))
      ].filter(({ row }) => {
        const age = parseChineseInteger(row.groups.age);
        return Number.isInteger(age) && age >= 0 && age <= 120;
      });
      const firstNameMatch = nameMatches[0];
      const ageMatch = ageRows.find(({ startUtf16, endUtf16 }) => firstNameMatch.index >= startUtf16 && firstNameMatch.index < endUtf16);
      if (!ageMatch) return null;
      const age = parseChineseInteger(ageMatch.row.groups.age);
      const approximate = ['约', '大约', '将近'].includes(ageMatch.row.groups.approx) || Boolean(ageMatch.row.groups.approxSuffix);
      const ageStart = Array.from(clause.slice(0, ageMatch.startUtf16)).length;
      const ageEnd = Array.from(clause.slice(0, ageMatch.endUtf16)).length;
      const quoteStart = Math.min(firstNameCodePoint, ageStart);
      const quoteEnd = Math.max(firstNameCodePoint + Array.from(name).length, ageEnd);
      const before = clauseChars.slice(Math.max(0, quoteStart - 8), quoteStart).join('');
      const after = clauseChars.slice(quoteEnd, Math.min(clauseChars.length, quoteEnd + 8)).join('');
      // Exclude constructions such as “五岁时” and “十年前二十岁”, which describe past age.
      if (/(?:十年|多年|当年|那年|曾经|回忆|想起|记得|小时候|过去)[^，。；;！？!?：:]{0,8}$/u.test(before)
        || /^(?:时|时的|那时|时候|那会儿)/u.test(after)) return null;
      // If another known character appears in the same clause, the relation is not unique.
      const otherNames = names.filter((item) => item.trim() !== name);
      if (otherNames.some((item) => clause.includes(item))) return null;
      return {
        value: `${approximate ? '约' : ''}${age}岁`,
        approximate,
        range,
        source_id: `S${rangeIndex + 1}`,
        offset: clauseStart + quoteStart,
        quote: chars.slice(clauseStart + quoteStart, clauseStart + quoteEnd).join('')
      };
    }
  }
  return null;
}
