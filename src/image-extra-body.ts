type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export type ImageExtraBody = Record<string, JsonValue>

const RESERVED = new Set([
  'model', 'prompt', 'image', 'images', 'image_url', 'mask', 'n', 'stream', 'input', 'messages',
  '__proto__', 'constructor', 'prototype',
])

function jsonValue(value: unknown, depth: number): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || depth === 0) return false
  if (Array.isArray(value)) return value.every(item => jsonValue(item, depth - 1))
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null)
    && Object.entries(value).every(([key, item]) => !['__proto__', 'constructor', 'prototype'].includes(key) && jsonValue(item, depth - 1))
}

/** Validate the channel's JSON object before using it in a JSON or multipart request. */
export function validImageExtraBody(value: unknown): value is ImageExtraBody {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && jsonValue(value, 24)
    && Object.keys(value).every(key => /^[a-z0-9_][a-z0-9_.-]*$/i.test(key) && !RESERVED.has(key.toLowerCase()))
    && new Blob([JSON.stringify(value)]).size <= 16 * 1024
}
