export const STORY_ASSISTANT_PROTOCOL_VERSION = 'story_assistant_tools_v5';

export const STORY_ASSISTANT_TOOL_REGISTRY = Object.freeze([
  { name: 'search_source', mode: 'read', description: '在故事固定版本的原文中检索相关段落，返回章节、原文位置和可引用片段。', parameters: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', minLength: 1, maxLength: 500 }, max_results: { type: 'integer', minimum: 1, maximum: 8 } }, required: ['query'] } },
  { name: 'locate_source_text', mode: 'read', description: '按原文中的精确短语定位章节与 Unicode 字符偏移，可用于核对引用。', parameters: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', minLength: 1, maxLength: 500 }, context_chars: { type: 'integer', minimum: 0, maximum: 300 } }, required: ['text'] } },
  { name: 'read_source_chapter', mode: 'read', description: '读取故事固定原文版本的指定章节片段，start 使用 Unicode 字符偏移，length 最大 6000。', parameters: { type: 'object', additionalProperties: false, properties: { chapter_index: { type: 'integer', minimum: 0 }, start: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 6000 } }, required: ['chapter_index'] } },
  { name: 'list_source_chapters', mode: 'read', description: '查询故事固定原文版本的章节目录及章节长度。', parameters: { type: 'object', additionalProperties: false, properties: { start_index: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } } } },
  { name: 'inspect_story_state', mode: 'read', description: '按需查询当前存档中的角色、玩家、世界状态、记录、记忆或数值；只读。', parameters: { type: 'object', additionalProperties: false, properties: { section: { type: 'string', enum: ['overview','characters','records','memories','worldbook','skills','decisionCards','events','numeric_values','all'] }, query: { type: 'string', maxLength: 200 } }, required: ['section'] } },
  { name: 'generate_character_cards', mode: 'generate', description: '根据当前故事绑定的固定原文范围提出角色卡生成建议。此工具只预览来源范围并生成待确认建议，不会调用角色生成模型；用户在界面查看来源并确认后才排队。新增使用 intent=add；刷新必须提供从当前存档读取到的稳定角色 ID。', parameters: { type: 'object', additionalProperties: false, properties: {
    summary: { type: 'string', maxLength: 500 },
    intent: { type: 'string', enum: ['add','refresh'] },
    target_names: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', minLength: 1, maxLength: 120 } },
    target_character_id: { type: 'string', minLength: 1, maxLength: 160 },
    selected_chapter_indices: { type: 'array', maxItems: 24, items: { type: 'integer', minimum: 0 } },
    candidate_limit: { type: 'integer', minimum: 1, maximum: 5 },
    input_budget: { type: 'integer', minimum: 1, maximum: 100000 },
  }, required: ['intent','target_names'] } },
  { name: 'propose_archive_change', mode: 'propose', description: '为当前存档提出一项新增、修改、启停或删除建议。服务端先以当前修订执行 dry-run 校验并返回差异；此工具绝不直接写入，用户仍须在界面预览并确认。先通过 inspect_story_state 查询目标 ID 和现状。', parameters: { type: 'object', additionalProperties: false, properties: {
    summary: { type: 'string', minLength: 1, maxLength: 500 },
    command: { type: 'object', additionalProperties: false, properties: {
      id: { type: 'string', minLength: 1, maxLength: 100 },
      op: { type: 'string', enum: ['create','update','delete','enable'] },
      entity_type: { type: 'string', enum: ['decision_card','worldbook','skill','event','record','memory','schedule','message','world_profile','player_profile','location','spatial_link'] },
      entity_id: { type: 'string', minLength: 1, maxLength: 100 },
      patch: { type: 'object' },
    }, required: ['id','op','entity_type','entity_id'] }
  }, required: ['summary','command'] } }
]);

export const STORY_ASSISTANT_TOOLS = Object.freeze(STORY_ASSISTANT_TOOL_REGISTRY.map((tool) => ({
  type: 'function',
  function: { name: tool.name, description: tool.description, parameters: tool.parameters }
})));

export function validateStoryAssistantToolArguments(toolName, args) {
  const definition = STORY_ASSISTANT_TOOL_REGISTRY.find((tool) => tool.name === toolName);
  if (!definition || !['read','propose','generate'].includes(definition.mode) || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  const matchesSchema = (schema, value) => {
    if (schema.type === 'string' && typeof value !== 'string') return false;
    if (schema.type === 'integer' && !Number.isSafeInteger(value)) return false;
    if (schema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return false;
    if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
    if (schema.type === 'array') {
      if (!Array.isArray(value) || schema.minItems != null && value.length < schema.minItems || schema.maxItems != null && value.length > schema.maxItems) return false;
      return !schema.items || value.every((item) => matchesSchema(schema.items, item));
    }
    if (schema.enum && !schema.enum.includes(value)) return false;
    if (typeof value === 'string' && (schema.minLength != null && value.length < schema.minLength || schema.maxLength != null && value.length > schema.maxLength)) return false;
    if (typeof value === 'number' && (schema.minimum != null && value < schema.minimum || schema.maximum != null && value > schema.maximum)) return false;
    if (schema.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const properties = schema.properties || {};
      if (Object.keys(value).some((key) => ['__proto__','prototype','constructor'].includes(key) || schema.additionalProperties === false && !Object.hasOwn(properties, key))) return false;
      if ((schema.required || []).some((key) => !Object.hasOwn(value, key))) return false;
      return Object.entries(value).every(([key, child]) => !Object.hasOwn(properties, key) || matchesSchema(properties[key], child));
    }
    return true;
  };
  if (!matchesSchema(definition.parameters, args)) return false;
  if (definition.mode === 'generate') {
    if (args.intent === 'refresh' && (args.target_names.length !== 1 || typeof args.target_character_id !== 'string' || !args.target_character_id.trim())) return false;
    if (args.intent === 'add' && Object.hasOwn(args, 'target_character_id')) return false;
  }
  if (definition.mode === 'propose') {
    const command = args.command;
    if (!command || ['delete'].includes(command.op) && command.patch != null && Object.keys(command.patch).length > 0) return false;
    if (['create','update','enable'].includes(command.op) && !command.patch) return false;
    const forbidden = (value, depth = 0) => {
      if (depth > 16) return true;
      if (Array.isArray(value)) return value.some((item) => forbidden(item, depth + 1));
      if (value && typeof value === 'object') return Object.entries(value).some(([key, item]) => ['__proto__','prototype','constructor'].includes(key) || forbidden(item, depth + 1));
      return value !== null && !['string','number','boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value);
    };
    if (forbidden(command.patch || {})) return false;
  }
  return true;
}
