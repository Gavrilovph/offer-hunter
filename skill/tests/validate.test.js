import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, assertValid, ValidationError } from '../scripts/validate.js';

const schema = {
  type: 'object',
  required: ['a'],
  additionalProperties: false,
  properties: {
    a: { type: 'string', minLength: 1 },
    n: { type: ['integer', 'null'], minimum: 1 },
    e: { enum: ['x', 'y'] },
    d: { type: 'string', format: 'date-time' },
    list: { type: 'array', items: { $ref: '#/$defs/item' } },
  },
  $defs: { item: { type: 'object', required: ['k'] } },
};

test('valid object has no errors', () => {
  assert.deepEqual(validate(schema, { a: 'ok', n: null, e: 'x', d: '2026-12-10T06:00:00Z', list: [{ k: 1 }] }), []);
});

test('reports each violation with a path', () => {
  const errs = validate(schema, { n: 0, e: 'z', d: 'tomorrow', list: [{}], extra: 1 });
  const paths = errs.map(e => e.path);
  for (const p of ['$', '$.n', '$.e', '$.d', '$.list[0]', '$.extra']) assert.ok(paths.includes(p), p);
});

test('profile schema rejects wrong types', () => {
  assert.throws(() => assertValid('profile', { schema_version: 1, keywords: 'not-an-array' }), ValidationError);
  assert.doesNotThrow(() => assertValid('profile', { schema_version: 1, keywords: ['a'], salary_floor: 300000, salary_currency: 'RUB' }));
});
