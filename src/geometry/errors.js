export class GeometryError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'GeometryError';
    this.code = code;
    this.details = details;
  }
}

export function geometryAssert(condition, code, message, details = {}) {
  if (!condition) throw new GeometryError(code, message, details);
}
