import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ROLE_LABELS } from './roles.js';

// The stock screen's buttons must match what the server enforces, or staff
// are shown forms the server refuses and approvers lose the instant move.
const ui = await readFile(new URL('../ui/stock.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../../../backend/functions/src/modules/stock/index.ts', import.meta.url), 'utf8');
const serverRoles = job => server.match(new RegExp(`${job}: \\[([^\\]]+)\\]`))[1]
  .match(/'([a-z_]+)'/g).map(code => ROLE_LABELS[code.slice(1, -1)]).sort();
// One-line getter first; otherwise up to the getter's closing brace.
const getter = name => ui.match(new RegExp(`get ${name}\\(\\) \\{[^\\r\\n]+\\}(?=\\r?\\n)|get ${name}\\(\\) \\{[\\s\\S]*?\\r?\\n  \\}`))[0];
const state = {};
const view = new Function('state', `return { action: 'request', ${getter('canWrite')}, ${getter('canApprove')} };`)(state);
const allowed = name => Object.values(ROLE_LABELS).filter(role => { state.currentUser = { role }; return view[name]; }).sort();

test('approve buttons show for exactly the server approvers', () => {
  assert.deepEqual(allowed('canApprove'), serverRoles('approve'));
});

test('every server requester except Cashier (no Stock screen) gets the House form', () => {
  assert.deepEqual(allowed('canWrite'), serverRoles('request').filter(role => role !== 'Cashier'));
});
