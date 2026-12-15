const TEMPORARY_FIELDS = new Set(['behavior','expression','expressionKey','psychology','pose','holdingItem','effects','scheduleExceptions','location']);
const VARIABLE_FIELDS = new Set(['hairStyle','clothing','attitude','relationship','intimacy','socialIdentity','residentLocation','sceneActivity']);
const CLOTHING = new Set(['underwear','underpants','top','bottom','outerwear','socks','shoes','other']);

const FIXED_FIELDS = new Set(['name','gender','role','description','background','age','mbti','personalityKeywords','identityKeywords','hairColor','appearance','body']);

function sameJsonValue(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]));
}

function adaptNestedVariable(change) {
  const temporary = change.temporary;
  const nested = temporary.variable;
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return;
  const keys = Object.keys(nested);
  if (keys.some((key) => !VARIABLE_FIELDS.has(key))) return;

  const hasOuterVariable = Object.hasOwn(change, 'variable');
  const outer = change.variable;
  if (hasOuterVariable && (!outer || typeof outer !== 'object' || Array.isArray(outer))) return;
  if (hasOuterVariable && keys.some((key) => Object.hasOwn(outer, key) && !sameJsonValue(outer[key], nested[key]))) return;

  const variable = hasOuterVariable ? outer : (change.variable = {});
  for (const key of keys) {
    if (!Object.hasOwn(variable, key)) variable[key] = nested[key];
  }
  delete temporary.variable;
}

export function normalizeClothes(clothing) {
  if (!clothing || typeof clothing !== 'object' || Array.isArray(clothing)) return clothing;
  return Object.fromEntries(Object.entries(clothing).map(([key, value]) => {
    const removed = value === null || (typeof value === 'string' && /^(?:无|没有|未穿戴|未佩戴|未穿|未戴|已脱下|已取下|已摘下)?$/u.test(value.trim()));
    return [key, CLOTHING.has(key) && removed ? '' : value];
  }));
}

/** Adapt the reference profile response into the unchanged grouped card schema. */
export function normalizeTurnState(output, {runtime = false} = {}) {
  let result=structuredClone(output);
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (result.turn && typeof result.turn === 'object' && !result.narrative) result = result.turn;
  if (result.output && typeof result.output === 'object' && !result.narrative) result = result.output;
  if (result.sceneProgression && typeof result.sceneProgression === 'object' && !Array.isArray(result.sceneProgression)) {
    for (const key of ['elapsedMinutes', 'possibilityToggles', 'world', 'player', 'npcChanges', 'characterChanges', 'replies', 'spatialChanges', 'eventChanges', 'sourceProgression']) {
      if (result[key] === undefined && result.sceneProgression[key] !== undefined) {
        result[key] = result.sceneProgression[key];
        delete result.sceneProgression[key];
      }
    }
  }
  if(runtime&&result.player?.clothing)result.player.clothing=normalizeClothes(result.player.clothing);
  if (!Array.isArray(result.characterChanges)) return result;
  result.characterChanges=result.characterChanges.map((change)=>{
    if (!change || typeof change !== 'object' || Array.isArray(change)) return change;
    for (const key of ['temporary','variable','profile']) if (change[key]!=null && ( typeof change[key]!=='object' || Array.isArray(change[key]))) delete change[key];
    if(!change.id && change.character_id)change.id=change.character_id;
    const profile=change.profile;
    if (profile && typeof profile === 'object' && !Array.isArray(profile)) {
      const remainder={};
      for (const [key,value] of Object.entries(profile)) {
        if(key==='present'){if(change.present===undefined)change.present=value;}
        else if(TEMPORARY_FIELDS.has(key)){change.temporary||={};if(!Object.hasOwn(change.temporary,key))change.temporary[key]=value;}
        else if(VARIABLE_FIELDS.has(key)){change.variable||={};if(!Object.hasOwn(change.variable,key))change.variable[key]=value;}
        else if(key==='relationshipDelta'&&!change.relationshipDelta)change.relationshipDelta=value;
        else if(key==='intimacyDelta'){if(!Object.hasOwn(change,'intimacyDelta'))change.intimacyDelta=value;else if(change.intimacyDelta!==value)remainder[key]=value;}
        else if(key==='memories'&&!change.memoryAdditions)change.memoryAdditions=value;
        else if(FIXED_FIELDS.has(key)){/* fixed profile fields are read-only */}
        else remainder[key]=value;
      }
      if(Object.keys(remainder).length)change.profile=remainder;else delete change.profile;
    }
    if (change.temporary && typeof change.temporary === 'object' && !Array.isArray(change.temporary)) {
      adaptNestedVariable(change);
      if (runtime && change.temporary.holdingItem === null) change.temporary.holdingItem = '';
      if (Object.hasOwn(change.temporary, 'present')) {
        if (typeof change.temporary.present === 'boolean' && change.present === undefined) change.present = change.temporary.present;
        delete change.temporary.present;
      }
      if (Object.hasOwn(change.temporary, 'attitude')) {
        change.variable ||= {};
        if (!change.variable.attitude && typeof change.temporary.attitude === 'string' && change.temporary.attitude.trim()) {
          change.variable.attitude = change.temporary.attitude.trim();
        }
        delete change.temporary.attitude;
      }
      if (typeof change.temporary.pose === 'string') {
        const poseText = change.temporary.pose.trim();
        change.temporary.pose = poseText ? {upper:poseText} : {};
      }
    }
    if (Object.hasOwn(change, 'attitude')) {
      change.variable ||= {};
      if (!change.variable.attitude && typeof change.attitude === 'string' && change.attitude.trim()) {
        change.variable.attitude = change.attitude.trim();
      }
      delete change.attitude;
    }
    if (change.variable && typeof change.variable === 'object' && !Array.isArray(change.variable)) {
      if (Object.hasOwn(change.variable, 'present')) delete change.variable.present;
    }
    if(runtime&&change.variable?.clothing)change.variable.clothing=normalizeClothes(change.variable.clothing);
    return change;
  });

  return result;
}
