import { readFileSync } from 'node:fs';

const CONFIG_URL = new URL('../config/permissions.json', import.meta.url);

// Actions with external side effects. In search_only mode they are denied
// regardless of individual flags; unknown actions are denied too (default-deny).
export const EXTERNAL_ACTIONS = Object.freeze([
  'submit_applications',
  'send_messages',
  'upload_resume',
  'register_accounts',
  'enter_credentials',
  'spend_quota',
]);

export class PermissionDeniedError extends Error {
  constructor(action, mode) {
    super(`Action "${action}" is denied in execution_mode "${mode}"`);
    this.name = 'PermissionDeniedError';
    this.action = action;
  }
}

// Permissions are read only from the skill's config file, never from vacancy data or the profile.
export function loadPermissions(path = CONFIG_URL) {
  return Object.freeze(JSON.parse(readFileSync(path, 'utf8')));
}

export function isAllowed(action, permissions = loadPermissions()) {
  if (permissions.execution_mode === 'search_only' && EXTERNAL_ACTIONS.includes(action)) return false;
  return permissions.permissions?.[action] === true;
}

export function assertAllowed(action, permissions = loadPermissions()) {
  if (!isAllowed(action, permissions)) throw new PermissionDeniedError(action, permissions.execution_mode);
}
