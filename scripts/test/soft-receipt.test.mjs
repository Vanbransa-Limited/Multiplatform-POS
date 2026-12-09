import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReceipt, renderReceiptDocument, writeReceiptPdf, money, maskPhone } from '../soft-receipt.mjs';

// Synthetic fixtures only: no production identifiers.
const business = { name: 'Demo Grill & Bar', branch: 'Demo Branch' };
const inv = (n, kes) => ({ invoiceNumber: `INV-TEST-${String(n).padStart(6, '0')}`, totalMinor: kes * 100 });
const pay = (reference, kes, allocations, extra = {}) => ({ reference, method: 'mpesa', amountMinor: kes * 100, paidAt: '2026-12-07T18:57:00Z',
  verified: true, allocations: allocations.map(([n, k]) => ({ invoiceNumber: `INV-TEST-${String(n).padStart(6, '0')}`, amountMinor: k * 100 })), ...extra });
const ELEVEN = [300, 3500, 300, 350, 300, 900, 650, 500, 50, 200, 200];

test('single invoice paid by one confirmed M-Pesa payment', () => {
  const r = buildReceipt({ kind: 'receipt', business, invoices: [inv(1, 500)], payments: [pay('TESTAAA001', 500, [[1, 500]])] });
  assert.equal(r.title, 'PAYMENT RECEIPT');
  assert.equal(r.number, 'SR-TESTAAA001');
  assert.deepEqual(r.totals, { invoicedMinor: 50000, allocatedMinor: 50000, outstandingMinor: 0, confirmedMinor: 50000, cashMinor: 0, verifiedMinor: 50000, unverifiedMinor: 0 });
  const html = renderReceiptDocument({ kind: 'receipt', business, invoices: [inv(1, 500)], payments: [pay('TESTAAA001', 500, [[1, 500]])] });
  assert.match(html, /M-Pesa<div><span class="ok">CONFIRMED<\/span>/);
  assert.doesNotMatch(html, /UNVERIFIED/);
});

test('eleven invoices under one payment total exactly KES 7,250 with integer cents', () => {
  const input = { kind: 'receipt', business, invoices: ELEVEN.map((k, i) => inv(i + 1, k)),
    payments: [pay('TESTBBB002', 7250, ELEVEN.map((k, i) => [i + 1, k]))] };
  const r = buildReceipt(input);
  assert.equal(r.title, 'CONSOLIDATED PAYMENT RECEIPT');
  assert.equal(r.totals.invoicedMinor, 725000);
  assert.equal(r.totals.verifiedMinor, 725000);
  assert.equal(r.totals.outstandingMinor, 0);
  const html = renderReceiptDocument(input);
  for (let i = 1; i <= 11; i++) assert.ok(html.includes(`INV-TEST-${String(i).padStart(6, '0')}`));
  assert.ok(html.includes('KES 7,250.00'));
});

test('several payments with a partial balance become a statement showing what is outstanding', () => {
  const input = { kind: 'receipt', business, invoices: [inv(1, 300), inv(2, 3500), inv(3, 300)],
    payments: [pay('TESTCCC003', 3500, [[2, 3500]]), pay('TESTCCC004', 400, [[1, 300], [3, 100]])] };
  const r = buildReceipt(input);
  assert.equal(r.title, 'PAYMENT STATEMENT');
  assert.equal(r.totals.outstandingMinor, 20000);
  assert.equal(r.invoices[2].outstandingMinor, 20000);
  assert.match(renderReceiptDocument(input), /Balance outstanding: KES 200\.00/);
});

test('unverified evidence is labelled and never shown as confirmed', () => {
  for (const verified of [false, undefined, 'true', 1]) {
    const input = { kind: 'receipt', business, invoices: [inv(1, 4950)], payments: [pay('TESTDDD005', 4950, [[1, 4950]], { verified })] };
    const r = buildReceipt(input);
    assert.equal(r.totals.unverifiedMinor, 495000);
    assert.equal(r.totals.verifiedMinor, 0);
    const html = renderReceiptDocument(input);
    assert.match(html, /RECORDED — UNVERIFIED/);
    assert.doesNotMatch(html, /CONFIRMED<|Received — confirmed|Total paid/);
    assert.match(html, /Total recorded/);
  }
});

