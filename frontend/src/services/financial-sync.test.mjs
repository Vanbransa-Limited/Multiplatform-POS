import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readSaleChildren, readSalesSince, readSaleQuery } from './sale-history.js';
import { mergeTabLines } from './tabs.js';
import { saleAsOrder } from './customer-orders.js';
import { isReceivable } from './takings.js';

const source = (await readFile(new URL('./catalogue.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const body = source.slice(source.indexOf('export async function pullSales('), source.indexOf('/**\n * Refreshes who this business'))
  .replace('export async function', 'async function')
  .replace("const { getFirebase } = await import('./firebase.js');", 'const { getFirebase } = dependencies;')
  // The tenant now comes from the signed-in claim rather than a build-time
  // constant, so the harness supplies it the same way it supplies the rest.
  .replace('const tenantId = await activeTenantId();', 'const tenantId = dependencies.TENANT_ID;')
  .replace("const { readSaleChildren, readSalesSince, readSaleQuery } = await import('./sale-history.js');", 'const { readSaleChildren, readSalesSince, readSaleQuery } = dependencies;')
  .replace("const { db } = await import('../db/schema');", 'const { db } = dependencies;');
// This harness rewrites pullSales' source, so a rename in catalogue.js silently
// leaves a real import in the extracted body and the failure surfaces as a
// baffling assertion about item detail. Fail on the actual cause instead.
for (const leftover of ["await import('./firebase.js')", 'await activeTenantId()', "await import('../db/schema')"]) {
  assert.ok(!body.includes(leftover), `financial-sync harness is stale: "${leftover}" was not substituted. Update the replacements to match catalogue.js.`);
}
const makePull = new Function('dependencies', body + '; return pullSales;');
function table(initial = []) {
  const rows = new Map(initial.map(row => [row.id, row]));
  return { rows, toArray: async () => [...rows.values()],
    bulkPut: async values => values.forEach(row => rows.set(row.id, row)),
    update: async (id, value) => rows.set(id, { ...rows.get(id), ...value }),
    where: field => ({
      equals: value => ({ toArray: async () => [...rows.values()].filter(row => row[field] === value) }),
      anyOf: values => ({ toArray: async () => [...rows.values()].filter(row => values.includes(row[field])) }),
    }) };
}
function setup(local = false) {
  const records = {
    sales: [{ id: 'server', tenantId: 'tenant', idempotencyKey: 'uuid', soldAt: '2026-09-09T12:00:00Z', totalMinor: 10000, status: 'completed' }],
    payments: [{ id: 'credit', saleId: 'server', method: 'credit', amountMinor: 10000 }],
    sale_lines: [{ id: 'line', saleId: 'server', productName: 'Tea', qty: 2, lineTotalMinor: 10000 }],
  };
  const db = { sales: table(local ? [{ id: 'local', sale_uuid: 'uuid' }] : []), payments: table(local ? [{ id: 'local-credit', sale_id: 'local', method: 'PROFORMA', amount: 100 }] : []), sale_lines: table(), tabs: table() };
  db.transaction = async (_mode, _tables, run) => run();
  const fb = { firestore: { collection: (_, name) => name, where: (field, op, value) => ({ field, op, value }), query: (name, ...constraints) => ({ name, constraints }),
    getDocsFromServer: async ({ name, constraints }) => ({ docs: records[name]
      .filter(row => constraints.every(c => {
        if (c.field === 'tenantId') return true;
        const value = row[c.field];
        if (c.op === 'in') return c.value.includes(value);
        if (c.op === '==') return value === c.value;
        if (typeof value !== typeof c.value || value == null) return false;
        return c.op === '>=' ? value >= c.value : value <= c.value;
      }))
      .map(row => ({ id: row.id, data: () => row })) }) } };
  return { db, records, pull: makePull({ db, TENANT_ID: 'tenant', getFirebase: async () => fb, readSaleChildren, readSalesSince, readSaleQuery }) };
}
test('owner refresh keeps remote payment settlement current and imports item detail once', async () => {
  const { db, records, pull } = setup();
  await pull('2026-09-09');
  assert.equal(db.sale_lines.rows.get('line').product_name, 'Tea');
  records.payments[0].settledAt = '2026-09-09T13:00:00Z';
  records.payments.push({ id: 'settlement', saleId: 'server', source: 'sale_settlement', method: 'cash', amountMinor: 10000 });
  await pull('2026-09-09');
  await pull('2026-09-09');
  assert.equal(db.sales.rows.size, 1);
  assert.equal(db.sale_lines.rows.size, 1);
  assert.equal(db.payments.rows.size, 2);
  assert.ok(db.payments.rows.get('credit').settled_at);
  assert.equal(db.payments.rows.get('settlement').amount, 100);
});
test('selling device refresh preserves local ids without duplicating tender', async () => {
  const { db, records, pull } = setup(true);
  await pull('2026-09-09');
  records.payments[0].settledAt = '2026-09-09T13:00:00Z';
  records.payments.push({ id: 'settlement', saleId: 'server', source: 'sale_settlement', method: 'cash', amountMinor: 10000 });
  await pull('2026-09-09');
  assert.equal(db.sales.rows.size, 1);
  assert.equal(db.payments.rows.size, 2);
  assert.ok(db.payments.rows.get('local-credit').settled_at);
  assert.equal(db.payments.rows.get('settlement').sale_id, 'local');
});

test('a missing local item list recovers from its canonical sale without another sale or tender', async () => {
  const { db, pull } = setup(true);
  await pull(undefined, ['uuid']);
  await pull(undefined, ['uuid']);
  assert.equal(db.sales.rows.size, 1);
  assert.equal(db.sale_lines.rows.size, 1);
  assert.equal(db.sale_lines.rows.get('line').sale_id, 'local');
  assert.equal(db.sale_lines.rows.get('line').product_name, 'Tea');
  assert.equal(db.payments.rows.size, 1);
  assert.equal(db.payments.rows.get('local-credit').amount, 100);
});

test('server history preserves original local item IDs when that item list exists', async () => {
  const { db, pull } = setup(true);
  await db.sale_lines.bulkPut([{ id: 'original-line', sale_id: 'local', product_name: 'Tea', qty: 2 }]);
  await pull(undefined, ['uuid']);
  assert.deepEqual([...db.sale_lines.rows.keys()], ['original-line']);
});

test('a partial payment from another device reduces the original local debt without duplicating credit', async () => {
  const { db, records, pull } = setup(true);
  records.payments[0].amountMinor = 6000;
  records.payments.push({ id: 'portion', saleId: 'server', source: 'sale_settlement', method: 'mpesa', amountMinor: 4000 });
  await pull('2026-09-09');
  await pull('2026-09-09');
  assert.equal(db.payments.rows.size, 2);
  assert.equal(db.payments.rows.get('local-credit').amount, 60);
  assert.equal(db.payments.rows.get('local-credit').settled_at, null);
  assert.equal(db.payments.rows.get('portion').amount, 40);
});

test('targeted shared-order refresh imports old unpaid rounds and retains table identity', async () => {
  const { db, records, pull } = setup();
  Object.assign(records.sales[0], { soldAt: '2025-01-01T00:00:00Z', tabId: 'judy-tab', orderReference: 'ORD-709', tableNumber: '709' });
  await pull(undefined, ['uuid']);
  assert.equal(db.sales.rows.get('server').tab_id, 'judy-tab');
  assert.equal(db.sales.rows.get('server').order_reference, 'ORD-709');
  assert.equal(db.payments.rows.get('credit').amount, 100);
});

test('a server consolidation moves the selling till round and retires its empty old header', async () => {
  const { db, records, pull } = setup(true);
  await db.sales.update('local', { tab_id: 'split', order_reference: 'OLD', table_no: '50' });
  await db.tabs.bulkPut([{ id: 'split', status: 'OPEN' }]);
  Object.assign(records.sales[0], { tabId: 'canonical', orderReference: 'ORD-50', tableNumber: '50' });
  await pull('2026-09-09');
  assert.equal(db.sales.rows.size, 1);
  assert.equal(db.sales.rows.get('local').tab_id, 'canonical');
  assert.equal(db.sales.rows.get('local').order_reference, 'ORD-50');
  assert.equal(db.tabs.rows.get('split').status, 'MERGED');
});

test('table refresh imports old unpaid rounds without the history date limit or another branch', async () => {
  const { db, records, pull } = setup();
  Object.assign(records.sales[0], { branchId: 'b1', tableNumber: '50', soldAt: '2025-01-01T00:00:00Z' });
  records.sales.push({ ...records.sales[0], id: 'other', idempotencyKey: 'other', branchId: 'b2' });
  await pull(undefined, undefined, { branchId: 'b1', tableNumber: '50' });
  assert.equal(db.sales.rows.size, 1);
  assert.equal(db.sales.rows.get('server').status, 'PENDING_PAYMENT');
});

test('old sales and their children are excluded before local writes', async () => {
  const { db, records, pull } = setup();
  records.sales.push({ id: 'old-sale', tenantId: 'tenant', soldAt: '2025-01-01T00:00:00Z' });
  records.payments.push({ id: 'old-payment', saleId: 'old-sale', method: 'cash', amountMinor: 100 });
  records.sale_lines.push({ id: 'old-line', saleId: 'old-sale', productName: 'Old', qty: 1 });
  await pull('2026-09-09');
  assert.equal(db.sales.rows.size, 1);
  assert.equal(db.payments.rows.size, 1);
  assert.equal(db.sale_lines.rows.size, 1);
});

test('unchanged sales are not rewritten on another refresh', async () => {
  const { db, pull } = setup();
  await pull('2026-09-09');
  let writes = 0;
  const update = db.sales.update;
  db.sales.update = async (...args) => { writes++; return update(...args); };
  await pull('2026-09-09');
  assert.equal(writes, 0);
});

test('legacy timezone offsets are normalized before applying the date cutoff', async () => {
  const { db, records, pull } = setup();
  records.sales.push({ id: 'offset', tenantId: 'tenant', soldAt: '2026-09-08T23:00:00-02:00' });
  await pull('2026-09-09');
  assert.equal(db.sales.rows.get('offset').sold_at, '2026-09-09T01:00:00.000Z');
});

// Table 3, 30 Nov 2026: the Staff 20% was added to both rounds on another
// device. Tab Management (from the receivable) said KES 2,600 while the
// receipt (from the sale header this till already held) still said KES 3,250.
// The server figures below are what roundStaffDiscount produces for these
// rounds (backend/functions/test/round-staff-discount.test.cjs).
function discountedTable3() {
  const harness = setup();
  const { db, records } = harness;
  records.sales.splice(0, Infinity,
    { id: 'server-a', tenantId: 'tenant', idempotencyKey: 'uuid-a', soldAt: '2026-11-30T18:00:00Z', status: 'completed',
      tabId: 'tab-3', tableNumber: '3', subtotalMinor: 200000, discountMinor: 40000, taxMinor: 22069, totalMinor: 160000 },
    { id: 'server-b', tenantId: 'tenant', idempotencyKey: 'uuid-b', soldAt: '2026-11-30T19:00:00Z', status: 'completed',
      tabId: 'tab-3', tableNumber: '3', subtotalMinor: 125000, discountMinor: 25000, taxMinor: 13793, totalMinor: 100000 });
  records.payments.splice(0, Infinity,
    { id: 'credit-a', saleId: 'server-a', method: 'credit', amountMinor: 160000 },
    { id: 'credit-b', saleId: 'server-b', method: 'credit', amountMinor: 100000 });
  records.sale_lines.splice(0, Infinity,
    { id: 'server-a_line_01', saleId: 'server-a', productId: 'nyama', productName: 'Nyama', qty: 1, unitPriceMinor: 200000, discountMinor: 40000, taxMinor: 22069, lineTotalMinor: 160000 },
    { id: 'server-b_line_01', saleId: 'server-b', productId: 'beer', productName: 'Beer', qty: 5, unitPriceMinor: 25000, discountMinor: 25000, taxMinor: 13793, lineTotalMinor: 100000 });
  // Round A was rung on this till; round B was pulled from another till before the discount.
  db.sales.rows.set('local-a', { id: 'local-a', sale_uuid: 'uuid-a', tab_id: 'tab-3', table_no: '3', status: 'PENDING_PAYMENT',
    synced_at: '2026-11-30T18:00:00.000Z', subtotal: 2000, discount: 0, tax_total: 275.86, grand_total: 2000 });
  db.sales.rows.set('server-b', { id: 'server-b', sale_uuid: 'uuid-b', tab_id: 'tab-3', table_no: '3', status: 'PENDING_PAYMENT',
    synced_at: '2026-11-30T19:00:00.000Z', subtotal: 1250, discount: 0, tax_total: 172.41, grand_total: 1250 });
  db.sale_lines.rows.set('la1', { id: 'la1', sale_id: 'local-a', product_id: 'nyama', qty: 1, unit_price: 2000, discount: 0, tax_amount: 275.86, line_total: 2000 });
  db.payments.rows.set('local-credit-a', { id: 'local-credit-a', sale_id: 'local-a', method: 'PROFORMA', amount: 2000 });
  db.payments.rows.set('credit-b', { id: 'credit-b', sale_id: 'server-b', method: 'CREDIT', amount: 1250 });
  return harness;
}

test('a discount added on another device re-prices the bill this till already holds', async () => {
  const { db, pull } = discountedTable3();
  await pull('2026-11-30');
  const a = db.sales.rows.get('local-a');
  assert.deepEqual([a.subtotal, a.discount, a.tax_total, a.grand_total], [2000, 400, 220.69, 1600]);
  assert.deepEqual([db.sales.rows.get('server-b').grand_total, db.sales.rows.get('server-b').discount], [1000, 250]);
  assert.equal(db.sales.rows.size, 2);
  const line = db.sale_lines.rows.get('la1');
  assert.deepEqual([line.discount, line.tax_amount, line.line_total], [400, 220.69, 1600]);
  assert.equal(db.payments.rows.get('local-credit-a').amount, 1600);
});

test('two discounted rounds give one receipt total equal to the Tab Management balance', async () => {
  const { db, pull } = discountedTable3();
  await pull('2026-11-30');
  const ledger = [...db.payments.rows.values()];
  const orders = [...db.sales.rows.values()].map(sale => ({
    ...sale, ...saleAsOrder(sale, { payments: ledger.filter(row => row.sale_id === sale.id) }), lines: [] }));
  const receipt = mergeTabLines(orders);
  assert.equal(receipt.subtotal, 3250);
  assert.equal(receipt.discount.toFixed(2), '650.00');
  assert.equal(receipt.tax_total.toFixed(2), '358.62');
  assert.equal(receipt.grand_total.toFixed(2), '2600.00');
  const cardDueMinor = orders.reduce((sum, order) => sum + order.dueMinor, 0);
  assert.equal(cardDueMinor, 260000);
  assert.equal(Math.round(receipt.grand_total * 100), cardDueMinor);
});

test('an unacknowledged or uploading round keeps its local bill', async () => {
  for (const pending of [{ synced_at: null }, { sharing_pending: 1 }]) {
    const { db, pull } = discountedTable3();
    Object.assign(db.sales.rows.get('local-a'), pending, { subtotal: 1500, tax_total: 206.9, grand_total: 1500 });
    await pull('2026-11-30');
    assert.equal(db.sales.rows.get('local-a').grand_total, 1500);
    assert.equal(db.sale_lines.rows.get('la1').line_total, 2000);
  }
});

test('lines that do not match the server items exactly are left alone; the header still follows', async () => {
  const { db, pull } = discountedTable3();
  db.sale_lines.rows.set('la1', { ...db.sale_lines.rows.get('la1'), qty: 2 });
  await pull('2026-11-30');
  assert.equal(db.sale_lines.rows.get('la1').line_total, 2000);
  assert.equal(db.sales.rows.get('local-a').grand_total, 1600);
});

test('a repeat pull after the re-price writes nothing', async () => {
  const { db, pull } = discountedTable3();
  await pull('2026-11-30');
  let writes = 0;
  for (const name of ['sales', 'sale_lines']) {
    const update = db[name].update;
    db[name].update = async (...args) => { writes++; return update(...args); };
  }
  await pull('2026-11-30');
  assert.equal(writes, 0);
});

test('a server header without totals does not zero the local bill', async () => {
  const { db, records, pull } = discountedTable3();
  delete records.sales[0].subtotalMinor;
  await pull('2026-11-30');
  assert.equal(db.sales.rows.get('local-a').subtotal, 2000);
});

const ordersSource = (await readFile(new URL('../ui/orders.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const ordersMethod = (start, end, name) => ordersSource
  .slice(ordersSource.indexOf(start), ordersSource.indexOf(end, ordersSource.indexOf(start) + 1))
  .replace(`async ${name}(`, `async function ${name}(`);

test('the split-bill picker and the Pay Now claim use what each round still owes', async () => {
  const { db, pull } = discountedTable3();
  await pull('2026-11-30');
  const roundOutstandingMinor = new Function('db', 'isReceivable',
    `return ${ordersMethod('  async roundOutstandingMinor(', '\n  async settleRoundLocally(', 'roundOutstandingMinor')};`)(db, isReceivable);
  const rounds = [db.sales.rows.get('local-a'), db.sales.rows.get('server-b')];
  const owed = await Promise.all(rounds.map(round => roundOutstandingMinor(round)));
  assert.deepEqual(owed, [160000, 100000]);
  // performSettlement sends this sum as expectedMinor; claimSalePayment and
  // settleSale both charge outstandingMinor(credit rows), 260000 on the server.
  assert.equal(owed.reduce((sum, amount) => sum + amount, 0), 260000);

  const picker = { style: {}, innerHTML: '', querySelectorAll: () => [] };
  const populate = new Function('escapeHtml',
    `return ${ordersMethod('  async populateSplitRoundsSelector(', '\n  selectSettleMethod(', 'populateSplitRoundsSelector')};`)(String);
  const view = { container: { querySelector: () => picker }, settleRounds: async () => rounds, roundOutstandingMinor };
  await populate.call(view, { roundIds: ['local-a', 'server-b'], tableNumber: '3' });
  assert.match(picker.innerHTML, /data-round-amt="1600"[\s\S]*KES 1600\.00[\s\S]*data-round-amt="1000"[\s\S]*KES 1000\.00/);
});

