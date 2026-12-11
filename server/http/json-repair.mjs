export function repairJsonBrackets(input) {
  let inString = false;
  let escape = false;
  const stack = [];
  const chars = [];

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escape) {
      chars.push(ch);
      escape = false;
      continue;
    }
    if (ch === '\\') {
      chars.push(ch);
      escape = true;
      continue;
    }
    if (ch === '"') {
      chars.push(ch);
      inString = !inString;
      continue;
    }
    if (inString) {
      chars.push(ch);
      continue;
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      chars.push(ch);
    } else if (ch === '}' || ch === ']') {
      if (stack.length === 0) continue;
      const expected = stack[stack.length - 1];
      if (ch === expected) {
        stack.pop();
        chars.push(ch);
      } else if (expected === ']' && ch === '}') {
        let nextNonWs = '';
        for (let j = i + 1; j < input.length; j++) {
          if (!/\s/.test(input[j])) { nextNonWs = input[j]; break; }
        }
        if (nextNonWs === ']' || nextNonWs === '}') {
          continue;
        } else {
          stack.pop();
          chars.push(']');
          i--;
        }
      } else if (expected === '}' && ch === ']') {
        let nextNonWs = '';
        for (let j = i + 1; j < input.length; j++) {
          if (!/\s/.test(input[j])) { nextNonWs = input[j]; break; }
        }
        if (nextNonWs === '}' || nextNonWs === ']') {
          continue;
        } else {
          stack.pop();
          chars.push('}');
          i--;
        }
      }
    } else {
      chars.push(ch);
    }
  }

  while (stack.length > 0) {
    chars.push(stack.pop());
  }

  return chars.join('');
}

export function cleanJsonString(text) {
  let value = String(text || '').trim();
  value = value.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) value = fenced[1].trim();
  return value;
}

export function sanitizeAndParseJson(rawText) {
  const value = cleanJsonString(rawText);
  try { return JSON.parse(value); } catch {}

  const sanitize = (s) => s.replace(/,\s*\{\s*"([^"]+)":/g, ',"$1":').replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(sanitize(value)); } catch {}
  try { return JSON.parse(repairJsonBrackets(sanitize(value))); } catch {}

  const startObj = value.indexOf('{');
  const endObj = value.lastIndexOf('}');
  if (startObj >= 0 && endObj > startObj) {
    const sub = value.slice(startObj, endObj + 1);
    try { return JSON.parse(sub); } catch {}
    try { return JSON.parse(sanitize(sub)); } catch {}
    try { return JSON.parse(repairJsonBrackets(sanitize(sub))); } catch {}
  }

  return null;
}
