import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBills, searchBills, billTimeline, receiptInputFor, reviewsByBill, maskDigits, keepRecords, documentProblem, BILL_STATES, REVIEW_OUTCOMES } from './bill-resolution.js';
import { buildReceipt, renderReceiptDocument } from './receipt-document.js';

// Synthetic records only: no production identifiers.
const T = 'tenant-test';
const NOW = Date.parse('2026-12-07T20:00:00Z');
const at = minutes => new Date(NOW - minutes * 60_000).toISOString();
const sale = (n, kes, extra = {}) => ({ id: `s${n}`, tenantId: T, invoiceNumber: `INV-TEST-${String(n).padStart(6, '0')}`, branchId: 'b1',
  staffId: 'staff-a', tableNumber: '', soldAt: at(100 + n), status: 'completed', totalMinor: kes * 100, ...extra });
let seq = 0;
const pay = (saleId, method, kes, extra = {}) => ({ id: `p${++seq}`, tenantId: T, saleId, method, amountMinor: kes * 100, status: 'completed', paidAt: at(30), ...extra });
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const run = records => resolveBills(freeze({ tenantId: T, nowMs: NOW, sales: [], payments: [], attempts: [], ...records }));
const one = records => run(records)[0];
const business = { name: 'Demo Grill & Bar' };

test('a fully paid, provider-confirmed bill is PAID — VERIFIED and receipts exactly', () => {
  const bills = run({ sales: [sale(1, 500)], payments: [pay('s1', 'mpesa', 500, { providerTransactionId: 'TESTAAA001', verified: true, receiptLimitMinor: 50000 })] });
  assert.equal(bills[0].state, 'PAID_VERIFIED');
  assert.equal(BILL_STATES[bills[0].state], 'PAID — VERIFIED');
  const input = receiptInputFor([bills[0]], bills, { kind: 'receipt', business });
  assert.deepEqual(input.payments, [{ reference: 'TESTAAA001', method: 'mpesa', amountMinor: 50000, paidAt: at(30), verified: true,
    allocations: [{ invoiceNumber: 'INV-TEST-000001', amountMinor: 50000 }] }]);
  assert.equal(buildReceipt(input).title, 'PAYMENT RECEIPT');
});

test('a staff-typed code is RECORDED — UNVERIFIED and the receipt says so; a paid STK result confirms it', () => {
  const typed = pay('s1', 'mpesa', 4950, { reference: 'TESTDDD005', verified: false });
  const bills = run({ sales: [sale(1, 4950)], payments: [typed] });
  assert.equal(bills[0].state, 'RECORDED_UNVERIFIED');
  const html = renderReceiptDocument(receiptInputFor(bills, bills, { kind: 'receipt', business }));
  assert.match(html, /RECORDED — UNVERIFIED/);
  assert.doesNotMatch(html, /CONFIRMED</);
  const confirmed = one({ sales: [sale(1, 4950)], payments: [typed], attempts: [{ id: 'a1', tenantId: T, status: 'paid', receipt: 'TESTDDD005', amountMinor: 495000, settledSaleId: 's1' }] });
  assert.equal(confirmed.state, 'PAID_VERIFIED');
});

test('cash and historical rows without a flag stay verified, as in the ledger', () => {
  assert.equal(one({ sales: [sale(1, 300)], payments: [pay('s1', 'cash', 300)] }).state, 'PAID_VERIFIED');
});

test('an unpaid bill gets a payment request and never a receipt', () => {
  const bills = run({ sales: [sale(1, 900)], payments: [pay('s1', 'credit', 900)] });
  assert.equal(bills[0].state, 'UNPAID');
  assert.throws(() => receiptInputFor(bills, bills, { kind: 'receipt', business }), /No money is recorded/);
  const html = renderReceiptDocument(receiptInputFor(bills, bills, { kind: 'payment_request', business }));
  assert.match(html, /PAYMENT REQUEST — NOT A RECEIPT/);
  assert.doesNotMatch(html, /Total paid|CONFIRMED/);
});