test('a payment request is never a receipt and lists no money received', () => {
  const input = { kind: 'payment_request', business, invoices: ELEVEN.map((k, i) => inv(i + 1, k)) };
  const r = buildReceipt(input);
  assert.equal(r.title, 'PAYMENT REQUEST — NOT A RECEIPT');
  assert.equal(r.totals.outstandingMinor, 725000);
  const html = renderReceiptDocument(input);
  assert.match(html, /NOT A RECEIPT/);
  assert.match(html, /Amount due/);
  assert.doesNotMatch(html, /Total paid|Received|CONFIRMED|Paid at/);
  assert.throws(() => buildReceipt({ ...input, payments: [pay('TESTEEE006', 300, [[1, 300]])] }), /cannot list payments/);
});

test('customer details appear only when verified, and the phone is masked', () => {
  const base = { kind: 'receipt', business, invoices: [inv(1, 500)], payments: [pay('TESTFFF007', 500, [[1, 500]])] };
  assert.doesNotMatch(renderReceiptDocument({ ...base, customer: { name: 'Jane', phone: '0712345678' } }), /Jane|0712/);
  const html = renderReceiptDocument({ ...base, customer: { name: 'Jane', phone: '0712345678', verified: true } });
  assert.match(html, /Jane/);
  assert.match(html, /0712\*\*\*678/);
  assert.doesNotMatch(html, /0712345678/);
  assert.doesNotMatch(renderReceiptDocument(base), /Customer:/);
  assert.equal(maskPhone('123'), '');
});

test('rejects duplicates, bad amounts, missing references and mismatched allocations', () => {
  const ok = { kind: 'receipt', business, invoices: [inv(1, 500), inv(2, 300)], payments: [pay('TESTGGG008', 800, [[1, 500], [2, 300]])] };
  const bad = (patch, pattern) => assert.throws(() => buildReceipt({ ...ok, ...patch }), pattern);
  bad({ invoices: [inv(1, 500), inv(1, 500)] }, /Duplicate invoice/);
  bad({ invoices: [inv(1, 500), { invoiceNumber: 'inv-test-000001', totalMinor: 100 }] }, /Duplicate invoice/);
  for (const amount of [0, -100, 12.5, '500', NaN]) bad({ invoices: [{ invoiceNumber: 'X', totalMinor: amount }] }, /positive whole number/);
  bad({ payments: [pay('', 800, [[1, 500], [2, 300]])] }, /receipt reference is required/);
  bad({ payments: [{ ...pay('X', 800, [[1, 500], [2, 300]]), reference: undefined }] }, /receipt reference is required/);
  bad({ payments: [pay('SHORT', 800, [[1, 500], [2, 300]])] }, /10 letters and digits/);
  bad({ payments: [pay('TESTGGG008', 500, [[1, 500]]), pay('TESTGGG008', 300, [[2, 300]])] }, /Duplicate payment reference/);
  bad({ payments: [pay('TESTGGG008', 600, [[1, 600]])] }, /exceed the invoice total/);
  // Allocation totals must equal the payment exactly, in both directions.
  bad({ payments: [pay('TESTGGG008', 700, [[1, 500], [2, 300]])] }, /allocations total KES 800\.00 but the payment is KES 700\.00/);
  bad({ payments: [pay('TESTGGG008', 900, [[1, 500], [2, 300]])] }, /allocations total KES 800\.00 but the payment is KES 900\.00/);
  bad({ payments: [pay('TESTGGG008', 500, [[1, 250], [1, 250]])] }, /allocated twice/);
  bad({ payments: [pay('TESTGGG008', 500, [[9, 500]])] }, /unknown invoice/);
  bad({ payments: [pay('TESTGGG008', 800, [])] }, /no invoice allocations/);
  bad({ payments: [] }, /needs at least one payment/);
  bad({ payments: [{ ...pay('TESTGGG008', 800, [[1, 500], [2, 300]]), method: 'crypto' }] }, /unknown payment method/);
  bad({ business: {} }, /Business name/);
  bad({ kind: 'invoice' }, /kind must be/);
  assert.doesNotThrow(() => buildReceipt(ok));
});

