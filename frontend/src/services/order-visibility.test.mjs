import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mergeTabRounds, saleAsOrder, handledBy } from './customer-orders.js';
import { isNonBillableAdjustment } from './checkout-rounds.js';
import { readWithDeadline } from './read-deadline.js';

const source = (await readFile(new URL('../ui/orders.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const start = source.indexOf('  async loadPosOrders(');
const body = source.slice(start, source.indexOf('\n  /** Everything the board', start))
  .replace('async loadPosOrders(', 'async function loadPosOrders(');
const make = (db, network = {}) => new Function('db', 'mergeTabRounds', 'saleAsOrder', 'handledBy', 'pullOpenOrders', 'pullSales', 'pullStaff', 'DEVICE_ID', 'isNonBillableAdjustment', 'readWithDeadline', `${body};return loadPosOrders;`)(db, mergeTabRounds, saleAsOrder, handledBy, network.pullOpenOrders, network.pullSales, async () => {}, 'device', isNonBillableAdjustment, network.deadline || readWithDeadline);

test('a stalled shared snapshot cannot keep a settled invoice unpaid, and the next refresh retries', async () => {
  let snapshots = 0;
  let pulls = 0;
  let ledger = [{ sale_id: 'bill', method: 'CREDIT', amount: 1550 }];
  const sale = { id: 'bill', sale_uuid: 'bill-key', status: 'COMPLETED', grand_total: 1550 };
  const read = make({ transaction: async () => [[sale], [], ledger, [], [], [], [], []] }, {
    pullOpenOrders: () => ++snapshots === 1 ? new Promise(() => {}) : Promise.resolve([]),
    deadline: fn => readWithDeadline(fn, 5),
    pullSales: async () => {
      pulls++;
      ledger = [{ sale_id: 'bill', method: 'CREDIT', amount: 1550, settled_at: '2026-12-05T17:51:14Z' },
        { sale_id: 'bill', method: 'MPESA', amount: 1550, reference: 'TESTCODE01' }];
      return 1;
    },
  });
  const view = { posOrders: [] };
  await read.call(view, { refresh: false });
  assert.equal(view.posOrders[0].paymentStatus, 'unpaid');
  await read.call(view);
  assert.equal(pulls, 1);
  assert.equal(view.posOrders[0].paymentStatus, 'paid');
  assert.match(view.syncWarning, /Running tables from other tills could not refresh/);
  assert.equal(view.serverPull, null);
  await read.call(view);
  assert.equal(snapshots, 2);
  assert.equal(view.syncWarning, '');
});

test('a shared snapshot handed over to sales cannot fall between the two cloud reads', async () => {
  const calls = [];
  let canonical = [];
  let local = [];
  const read = make({ transaction: async () => [local, [], [], [], [], [], [], []] }, {
    pullOpenOrders: async () => {
      calls.push('snapshots');
      // The publisher has removed its snapshot only after committing the sale.
      canonical = [{ id: 'handoff', status: 'COMPLETED', grand_total: 100 }];
      return [];
    },
    pullSales: async () => { calls.push('sales'); local = canonical; return local.length; },
  });
  const view = { posOrders: [] };
  await read.call(view);
  assert.deepEqual(calls, ['snapshots', 'sales']);
  assert.equal(view.posOrders[0].id, 'handoff');
});

test('overlapping refreshes share one server read, and later reads fetch only recent and unpaid sales', async () => {
  const pulls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const unpaid = { id: 'tab', status: 'PENDING_PAYMENT', grand_total: 50, sale_uuid: 'round-1', tab_id: null };
  const read = make({ transaction: async () => [[unpaid], [], [], [], [], [], [], []] }, {
    pullOpenOrders: async () => [],
    pullSales: async (since, uuids) => { pulls.push([since, uuids]); await gate; return 1; },
  });
  const view = { posOrders: [] };
  const first = read.call(view), second = read.call(view);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(pulls, [[undefined, undefined]]);
  await read.call(view);
  assert.equal(pulls.length, 3);
  assert.ok(Date.parse(pulls[1][0]) > Date.now() - 20 * 60_000, 'recent window only');
  assert.deepEqual(pulls[2], [undefined, ['round-1']]);
});

test('an IndexedDB refresh failure keeps the last displayed order instead of clearing the floor', async () => {
  const saved = [{ id: 'table-20', ref: 'ORD-20' }];
  const view = { posOrders: saved };
  await make({ transaction: async () => { throw new Error('interrupted read'); } }).call(view, { refresh: false });
  assert.equal(view.posOrders, saved);
  assert.match(view.syncWarning, /Keeping the last displayed orders/);
});

test('a late older snapshot cannot overwrite a newer order snapshot', async () => {
  const pending = [];
  const db = { transaction: () => new Promise(resolve => pending.push(resolve)) };
  const read = make(db);
  const view = { posOrders: [] };
  const older = read.call(view, { refresh: false });
  const newer = read.call(view, { refresh: false });
  const snapshot = id => [[{ id, status: 'COMPLETED', grand_total: 1 }], [], [], [], [], [], [], []];
  pending[1](snapshot('new-order'));
  await newer;
  pending[0](snapshot('old-order'));
  await older;
  assert.equal(view.posOrders[0].id, 'new-order');
});

test('seed migration refuses to erase a till even when its saved sales are synchronized', async () => {
  const index = (await readFile(new URL('../db/index.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const code = index.slice(index.indexOf('async function wipeAllTables('), index.indexOf('// Seed the DB'));
  let cleared = false;
  const db = { sales: { count: async () => 1 }, tables: [{ clear: async () => { cleared = true; } }] };
  const wipe = new Function('db', 'hasUnsyncedSales', `${code};return wipeAllTables;`)(db, async () => false);
  assert.equal(await wipe('upgrade'), false);
  assert.equal(cleared, false);
});