test('a part-settled bill is PARTIALLY PAID and becomes a statement, never a payment request', () => {
  // settleSale reduces the open credit row by what was applied.
  const bills = run({ sales: [sale(1, 1000)], payments: [pay('s1', 'credit', 600, { originalAmountMinor: 100000 }), pay('s1', 'cash', 400)] });
  assert.equal(bills[0].state, 'PARTIALLY_PAID');
  assert.equal(bills[0].outstandingMinor, 60000);
  const r = buildReceipt(receiptInputFor(bills, bills, { kind: 'receipt', business }));
  assert.equal(r.title, 'PAYMENT STATEMENT');
  assert.equal(r.totals.outstandingMinor, 60000);
  assert.throws(() => receiptInputFor(bills, bills, { kind: 'payment_request', business }), /already has money recorded/);
});

test('an ambiguous or stale STK prompt is PENDING VERIFICATION and blocks every document', () => {
  for (const attempt of [{ status: 'ambiguous', requestedAt: at(1) }, { status: 'pending', requestedAt: at(10) }]) {
    const bills = run({ sales: [sale(1, 500)], payments: [pay('s1', 'credit', 500)], attempts: [{ id: 'a1', tenantId: T, settledSaleId: 's1', amountMinor: 50000, ...attempt }] });
    assert.equal(bills[0].state, 'PENDING_VERIFICATION');
    for (const kind of ['receipt', 'payment_request']) assert.throws(() => receiptInputFor(bills, bills, { kind, business }), /pending verification/);
  }
  const fresh = one({ sales: [sale(1, 500)], payments: [pay('s1', 'credit', 500)], attempts: [{ id: 'a1', tenantId: T, settledSaleId: 's1', status: 'pending', requestedAt: at(1) }] });
  assert.equal(fresh.state, 'UNPAID');
});

test('an unpaid bill whose only prompts failed is FAILED', () => {
  const bill = one({ sales: [sale(1, 500)], payments: [pay('s1', 'credit', 500)], attempts: [{ id: 'a1', tenantId: T, settledSaleId: 's1', status: 'failed', amountMinor: 50000 }] });
  assert.equal(bill.state, 'FAILED');
});

test('prompts are linked through the truncated till order reference', () => {
  const uuid = 'mpesa_0123456789abcdef0123456789abcdef0123';
  const bill = one({ sales: [sale(1, 500, { idempotencyKey: uuid })], payments: [pay('s1', 'credit', 500)],
    attempts: [{ id: 'a1', tenantId: T, status: 'failed', orderReference: uuid.slice(0, 40) }] });
  assert.equal(bill.prompts.length, 1);
});

test('one M-Pesa payment over eleven bills: choosing one bill pulls in all eleven and reconciles to KES 7,250', () => {
  const kes = [300, 3500, 300, 350, 300, 900, 650, 500, 50, 200, 200];
  const sales = kes.map((k, i) => sale(i + 1, k, { tableNumber: 'Demo 7' }));
  const payments = kes.map((k, i) => pay(`s${i + 1}`, 'mpesa', k, { providerTransactionId: 'TESTBBB002', verified: true, receiptAllocationId: 'alloc-1', receiptLimitMinor: 725000 }));
  const bills = run({ sales, payments, attempts: [] });
  const input = receiptInputFor([bills[4]], bills, { kind: 'receipt', business });
  assert.equal(input.invoices.length, 11);
  assert.equal(input.payments.length, 1);
  assert.equal(input.payments[0].amountMinor, 725000);
  assert.equal(input.payments[0].allocations.length, 11);
  const r = buildReceipt(input);
  assert.equal(r.title, 'CONSOLIDATED PAYMENT RECEIPT');
  assert.equal(r.totals.outstandingMinor, 0);
  // The provider says more arrived than the invoices hold: reconcile first.
  const short = run({ sales, payments: payments.map(p => ({ ...p, receiptLimitMinor: 750000 })) });
  assert.throws(() => receiptInputFor([short[0]], short, { kind: 'receipt', business }), /KES 7,500\.00 but only KES 7,250\.00 is allocated/);
});

