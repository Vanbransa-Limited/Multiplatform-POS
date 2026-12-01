import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { canViewTab } from '../navigation.js';
import { ROLE_LABELS } from './roles.js';

const store = new Map();
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, String(value)),
};
const source = await readFile(new URL('../ui/inventory.js', import.meta.url), 'utf8');
const getters = ['canEditCatalogue', 'canApproveCounts', 'canFlagProducts']
  .map(name => source.match(new RegExp(`get ${name}\\(\\) \\{[^}]+\\}`))[0]).join(',\n');
const state = {};
const view = new Function('state', 'canViewTab', `return { ${getters} };`)(state, canViewTab);

test('granting Menu Admin access enables all menu actions for any role', () => {
  for (const [code, role] of Object.entries(ROLE_LABELS)) {
    store.set('pos_module_access', JSON.stringify({ inventory: [code] }));
    state.currentUser = { role };
    for (const name of ['canEditCatalogue', 'canApproveCounts', 'canFlagProducts']) assert.equal(view[name], true, `${role}: ${name}`);
  }
});

test('revocation hides menu editing controls; owner always retains access', () => {
  store.set('pos_module_access', JSON.stringify({ inventory: [] }));
  for (const role of Object.values(ROLE_LABELS)) {
    state.currentUser = { role };
    for (const name of ['canEditCatalogue', 'canApproveCounts', 'canFlagProducts']) assert.equal(view[name], role === 'Owner', `${role}: ${name}`);
  }
  state.currentUser = null;
  assert.equal(view.canEditCatalogue, false);
});

test('the default Menu Admin roles can edit without a saved override', () => {
  store.clear();
  for (const role of Object.values(ROLE_LABELS)) {
    state.currentUser = { role };
    assert.equal(view.canEditCatalogue, ['Owner', 'Manager', 'Supervisor', 'Store Manager'].includes(role), role);
  }
});
