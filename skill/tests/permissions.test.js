import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXTERNAL_ACTIONS, isAllowed, assertAllowed, loadPermissions, PermissionDeniedError } from '../scripts/permissions.js';

test('shipped config is search_only', () => {
  assert.equal(loadPermissions().execution_mode, 'search_only');
});

test('read-only actions are allowed', () => {
  for (const a of ['search', 'read_vacancies', 'generate_drafts']) assert.equal(isAllowed(a), true, a);
});

test('every external action is denied by the shipped config', () => {
  for (const a of EXTERNAL_ACTIONS) {
    assert.equal(isAllowed(a), false, a);
    assert.throws(() => assertAllowed(a), PermissionDeniedError);
  }
});

test('search_only denies external actions even if a flag is flipped to true', () => {
  const tampered = { execution_mode: 'search_only', permissions: Object.fromEntries(EXTERNAL_ACTIONS.map(a => [a, true])) };
  for (const a of EXTERNAL_ACTIONS) assert.equal(isAllowed(a, tampered), false, a);
});

test('unknown actions are denied (default-deny)', () => {
  assert.equal(isAllowed('click_apply_button'), false);
  assert.equal(isAllowed('send_resume_to_bot'), false);
});