test('conflicts, totals that do not add up and unapplied confirmations need manager review', () => {
  const conflict = one({ sales: [sale(1, 500)], payments: [pay('s1', 'credit', 500), pay('s1', 'mpesa', 500, { reference: 'TESTCON001', status: 'receipt_conflict', verified: false })] });
  assert.equal(conflict.state, 'NEEDS_REVIEW');
  assert.match(conflict.reasons.join(), /TESTCON001/);
  assert.equal(one({ sales: [sale(1, 500)], payments: [pay('s1', 'cash', 300)] }).state, 'NEEDS_REVIEW');
  assert.equal(one({ sales: [sale(1, 500)], payments: [pay('s1', 'cash', 800)] }).state, 'NEEDS_REVIEW');
  const unapplied = one({ sales: [sale(1, 500)], payments: [pay('s1', 'credit', 500)], attempts: [{ id: 'a1', tenantId: T, settledSaleId: 's1', status: 'paid', receipt: 'TESTPAY001', amountMinor: 50000 }] });
  assert.equal(unapplied.state, 'NEEDS_REVIEW');
  const bills = run({ sales: [sale(1, 500)], payments: [pay('s1', 'cash', 300)] });
  assert.throws(() => receiptInputFor(bills, bills, { kind: 'receipt', business }), /needs manager review/);
});

test('an open twin of another bill is a DUPLICATE BILL; the paid one keeps its state and a note', () => {
  const bills = run({ sales: [sale(1, 500, { tableNumber: 'VIP 9', soldAt: at(60) }), sale(2, 500, { tableNumber: 'table vip 9', soldAt: at(55) }),
    sale(3, 500, { tableNumber: 'VIP 9', soldAt: at(200) })], payments: [pay('s1', 'credit', 500), pay('s2', 'cash', 500), pay('s3', 'credit', 500)] });
  assert.deepEqual(bills.map(b => b.state), ['DUPLICATE_BILL', 'PAID_VERIFIED', 'UNPAID']);
  assert.deepEqual(bills[0].duplicates, ['INV-TEST-000002']);
  assert.deepEqual(bills[1].duplicates, ['INV-TEST-000001']);
  // Never asked for again while it may be the paid one's twin.
  assert.throws(() => receiptInputFor([bills[0]], bills, { kind: 'payment_request', business }), /duplicate/);
  assert.doesNotThrow(() => receiptInputFor([bills[1]], bills, { kind: 'receipt', business }));
});

test('voided bills and other tenants are never receipted', () => {
  const bills = run({ sales: [sale(1, 500, { status: 'voided' }), sale(2, 500, { tenantId: 'other' })], payments: [pay('s2', 'cash', 500, { tenantId: 'other' })] });
  assert.equal(bills.length, 1);
  assert.equal(bills[0].state, 'VOIDED');
  assert.deepEqual(bills[0].reasons, [], 'a voided bill is not also flagged as not adding up');
  assert.throws(() => receiptInputFor(bills, bills, { kind: 'receipt', business }), /voided/);
});

test('search finds a bill by invoice, receipt code, table or full phone number, and never shows the phone', () => {
  const bills = run({ sales: [sale(1, 500, { tableNumber: 'VIP 9' }), sale(2, 300)],
    payments: [pay('s1', 'mpesa', 500, { providerTransactionId: 'TESTSRC001' }), pay('s2', 'credit', 300)],
    attempts: [{ id: 'a1', tenantId: T, settledSaleId: 's2', status: 'failed', phone: '254700000123', requestedAt: at(40) }] });
  const ids = q => searchBills(bills, q).map(b => b.id);
  assert.deepEqual(ids('000001'), ['s1']);
  assert.deepEqual(ids('testsrc001'), ['s1']);
  assert.deepEqual(ids('table vip 9'), ['s1']);
  assert.deepEqual(ids('0700000123'), ['s2']);
  assert.deepEqual(ids('123'), []);
  assert.deepEqual(ids(''), []);
  assert.ok(billTimeline(bills[1]).some(e => /ending 123/.test(e.text)));
  assert.ok(!JSON.stringify(billTimeline(bills[1])).includes('0700000'));
});

