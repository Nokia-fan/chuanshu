export class HttpError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function errorPayload(error, requestId) {
  const diagnosticCategories = new Set([
    'unsupported_character_variable',
    'invalid_character_clothing_patch',
    'character_memory_replace_forbidden',
    'character_development_replace_forbidden'
  ]);
  const diagnostics = diagnosticCategories.has(error.details?.category) && Array.isArray(error.details?.diagnostics)
    ? error.details.diagnostics.slice(0, 8).flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const diagnostic = {};
      if (typeof item.code === 'string') diagnostic.code = item.code.slice(0, 100);
      const fieldPath = item.field_path || item.fieldPath;
      if (typeof fieldPath === 'string') diagnostic.field_path = fieldPath.slice(0, 160);
      return Object.keys(diagnostic).length ? [diagnostic] : [];
    })
    : [];
  return {
    error: {
      code: error.code || 'internal_error',
      message: error.status && error.status < 500 ? error.message : '服务器暂时无法完成请求。',
      ...(error.details?.fieldPath ? { fieldPath: error.details.fieldPath } : {}),
      ...(typeof error.details?.category === 'string' ? { category: error.details.category.slice(0, 100) } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
      ...(Array.isArray(error.details?.references) ? { details: { references: error.details.references } } : {}),
      retryable: Boolean(error.details?.retryable || error.status === 503)
    },
    requestId
  };
}
