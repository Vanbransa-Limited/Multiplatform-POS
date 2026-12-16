import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBills, searchBills, receiptInputFor, itemSummary, PAID_STATES } from './bill-resolution.js';
import { buildReceipt, renderReceiptDocument } from './receipt-document.js';
import { renderOrderCard, saleAsOrder } from './customer-orders.js';

// Synthetic records only: no production identifiers.
const T = 'tenant-test';
const NOW = Date.parse('2026-12-13T20:00:00Z');
const at = minutes => new Date(NOW - minutes * 60_000).toISOString();
const sale = (n, kes, extra = {}) => ({ id: `s${n}`, tenantId: T, invoiceNumber: `INV-TEST-${String(n).padStart(6, '0')}`, branchId: 'b1',
  staffId: 'staff-a', tableNumber: '4', soldAt: at(300 - n), status: 'completed', totalMinor: kes * 100, lineIds: [`l${n}a`, `l${n}b`], ...extra });
let seq = 0;
const pay = (saleId, method, kes, extra = {}) => ({ id: `p${++seq}`, tenantId: T, saleId, method, amountMinor: kes * 100, status: 'completed', paidAt: at(30), ...extra });
const mpesa = (saleId, kes, code) => pay(saleId, 'mpesa', kes, { providerTransactionId: code, verified: true, receiptLimitMinor: kes * 100 });
const line = (id, saleId, productId, productName, qty, kes, tenantId = T) => ({ id, tenantId, saleId, productId, productName, qty, lineTotalMinor: kes * 100 });
const run = records => resolveBills({ tenantId: T, nowMs: NOW, sales: [], payments: [], attempts: [], ...records });
const business = { name: 'Demo Grill & Bar', branch: 'Main' };

// An event: three orders, each paid by its own M-Pesa code.
const event = () => run({
  sales: [sale(1, 300), sale(2, 500), sale(3, 260)],
  payments: [mpesa('s1', 300, 'TESTEVT001'), mpesa('s2', 500, 'TESTEVT002'), mpesa('s3', 260, 'TESTEVT003')],
});
const eventLines = [
  line('l1a', 's1', 'water', 'Water 500ml', 2, 100), line('l1b', 's1', 'coke', 'Coke 300ml', 1, 200),
  line('l2a', 's2', 'water', 'Water 500ml', 3, 300), line('l2b', 's2', 'coke', 'Coke 300ml', 1, 200),
  line('l3a', 's3', 'water', 'Water 500ml', 1, 60), line('l3b', 's3', 'chips', 'Chips', 1, 200),
];