test('the timeline runs in time order', () => {
  const bill = one({ sales: [sale(1, 1000, { soldAt: at(90) })], payments: [pay('s1', 'credit', 600, { createdAt: at(90), originalAmountMinor: 100000 }), pay('s1', 'cash', 400, { paidAt: at(20) })],
    attempts: [{ id: 'a1', tenantId: T, settledSaleId: 's1', status: 'failed', amountMinor: 100000, requestedAt: at(60), completedAt: at(59) }] });
  const texts = billTimeline(bill).map(e => e.text);
  assert.match(texts[0], /opened/);
  assert.match(texts.at(-1), /cash KES 400\.00 recorded/);
  assert.ok(texts.indexOf(texts.find(t => /prompt/.test(t))) < texts.indexOf(texts.find(t => /result: FAILED/.test(t))));
});

test('reviews are notes kept apart from the ledger status, with phone numbers hidden', () => {
  const records = { sales: [sale(1, 500)], payments: [pay('s1', 'credit', 500)] };
  const reviews = reviewsByBill([
    { id: 'r1', entityIds: ['s1'], actorStaffId: 'staff-m', metadata: { outcome: 'confirmed_paid', note: 'Customer 0712345678 says paid' }, createdAt: at(5) },
    { id: 'r2', entityIds: ['s1', 's2'], actorStaffId: 'staff-o', metadata: { outcome: 'escalate_to_owner', note: '' }, createdAt: at(1) },
  ]);
  assert.deepEqual(reviews.get('s1').map(r => r.outcome), ['Escalated to owner', 'Confirmed paid']);
  assert.equal(reviews.get('s1')[1].note, 'Customer •••678 says paid');
  assert.equal(reviews.get('s2').length, 1);
  // "Confirmed paid" on a bill the ledger shows unpaid leaves it unpaid.
  assert.equal(one(records).state, 'UNPAID');
  assert.equal(maskDigits('+254 712 345 678 and 12345678'), '+•••678 and 12345678');
  assert.deepEqual(Object.keys(REVIEW_OUTCOMES).sort(), ['confirmed_paid', 'confirmed_unpaid', 'customer_informed', 'duplicate_confirmed', 'escalate_to_owner', 'not_duplicate']);
});

// ---- D1: one M-Pesa code is one payment only when the server allocated it as one ----
test('a code duplicated on two bills without a shared allocation is never summed and needs review', () => {
  const bills = run({ sales: [sale(1, 500), sale(2, 500)],
    payments: [pay('s1', 'mpesa', 500, { reference: 'LEGACY0001', verified: true }), pay('s2', 'mpesa', 500, { reference: 'LEGACY0001', verified: true })] });
  assert.deepEqual(bills.map(b => b.state), ['NEEDS_REVIEW', 'NEEDS_REVIEW']);
  assert.match(bills[0].reasons.join(), /LEGACY0001 is recorded as 2 separate payments \(INV-TEST-000001, INV-TEST-000002\) without a shared allocation/);
  for (const bill of bills) assert.throws(() => receiptInputFor([bill], bills, { kind: 'receipt', business }), /needs manager review/);
  // Different allocations on the same code are just as ambiguous.
  const split = run({ sales: [sale(1, 500), sale(2, 500)], payments: [pay('s1', 'mpesa', 500, { reference: 'LEGACY0002', receiptAllocationId: 'a-1' }),
    pay('s2', 'mpesa', 500, { reference: 'LEGACY0002', receiptAllocationId: 'a-2' })] });
  assert.deepEqual(split.map(b => b.state), ['NEEDS_REVIEW', 'NEEDS_REVIEW']);
});