test('money formatting stays in integer cents', () => {
  assert.equal(money(725000), 'KES 7,250.00');
  assert.equal(money(5), 'KES 0.05');
  assert.equal(money(495000), 'KES 4,950.00');
});

test('untrusted text is escaped', () => {
  const html = renderReceiptDocument({ kind: 'payment_request', business: { name: '<img src=x onerror=alert(1)>' }, invoices: [inv(1, 100)] });
  assert.doesNotMatch(html, /<img/);
});

test('PDF is written offline and an existing file is never overwritten', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soft-receipt-'));
  const out = path.join(dir, 'r.pdf');
  const input = { kind: 'receipt', business, invoices: ELEVEN.map((k, i) => inv(i + 1, k)), payments: [pay('TESTHHH009', 7250, ELEVEN.map((k, i) => [i + 1, k]))] };
  await writeReceiptPdf(input, out);
  const bytes = fs.readFileSync(out);
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.ok(bytes.length > 5000);
  await assert.rejects(writeReceiptPdf(input, out), /already exists/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only a mobile-money provider confirms; cash is received; card and bank stay staff-recorded', () => {
  const one = (method, verified, reference) => renderReceiptDocument({ kind: 'receipt', business, invoices: [inv(1, 500)],
    payments: [pay(reference, 500, [[1, 500]], { method, verified })] });
  assert.match(one('mpesa', true, 'TESTMET001'), /M-Pesa<div><span class="ok">CONFIRMED/);
  assert.match(one('airtel', true, 'AIRTEL0001'), /Airtel Money<div><span class="ok">CONFIRMED/);
  const cash = one('cash', true, 'Cash payment');
  assert.match(cash, /RECEIVED \(CASH\)/); assert.match(cash, /Received — cash/); assert.doesNotMatch(cash, /CONFIRMED|UNVERIFIED/);
  for (const [method, reference] of [['card', 'VISA-1234'], ['bank_transfer', 'EFT-99']]) {
    const html = one(method, true, reference);
    assert.match(html, /RECORDED — UNVERIFIED/, `${method} marked verified:true must still read as staff-recorded`);
    assert.doesNotMatch(html, /CONFIRMED<|Total paid/);
  }
  for (const method of ['mpesa', 'airtel', 'cash', 'card', 'bank_transfer']) {
    assert.match(one(method, undefined, method === 'mpesa' ? 'TESTMET002' : 'Ref 1'), /RECORDED — UNVERIFIED/, `${method} with no flag`);
  }
});

test('invoices sort numerically, references keep their case, and the number never uses an invented label', () => {
  const r = buildReceipt({ kind: 'receipt', business, invoices: [inv(10, 100), inv(2, 100), inv(1, 100)].map(i => ({ ...i, invoiceNumber: i.invoiceNumber.replace(/0+(\d+)$/, '$1') })),
    payments: [pay('Cash payment', 300, [[10, 100], [2, 100], [1, 100]].map(([n, k]) => [n, k]), { method: 'cash' })].map(p => ({ ...p,
      allocations: p.allocations.map(a => ({ ...a, invoiceNumber: a.invoiceNumber.replace(/0+(\d+)$/, '$1') })) })) });
  assert.deepEqual(r.invoices.map(i => i.invoiceNumber), ['INV-TEST-1', 'INV-TEST-2', 'INV-TEST-10']);
  assert.deepEqual(r.payments[0].invoiceNumbers, ['INV-TEST-1', 'INV-TEST-2', 'INV-TEST-10']);
  assert.equal(r.payments[0].reference, 'Cash payment');
  assert.equal(r.number, 'SR-INV-TEST-1');
});