test('several M-Pesa-paid orders make one consolidated receipt with every reference counted once', () => {
  const bills = event();
  assert.ok(bills.every(b => PAID_STATES.has(b.state)));
  const input = receiptInputFor(bills, bills, { kind: 'receipt', business, group: "T's Graduation" });
  const r = buildReceipt(input);
  assert.equal(r.title, 'CONSOLIDATED PAYMENT RECEIPT');
  assert.equal(r.invoices.length, 3);
  assert.deepEqual(r.payments.map(p => p.reference).sort(), ['TESTEVT001', 'TESTEVT002', 'TESTEVT003']);
  assert.equal(r.totals.invoicedMinor, 106000);
  assert.equal(r.totals.verifiedMinor, 106000);
  assert.equal(r.totals.outstandingMinor, 0);
  const html = renderReceiptDocument(input);
  assert.match(html, /T&#39;s Graduation|T's Graduation/);
  assert.match(html, /<b>Orders:<\/b> 3/);
  assert.match(html, /<b>Period:<\/b>/);
  assert.match(html, /not an individual fiscal invoice/);
  assert.deepEqual(input.saleIds.sort(), ['s1', 's2', 's3']);
});

test('identical products are aggregated from recorded lines; other tenants and unselected sales are ignored', () => {
  const bills = event();
  const foreign = [line('x1', 's1', 'water', 'Water 500ml', 50, 5000, 'tenant-other'), line('x2', 's9', 'water', 'Water 500ml', 9, 900)];
  const { items, missing } = itemSummary(bills, [...eventLines, ...foreign], T);
  assert.deepEqual(missing, []);
  assert.deepEqual(items, [
    { name: 'Chips', qty: 1, amountMinor: 20000 },
    { name: 'Coke 300ml', qty: 2, amountMinor: 40000 },
    { name: 'Water 500ml', qty: 6, amountMinor: 46000 },
  ]);
  const input = { ...receiptInputFor(bills, bills, { kind: 'receipt', business }), items };
  const html = renderReceiptDocument(input);
  assert.match(html, /Water 500ml<\/td><td class="n">6<\/td><td class="n">KES 460\.00/);
  assert.match(html, /Items total/);
  assert.doesNotMatch(html, /Bill-level charges/);
});

test('a bill whose lines did not all load is reported missing, so a partial item summary is never printed', () => {
  const bills = event();
  const { missing } = itemSummary(bills, eventLines.filter(l => l.id !== 'l2b'), T);
  assert.deepEqual(missing, ['INV-TEST-000002']);
});

test('selecting the same bill twice, or bills sharing one payment, counts each order and payment once', () => {
  const bills = run({
    sales: [sale(1, 300), sale(2, 200)],
    payments: [pay('s1', 'mpesa', 300, { providerTransactionId: 'TESTSHR001', verified: true, receiptAllocationId: 'a', receiptLimitMinor: 50000 }),
      pay('s2', 'mpesa', 200, { providerTransactionId: 'TESTSHR001', verified: true, receiptAllocationId: 'a', receiptLimitMinor: 50000 })],
  });
  const r = buildReceipt(receiptInputFor([bills[0], bills[0], bills[1]], bills, { kind: 'receipt', business }));
  assert.equal(r.invoices.length, 2);
  assert.equal(r.payments.length, 1);
  assert.equal(r.totals.verifiedMinor, 50000);
});

test('voided bills are refused and unpaid balances are shown as outstanding, never as paid', () => {
  const voided = run({ sales: [sale(1, 300), sale(2, 100, { status: 'voided' })], payments: [mpesa('s1', 300, 'TESTVOD001')] });
  assert.throws(() => receiptInputFor(voided, voided, { kind: 'receipt', business }), /is voided/);
  const mixed = run({ sales: [sale(1, 300), sale(2, 400)], payments: [mpesa('s1', 300, 'TESTMIX001'), pay('s2', 'credit', 400)] });
  assert.equal(mixed[1].state, 'UNPAID');
  const r = buildReceipt(receiptInputFor(mixed, mixed, { kind: 'receipt', business }));
  assert.equal(r.title, 'PAYMENT STATEMENT');
  assert.equal(r.totals.verifiedMinor + r.totals.unverifiedMinor, 30000);
  assert.equal(r.totals.outstandingMinor, 40000);
});

test('a partial payment leaves the balance outstanding on the statement', () => {
  const bills = run({ sales: [sale(1, 1000)], payments: [pay('s1', 'credit', 400, { originalAmountMinor: 100000 }), pay('s1', 'cash', 600)] });
  const r = buildReceipt(receiptInputFor(bills, bills, { kind: 'receipt', business }));
  assert.equal(r.totals.outstandingMinor, 40000);
  assert.equal(r.totals.cashMinor, 60000);
});

test('different methods are broken down; staff-typed M-Pesa codes stay labelled unverified', () => {
  const bills = run({
    sales: [sale(1, 300), sale(2, 500), sale(3, 200)],
    payments: [mpesa('s1', 300, 'TESTMTH001'), pay('s2', 'cash', 500), pay('s3', 'mpesa', 200, { reference: 'TESTMTH003', verified: false })],
  });
  const html = renderReceiptDocument(receiptInputFor(bills, bills, { kind: 'receipt', business }));
  assert.match(html, /By M-Pesa<\/td><td class="n muted">KES 500\.00/);
  assert.match(html, /By Cash<\/td><td class="n muted">KES 500\.00/);
  assert.match(html, /RECORDED — UNVERIFIED/);
  assert.match(html, /TESTMTH001/);
  assert.match(html, /TESTMTH003/);
});

test('bills from two branches cannot share one receipt', () => {
  const bills = run({ sales: [sale(1, 300), sale(2, 200, { branchId: 'b2' })], payments: [mpesa('s1', 300, 'TESTBRA001'), mpesa('s2', 200, 'TESTBRA002')] });
  assert.throws(() => receiptInputFor(bills, bills, { kind: 'receipt', business }), /different branches/);
});

test('other tenants\' records never reach a bill', () => {
  const bills = run({ sales: [sale(1, 300), { ...sale(2, 900), tenantId: 'tenant-other' }], payments: [mpesa('s1', 300, 'TESTTEN001')] });
  assert.deepEqual(bills.map(b => b.id), ['s1']);
});

test('date range search finds every match, beyond the 50 rows shown, and alone needs no text', () => {
  const sales = Array.from({ length: 55 }, (_, i) => sale(i + 1, 100));
  const bills = run({ sales, payments: sales.map((s, i) => mpesa(s.id, 100, `TESTPAG${String(i).padStart(3, '0')}`)) });
  const range = { fromMs: NOW - 400 * 60_000, toMs: NOW };
  assert.equal(searchBills(bills, '', 50, range).length, 50);
  assert.equal(searchBills(bills, '', Infinity, range).length, 55);
  assert.equal(searchBills(bills, '', Infinity, { fromMs: NOW - 255 * 60_000 }).length, 11);
  assert.equal(searchBills(bills, '').length, 0);
  const r = buildReceipt(receiptInputFor(searchBills(bills, '4', Infinity, range), bills, { kind: 'receipt', business }));
  assert.equal(r.invoices.length, 55);
  assert.equal(r.totals.verifiedMinor, 550000);
  // The existing per-document cap still applies.
  const many = run({ sales: Array.from({ length: 61 }, (_, i) => sale(i + 1, 100)),
    payments: Array.from({ length: 61 }, (_, i) => mpesa(`s${i + 1}`, 100, `TESTCAP${String(i).padStart(3, '0')}`)) });
  assert.throws(() => receiptInputFor(many, many, { kind: 'receipt', business }), /more than 60 bills/);
});

test('a long receipt renders every line and repeats table headers across printed pages', () => {
  const bills = event();
  const items = Array.from({ length: 80 }, (_, i) => ({ name: `Item ${i + 1} with a full description`, qty: 1, amountMinor: 100 }));
  const html = renderReceiptDocument({ ...receiptInputFor(bills, bills, { kind: 'receipt', business }), items });
  assert.equal(html.match(/with a full description/g).length, 80);
  assert.match(html, /thead \{ display: table-header-group; \}/);
  assert.match(html, /@page \{ size: A4/);
});

test('a paid till order links owners and managers to its payment receipt; unpaid orders and other roles do not', () => {
  const order = paid => saleAsOrder({ id: 's1', sale_uuid: 'u1', invoice_no: 'INV-TEST-000001', branch_id: 'b1', status: paid ? 'COMPLETED' : 'PENDING_PAYMENT', grand_total: 100 },
    { payments: [{ method: paid ? 'MPESA' : 'CREDIT', amount: 100, reference: 'TESTCRD001' }] });
  assert.match(renderOrderCard(order(true), new Map(), { receiptLinks: true }), /href="\/finance\?receipt=INV-TEST-000001"[^>]*>Payment receipt/);
  assert.doesNotMatch(renderOrderCard(order(true), new Map()), /Payment receipt/);
  assert.doesNotMatch(renderOrderCard(order(false), new Map(), { receiptLinks: true }), /Payment receipt/);
});