test('a checkout payment and a later settlement under the same allocation are one payment', () => {
  // createSale stamps no allocation on the row; its claim is "sale:<saleId>", which settlements reuse.
  const bills = run({ sales: [sale(1, 600), sale(2, 400)], payments: [
    pay('s1', 'mpesa', 600, { reference: 'SHARED0001', providerTransactionId: 'SHARED0001' }),
    pay('s2', 'credit', 400, { settledAt: at(5) }),
    pay('s2', 'mpesa', 400, { reference: 'SHARED0001', receiptAllocationId: 'sale:s1', receiptLimitMinor: 100000, verified: true }),
  ] });
  assert.deepEqual(bills.map(b => b.state), ['PAID_VERIFIED', 'PAID_VERIFIED']);
  const input = receiptInputFor([bills[1]], bills, { kind: 'receipt', business });
  assert.equal(input.payments.length, 1);
  assert.equal(input.payments[0].amountMinor, 100000);
  assert.deepEqual(input.payments[0].allocations.map(a => a.amountMinor).sort(), [40000, 60000]);
  assert.equal(buildReceipt(input).totals.verifiedMinor, 100000);
});

test('a shared allocation holding more than the provider paid needs review', () => {
  const bills = run({ sales: [sale(1, 500), sale(2, 500)], payments: [
    pay('s1', 'mpesa', 500, { reference: 'OVER000001', receiptAllocationId: 'a-9', receiptLimitMinor: 80000, verified: true }),
    pay('s2', 'mpesa', 500, { reference: 'OVER000001', receiptAllocationId: 'a-9', receiptLimitMinor: 80000, verified: true })] });
  assert.deepEqual(bills.map(b => b.state), ['NEEDS_REVIEW', 'NEEDS_REVIEW']);
  assert.match(bills[0].reasons.join(), /allocated to more than it paid/);
});

// ---- D2: evidence per method ----
test('every payment method gets only the evidence the ledger proves', () => {
  const evidence = (row, attempts = []) => one({ sales: [sale(1, 500)], payments: [{ ...pay('s1', row.method, 500), ...row }], attempts }).paid[0].evidence;
  // M-Pesa: the server flag, a provider transaction id, or a paid STK result for the code.
  assert.equal(evidence({ method: 'mpesa', reference: 'MP00000001', verified: true }), 'confirmed');
  assert.equal(evidence({ method: 'mpesa', reference: 'MP00000002', providerTransactionId: 'MP00000002' }), 'confirmed');
  assert.equal(evidence({ method: 'mpesa', reference: 'MP00000003' }, [{ id: 'a', tenantId: T, status: 'paid', receipt: 'MP00000003', amountMinor: 50000 }]), 'confirmed');
  assert.equal(evidence({ method: 'mpesa', reference: 'MP00000003' }, [{ id: 'a', tenantId: T, status: 'paid', receipt: 'MP00000003' }]), 'recorded', 'a paid result with no amount proves nothing about the amount');
  assert.equal(evidence({ method: 'mpesa', reference: 'MP00000004' }), 'recorded', 'no flag and no provider evidence');
  assert.equal(evidence({ method: 'mpesa', reference: 'MP00000005', verified: false, providerTransactionId: 'MP00000005' }), 'recorded');
  // Cash is counted in, unless the server said otherwise.
  assert.equal(evidence({ method: 'cash' }), 'cash');
  assert.equal(evidence({ method: 'cash', verified: false }), 'recorded');
  // Card and bank have no provider here; Airtel only with an explicit server confirmation.
  for (const method of ['card', 'bank_transfer', 'airtel']) {
    assert.equal(evidence({ method, reference: 'REF-1' }), 'recorded', `${method} with no flag`);
    assert.equal(evidence({ method, reference: 'REF-1', verified: false }), 'recorded');
  }
  assert.equal(evidence({ method: 'card', reference: 'REF-1', verified: true }), 'recorded');
  assert.equal(evidence({ method: 'bank_transfer', reference: 'REF-1', verified: true }), 'recorded');
  assert.equal(evidence({ method: 'airtel', reference: 'REF-1', verified: true }), 'confirmed');
  // Bill state and document agree.
  const card = run({ sales: [sale(1, 800)], payments: [pay('s1', 'card', 800, { reference: 'VISA-1234' })] });
  assert.equal(card[0].state, 'RECORDED_UNVERIFIED');
  assert.match(renderReceiptDocument(receiptInputFor(card, card, { kind: 'receipt', business })), /RECORDED — UNVERIFIED/);
  assert.match(billTimeline(one({ sales: [sale(1, 300)], payments: [pay('s1', 'cash', 300)] })).at(-1).text, /— RECEIVED \(CASH\)$/);
});

