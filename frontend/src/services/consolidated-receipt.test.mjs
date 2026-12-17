import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBills, searchBills, receiptInputFor, itemSummary, PAID_STATES } from './bill-resolution.js';
import { buildReceipt, renderReceiptDocument } from './receipt-document.js';
import { orderMenuItems, saleAsOrder } from './customer-orders.js';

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

test('the Actions menu offers owners and managers a receipt for a paid order; unpaid, voided and other roles get none', () => {
  const order = paid => saleAsOrder({ id: 's1', sale_uuid: 'u1', invoice_no: 'INV-TEST-000001', branch_id: 'b1', status: paid ? 'COMPLETED' : 'PENDING_PAYMENT', grand_total: 100 },
    { payments: [{ method: paid ? 'MPESA' : 'CREDIT', amount: 100, reference: 'TESTCRD001' }] });
  const menu = (o, opts) => orderMenuItems(o, { paid: true, voided: false, canCorrect: true, ...opts }).join('');
  assert.match(menu(order(true)), /href="\/finance\?resolve=INV-TEST-000001&amp;do=receipt"[^>]*>.*Payment receipt/s);
  // The receipt sits beside the existing corrections, not instead of them.
  assert.match(menu(order(true)), /Move a payment/);
  assert.match(menu(order(true)), /Refund this bill/);
  assert.equal(menu(order(true), { canCorrect: false }), '');
  assert.equal(menu(order(true), { voided: true }), '');
  assert.doesNotMatch(menu(order(false), { paid: false }), /receipt/i);
  // A paid table bill made of several rounds gets one receipt for all of them, through the same ?resolve= link.
  const table = { ...order(true), roundIds: ['s1', 's2'], roundRefs: ['INV-TEST-000001', 'INV-TEST-000002'] };
  assert.match(menu(table), /href="\/finance\?resolve=INV-TEST-000001%2CINV-TEST-000002&amp;do=receipt"[^>]*>.*Consolidated receipt/s);
});

// Ledger shapes written by the server on main: refundSale/movePayment (modules/sales/corrections.ts) and payProforma deposits (modules/proformas/index.ts).

test('a refunded bill is voided and refused; Select all paid would never pick it', () => {
  const bills = run({
    sales: [sale(1, 300, { status: 'VOIDED', refund: { amountMinor: 30000, method: 'mpesa' } }), sale(2, 500)],
    payments: [{ ...mpesa('s1', 300, 'TESTRFD001'), status: 'voided', refundedAt: at(10) }, mpesa('s2', 500, 'TESTRFD002')],
  });
  const refunded = bills.find(b => b.id === 's1');
  assert.equal(refunded.state, 'VOIDED');
  assert.equal(refunded.paidMinor, 0, 'a refunded payment is not money received');
  assert.ok(!PAID_STATES.has(refunded.state));
  assert.throws(() => receiptInputFor([refunded], bills, { kind: 'receipt', business }), /is voided/);
  const r = buildReceipt(receiptInputFor(bills.filter(b => b.id === 's2'), bills, { kind: 'receipt', business }));
  assert.equal(r.totals.verifiedMinor + r.totals.unverifiedMinor, 50000);
});

test('a refund on one bill of a shared M-Pesa payment blocks a receipt for the others: the payment no longer reconciles', () => {
  const shared = { providerTransactionId: 'TESTSHR001', verified: true, receiptAllocationId: 'alloc-shr', receiptLimitMinor: 50000 };
  const bills = run({
    sales: [sale(1, 300, { status: 'VOIDED' }), sale(2, 200)],
    payments: [pay('s1', 'mpesa', 300, { ...shared, status: 'voided', refundedAt: at(10) }), pay('s2', 'mpesa', 200, shared)],
  });
  const other = bills.find(b => b.id === 's2');
  // The ledger shows KES 200 of a KES 500 payment on bills; it never says where the rest went, so nothing is printed.
  assert.throws(() => receiptInputFor([other], bills, { kind: 'receipt', business }), /must account for the whole payment\. The rest may have been refunded/);
});

