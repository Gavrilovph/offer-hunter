import { readFileSync } from 'node:fs';

// Minimal JSON Schema subset validator (no dependencies).
// Supported keywords: type, enum, const, required, properties, additionalProperties (boolean),
// items, minItems, maxItems, minLength, minimum, maximum, pattern, format: date-time,
// $ref to #/$defs/* or to another schema by name ("vacancy" -> schemas/vacancy.schema.json).

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const typeMatches = (v, t) => t === typeOf(v) || (t === 'number' && typeof v === 'number');

export function validate(schema, value, root = schema, path = '$') {
  const errors = [];
  const err = message => errors.push({ path, message });

  if (schema.$ref) {
    if (!schema.$ref.startsWith('#/$defs/')) { const other = loadSchema(schema.$ref); return validate(other, value, other, path); }
    return validate(root.$defs[schema.$ref.replace('#/$defs/', '')], value, root, path);
  }
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some(t => typeMatches(value, t))) { err(`expected ${types.join('|')}, got ${typeOf(value)}`); return errors; }
  }
  if (schema.const !== undefined && value !== schema.const) err(`must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) err(`must be one of ${schema.enum.join(', ')}`);

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) err(`shorter than ${schema.minLength}`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) err(`does not match ${schema.pattern}`);
    if (schema.format === 'date-time' && (!ISO_DATE_TIME.test(value) || isNaN(Date.parse(value)))) err('not an ISO-8601 date-time');
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) err('must be finite');
    if (schema.minimum !== undefined && value < schema.minimum) err(`less than ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) err(`greater than ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) err(`fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) err(`more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => errors.push(...validate(schema.items, item, root, `${path}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) err(`missing required "${key}"`);
    const props = schema.properties || {};
    for (const [key, v] of Object.entries(value)) {
      if (Object.hasOwn(props, key)) errors.push(...validate(props[key], v, root, `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push({ path: `${path}.${key}`, message: 'unexpected property' });
    }
  }
  return errors;
}

const cache = new Map();
export function loadSchema(name) {
  if (!cache.has(name)) cache.set(name, JSON.parse(readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), 'utf8')));
  return cache.get(name);
}

export class ValidationError extends Error {
  constructor(name, errors) {
    super(`${name}: ${errors.length} validation error(s): ` + errors.slice(0, 5).map(e => `${e.path} ${e.message}`).join('; '));
    this.name = 'ValidationError';
    this.errors = errors;
  }
}

export function assertValid(name, value) {
  const errors = validate(loadSchema(name), value);
  if (errors.length) throw new ValidationError(name, errors);
  return value;
}
