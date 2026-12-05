const test = require('node:test');
const assert = require('node:assert/strict');
const { planUndoRelease } = require('../lib/modules/sales/release-table');

const round = (id, owedMinor, data = {}) => ({ id, owedMinor, data: { tabId: 'old', orderReference: 'ORD-M-1', tableNumber: 'M',
  customerId: 'walk-in', status: 'completed', tableRelease: { releaseId: 'r' }, ...data } });
const next = (id, owedMinor, data = {}) => round(id, owedMinor, { tabId: 'new', orderReference: 'ORD-M-2', tableRelease: undefined, ...data });

test('undo puts the released rounds back and files the newer round under the released tab (table M, 5 Dec)', () => {
  const plan = planUndoRelease([round('a', 3000000), round('b', 157000)], [next('c', 100000), next('paid', 0)]);
  assert.deepEqual(plan.restore, ['a', 'b']);
  assert.deepEqual(plan.move, ['c'], 'a paid round stays where it is');
  assert.equal(plan.tabId, 'old'); assert.equal(plan.orderReference, 'ORD-M-1'); assert.equal(plan.fromTabId, 'new');
  assert.equal(plan.owedMinor, 3257000);
});

test('undo is refused for another customer, a split table, a paid bill, or a checkout in progress', () => {
  assert.match(planUndoRelease([round('a', 100)], [next('c', 100, { customerId: 'someone' })]).error, /another customer/);
  assert.match(planUndoRelease([round('a', 100)], [next('c', 100), next('d', 100, { tabId: 'third' })]).error, /more than one unpaid/);
  assert.match(planUndoRelease([round('a', 0)], []).error, /already paid/);
  assert.match(planUndoRelease([round('a', 100, { tableRelease: undefined })], []).error, /not released/);
  const paying = { toMillis: () => 2000 };
  assert.match(planUndoRelease([round('a', 100)], [next('c', 100, { checkoutExpiresAt: paying })], 1000).error, /being paid/);
});

test('with nobody new at the table, undo only lifts the release', () => {
  const plan = planUndoRelease([round('a', 100), round('v', 100, { status: 'VOIDED' })], []);
  assert.deepEqual(plan.restore, ['a']); assert.deepEqual(plan.move, []); assert.equal(plan.fromTabId, null);
});