// ---- D3: indexed prompt matching ----
test('prompt matching by truncated order reference links exactly the bills a prefix scan would', () => {
  const sales = [], attempts = [];
  const uuid = i => `mpesa_${String(i % 7).repeat(4)}-${String(i).padStart(31, '0')}`;
  for (let i = 0; i < 300; i++) sales.push(sale(i + 1, 100, { idempotencyKey: uuid(i) }));
  for (let i = 0; i < 200; i++) attempts.push({ id: `a${i}`, tenantId: T, status: 'failed', orderReference: uuid(i * 3).slice(0, 20 + (i % 21)) });
  // Short references and references with no bill.
  attempts.push({ id: 'short', tenantId: T, status: 'failed', orderReference: 'mpesa_0000' }, { id: 'none', tenantId: T, status: 'failed', orderReference: 'mpesa_9999-not-a-bill-000000000' });
  const bills = run({ sales, payments: [], attempts });
  const got = new Map(bills.map(b => [b.id, b.prompts.map(p => p.id).sort()]));
  for (const s of sales) {
    const want = attempts.filter(a => a.orderReference.length >= 20 && s.idempotencyKey.startsWith(a.orderReference)).map(a => a.id).sort();
    assert.deepEqual(got.get(s.id), want, s.id);
  }
});

// ---- D4: a failed refresh never replaces good records ----
test('a failed or partial refresh keeps the last complete records and blocks documents', () => {
  const good = { complete: true, loadedAt: 1_000, sales: [{ id: 'x' }] };
  const failed = { complete: false, loadedAt: 2_000, sales: [] };
  assert.deepEqual(keepRecords(good, failed), { records: good, refreshFailedAt: 2_000 });
  assert.deepEqual(keepRecords(null, failed), { records: failed, refreshFailedAt: null }, 'nothing better to keep');
  const fresh = { complete: true, loadedAt: 3_000, sales: [] };
  assert.deepEqual(keepRecords(good, fresh), { records: fresh, refreshFailedAt: null }, 'a complete empty result is real');
  assert.deepEqual(keepRecords(good, undefined), { records: good, refreshFailedAt: null });
  const fmt = t => `t${t}`;
  assert.match(documentProblem(good, { now: 1_500, refreshFailedAt: 2_000, format: fmt }), /last refresh \(t2000\) failed\. Showing records loaded t1000/);
  assert.match(documentProblem(failed, { now: 2_100 }), /Offline or incomplete/);
  assert.match(documentProblem(good, { now: 1_000 + 10 * 60_000 + 1 }), /more than 10 minutes old/);
  assert.equal(documentProblem(good, { now: 1_500 }), '');
  assert.match(documentProblem(null), /still loading/);
});

// ---- D5: customer-facing references ----
test('documents never carry internal ids: cash and untyped payments are described and numbered', () => {
  const bills = run({ sales: [sale(1, 1000)], payments: [pay('s1', 'credit', 200, { originalAmountMinor: 100000 }),
    pay('s1', 'cash', 300, { paidAt: at(20) }), pay('s1', 'cash', 200, { paidAt: at(10) }), pay('s1', 'card', 300, { reference: 'visa-1234', paidAt: at(5) })] });
  const input = receiptInputFor(bills, bills, { kind: 'receipt', business });
  assert.deepEqual(input.payments.map(p => p.reference), ['Cash payment (1)', 'Cash payment (2)', 'VISA-1234']);
  const html = renderReceiptDocument(input);
  for (const internal of [/#P\d|#PAY/i, /\bp\d+\b/]) assert.doesNotMatch(html.replace(/<style[\s\S]*?<\/style>/, ''), internal);
  assert.match(html, /SR-INV-TEST-000001\+2/);
});

test('the Bill Resolution panel module parses and loads', async () => {
  const { BillResolutionPanel } = await import('../ui/bill-resolution.js');
  assert.equal(typeof BillResolutionPanel, 'function');
});