test('a moved payment: the target bill is paid once, the source bill is owed again and can never be receipted', () => {
  const code = { providerTransactionId: 'TESTMOV001', reference: 'TESTMOV001', verified: true, receiptAllocationId: 'alloc-mov', receiptLimitMinor: 30000 };
  const bills = run({
    // Different tables: same-table, same-total open twins are a separate duplicate check.
    sales: [sale(1, 300), sale(2, 300, { tableNumber: '9' })],
    payments: [
      pay('s1', 'mpesa', 0, { ...code, status: 'moved', originalAmountMinor: 30000, movedToSaleId: 's2' }),
      pay('s2', 'mpesa', 300, { ...code, movedFromSaleId: 's1' }),
      pay('s1', 'credit', 300, { source: 'payment_moved' }),
    ],
  });
  const [source, target] = ['s1', 's2'].map(id => bills.find(b => b.id === id));
  assert.equal(target.state, 'PAID_VERIFIED');
  assert.equal(source.state, 'UNPAID');
  assert.equal(source.outstandingMinor, 30000);
  const r = buildReceipt(receiptInputFor([target], bills, { kind: 'receipt', business }));
  assert.equal(r.title, 'PAYMENT RECEIPT');
  assert.deepEqual(r.payments.map(p => [p.reference, p.amountMinor]), [['TESTMOV001', 30000]]);
  assert.throws(() => receiptInputFor([source], bills, { kind: 'receipt', business }), /No money is recorded/);
  // Together they are a statement: the moved money counts once, the source bill's balance stays owed.
  const both = buildReceipt(receiptInputFor([source, target], bills, { kind: 'receipt', business }));
  assert.equal(both.title, 'PAYMENT STATEMENT');
  assert.equal(both.totals.verifiedMinor, 30000);
  assert.equal(both.totals.outstandingMinor, 30000);
});

test('a proforma deposit is a part payment: a statement with the balance owed, then a full record once the balance is paid', () => {
  const deposit = pay('s1', 'mpesa', 400, { source: 'proforma', proformaId: 'pf1', providerTransactionId: 'TESTDEP001', verified: true, receiptLimitMinor: 40000, requestId: 'req-1' });
  // payProforma lowers the linked till receivable by what was applied and keeps the original amount beside it.
  const owed = pay('s1', 'credit', 600, { originalAmountMinor: 100000 });
  const part = run({ sales: [sale(1, 1000)], payments: [deposit, owed] });
  assert.equal(part[0].state, 'PARTIALLY_PAID');
  assert.equal(part[0].paidMinor, 40000);
  assert.equal(part[0].outstandingMinor, 60000);
  const statement = buildReceipt(receiptInputFor(part, part, { kind: 'receipt', business }));
  assert.equal(statement.title, 'PAYMENT STATEMENT');
  assert.equal(statement.totals.verifiedMinor, 40000);
  assert.equal(statement.totals.outstandingMinor, 60000);

  const balance = pay('s1', 'cash', 600, { source: 'proforma', proformaId: 'pf1', requestId: 'req-2' });
  const full = run({ sales: [sale(1, 1000)], payments: [deposit, { ...owed, settledAt: at(5) }, balance] });
  assert.equal(full[0].state, 'PAID_VERIFIED');
  assert.equal(full[0].outstandingMinor, 0);
  const r = buildReceipt(receiptInputFor(full, full, { kind: 'receipt', business }));
  assert.equal(r.totals.outstandingMinor, 0);
  assert.equal(r.totals.verifiedMinor, 100000, 'deposit and balance, each once; the settled receivable is not money');
});

test('copies of one product (as Merge duplicates leaves on old lines) are one row in the item summary', () => {
  const bills = run({ sales: [sale(1, 300, { lineIds: ['l1a'] }), sale(2, 200, { lineIds: ['l2a'] })], payments: [mpesa('s1', 300, 'TESTDUP001'), mpesa('s2', 200, 'TESTDUP002')] });
  const { items, missing } = itemSummary(bills, [line('l1a', 's1', 'tusker-old', 'Tusker 500ml', 3, 300), line('l2a', 's2', 'tusker', 'Tusker 500ml ', 2, 200)], T);
  assert.deepEqual(missing, []);
  assert.deepEqual(items, [{ name: 'Tusker 500ml', qty: 5, amountMinor: 50000 }]);
});

test('a trading-day period keeps the night together: 05:59 the next morning is in, 06:00 is out (Africa/Nairobi)', async () => {
  const { tradingRange } = await import('./financial-period.js');
  const prev = process.env.TZ;
  process.env.TZ = 'Africa/Nairobi';
  try {
    const window = tradingRange('2026-12-12', '2026-12-12', 'full', { dayStartHour: 6 });
    const range = { fromMs: Number(window.from), toMs: Number(window.to) };
    const bills = run({
      sales: [sale(1, 100, { soldAt: '2026-12-12T02:59:00Z' }), sale(2, 100, { soldAt: '2026-12-12T03:00:00Z' }),
        sale(3, 100, { soldAt: '2026-12-13T02:59:00Z' }), sale(4, 100, { soldAt: '2026-12-13T03:00:00Z' })],
      payments: ['s1', 's2', 's3', 's4'].map((id, i) => mpesa(id, 100, `TESTTZ00${i}`)),
    });
    assert.deepEqual(searchBills(bills, '', Infinity, range).map(b => b.id).sort(), ['s2', 's3']);
  } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
});
