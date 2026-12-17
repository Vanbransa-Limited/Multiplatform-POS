import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentMethodKey, paymentEvidence, ledgerEvidence, combinedEvidence, EVIDENCE_LABEL, invoicePaymentStatus, invoicePaymentDetails } from './payment-evidence.js';

test('ledger method names map to one key', () => {
  for (const [raw, key] of [['MPESA', 'mpesa'], ['M-Pesa', 'mpesa'], ['mpesa_stk', 'mpesa'], ['CASH', 'cash'], ['card', 'card'],
    ['BANK TRANSFER', 'bank_transfer'], ['bank_transfer', 'bank_transfer'], ['AIRTEL_MONEY', 'airtel'], ['', '']]) {
    assert.equal(paymentMethodKey(raw), key, raw);
  }
});

test('an explicit answer decides; only mobile money can be confirmed', () => {
  assert.equal(paymentEvidence('mpesa', true), 'confirmed');
  assert.equal(paymentEvidence('airtel', true), 'confirmed');
  assert.equal(paymentEvidence('cash', true), 'cash');
  for (const method of ['card', 'bank_transfer', 'other']) assert.equal(paymentEvidence(method, true), 'recorded');
  for (const verified of [undefined, null, false, 1, 'true']) assert.equal(paymentEvidence('mpesa', verified), 'recorded');
});

test('offline device values: 1/true and 0/false are answers, null is unknown', () => {
  assert.equal(ledgerEvidence({ method: 'MPESA', verified: true }), 'confirmed');
  assert.equal(ledgerEvidence({ method: 'MPESA', verified: undefined }), 'recorded');
  assert.equal(ledgerEvidence({ method: 'MPESA', verified: null }), 'recorded');
  assert.equal(ledgerEvidence({ method: 'CASH', verified: 0 }), 'recorded');
  assert.equal(ledgerEvidence({ method: 'CASH', verified: null }), 'cash');
  assert.equal(ledgerEvidence({ method: 'CARD', verified: true }), 'recorded');
});

test('portions of one payment are only as proven as the weakest', () => {
  assert.equal(combinedEvidence('confirmed', 'confirmed'), 'confirmed');
  assert.equal(combinedEvidence('confirmed', 'recorded'), 'recorded');
  assert.equal(combinedEvidence('cash', 'confirmed'), 'recorded');
  assert.deepEqual(Object.keys(EVIDENCE_LABEL).sort(), ['cash', 'confirmed', 'recorded']);
});

// Device ledger rows as the Orders invoice reads them: KES amounts, verified 1 | 0 | null.
const row = (method, amount, verified = null, extra = {}) => ({ method, amount, verified, reference: '', ...extra });

test('invoice status: an unpaid bill is UNPAID with the whole total due, even with a credit row', () => {
  assert.deepEqual(invoicePaymentStatus(50000, []), { label: 'UNPAID', receivedMinor: 0, outstandingMinor: 50000, unverifiedMinor: 0 });
  assert.equal(invoicePaymentStatus(50000, [row('CREDIT', 500, 1)]).label, 'UNPAID');
  assert.equal(invoicePaymentStatus(50000, [row('PROFORMA', 500, 0)]).label, 'UNPAID');
});

test('invoice status: a COMPLETED credit or proforma sale with no money received is UNPAID, whatever the paid flag says', () => {
  for (const method of ['CREDIT', 'PROFORMA', 'credit']) {
    assert.deepEqual(invoicePaymentStatus(50000, [row(method, 500, method === 'PROFORMA' ? 0 : 1)], { paid: true }),
      { label: 'UNPAID', receivedMinor: 0, outstandingMinor: 50000, unverifiedMinor: 0 }, method);
  }
  // Settled on the server but its settlement payment not yet on this device: recorded, never confirmed or owed.
  assert.deepEqual(invoicePaymentStatus(50000, [row('CREDIT', 500, 1, { settled_at: '2026-12-13T20:00:00Z' })], { paid: true }),
    { label: EVIDENCE_LABEL.recorded, receivedMinor: 0, outstandingMinor: 0, unverifiedMinor: 0 });
  // Part-settled: the credit row holds the remainder, the money row what arrived.
  assert.deepEqual(invoicePaymentStatus(100000, [row('CREDIT', 400, 1), row('MPESA', 600, 1)], { paid: true }),
    { label: 'PARTIALLY PAID', receivedMinor: 60000, outstandingMinor: 40000, unverifiedMinor: 0 });
});

test('invoice status: a settled credit or proforma receivable is paid by the payment that settled it, never owed', () => {
  const at = '2026-12-13T20:00:00Z';
  for (const method of ['CREDIT', 'PROFORMA']) {
    // How receipt-settlement.js leaves a fully paid receivable: settled_at stamped, the money its own row.
    assert.deepEqual(invoicePaymentStatus(50000, [row(method, 500, 0, { settled_at: at }), row('MPESA', 500, 1, { reference: 'TESTSET001' })], { paid: true }),
      { label: 'PAID & CONFIRMED', receivedMinor: 50000, outstandingMinor: 0, unverifiedMinor: 0 }, method);
    assert.equal(invoicePaymentStatus(50000, [row(method, 500, 0, { settled_at: at }), row('MPESA', 500, 0)], { paid: true }).label, EVIDENCE_LABEL.recorded, method);
  }
});

test('invoice status: fully paid and provider-confirmed, or counted cash, is PAID & CONFIRMED', () => {
  assert.deepEqual(invoicePaymentStatus(140000, [row('MPESA', 1400, 1, { reference: 'TESTGRD001' })], { paid: true }),
    { label: 'PAID & CONFIRMED', receivedMinor: 140000, outstandingMinor: 0, unverifiedMinor: 0 });
  assert.equal(invoicePaymentStatus(25000, [row('CASH', 250, 1)], { paid: true }).label, 'PAID & CONFIRMED');
});

test('invoice status: a typed or unknown M-Pesa code, or a card slip, stays RECORDED — UNVERIFIED', () => {
  for (const r of [row('MPESA', 700, 0, { reference: 'TESTGRD006' }), row('MPESA', 700, null, { provider_txn_id: 'TYPED1' }), row('CARD', 700, 1)]) {
    const s = invoicePaymentStatus(70000, [r], { paid: true });
    assert.equal(s.label, EVIDENCE_LABEL.recorded, r.method);
    assert.equal(s.unverifiedMinor, 70000);
  }
  // The paid flag alone proves nothing: no received row on this device is never "confirmed".
  assert.equal(invoicePaymentStatus(70000, [], { paid: true }).label, EVIDENCE_LABEL.recorded);
});

test('invoice status: a partial payment shows what was received and what is still due', () => {
  const s = invoicePaymentStatus(100000, [row('CASH', 400, 1), row('MPESA', 300, 0), row('CREDIT', 300, 0)]);
  assert.deepEqual(s, { label: 'PARTIALLY PAID', receivedMinor: 70000, outstandingMinor: 30000, unverifiedMinor: 30000 });
});

test('invoice status: several payments add up in cents; a settled receivable is not counted twice', () => {
  const rows = [row('CASH', 0.1, 1), row('CASH', 0.2, 1), row('MPESA', 999.7, 1), row('CREDIT', 1000, 1, { settled_at: '2026-12-13T20:00:00Z' })];
  assert.deepEqual(invoicePaymentStatus(100000, rows, { paid: true }), { label: 'PAID & CONFIRMED', receivedMinor: 100000, outstandingMinor: 0, unverifiedMinor: 0 });
  const mixed = invoicePaymentStatus(100000, [row('CASH', 500, 1), row('MPESA', 500, 0)], { paid: true });
  assert.equal(mixed.label, EVIDENCE_LABEL.recorded);
  assert.equal(mixed.unverifiedMinor, 50000);
  assert.equal(invoicePaymentStatus(100000, rows, { paid: false, voided: true }).label, 'VOIDED');
});

// Device rows as catalogue.js pulls them from main's server ledger: amounts in KES, no status field.
test('invoice status: a moved-away payment (amount 0) is not money; the reopened receivable makes the bill UNPAID', () => {
  const rows = [{ method: 'MPESA', amount: 0, verified: 1 }, { method: 'CREDIT', amount: 300, settled_at: null }];
  assert.deepEqual(invoicePaymentStatus(30000, rows, { paid: false }), { label: 'UNPAID', receivedMinor: 0, outstandingMinor: 30000, unverifiedMinor: 0 });
});

test('invoice status: a refunded bill is VOIDED, never paid', () => {
  assert.equal(invoicePaymentStatus(30000, [{ method: 'MPESA', amount: 300, verified: 1 }], { paid: true, voided: true }).label, 'VOIDED');
});

test('invoice status: a proforma deposit is PARTIALLY PAID with the balance due; once the balance is paid it is PAID & CONFIRMED', () => {
  const deposit = { method: 'MPESA', amount: 400, verified: 1 };
  assert.deepEqual(invoicePaymentStatus(100000, [{ method: 'CREDIT', amount: 600, settled_at: null }, deposit], { paid: false }),
    { label: 'PARTIALLY PAID', receivedMinor: 40000, outstandingMinor: 60000, unverifiedMinor: 0 });
  const done = invoicePaymentStatus(100000, [{ method: 'CREDIT', amount: 600, settled_at: '2026-12-11T19:00:00Z' }, deposit, { method: 'CASH', amount: 600 }], { paid: true });
  assert.deepEqual(done, { label: 'PAID & CONFIRMED', receivedMinor: 100000, outstandingMinor: 0, unverifiedMinor: 0 });
});

// What the invoice prints beside its status: Payment Mode and Ref come from the same money rows as the status.
test('invoice payment details: a moved-away M-Pesa code is not printed as the source bill\'s payment', () => {
  // movePayment leaves the source row at amountMinor 0 with status 'moved'; catalogue.js pulls it as below (no status field).
  const movedAway = { id: 'mv-wrong-mpesa', sale_id: 'mv-wrong', method: 'MPESA', amount: 0, reference: 'TESTMOV001', provider_txn_id: 'TESTMOV001', verified: 0, settled_at: null };
  const rows = [movedAway, { method: 'CREDIT', amount: 800, reference: '', settled_at: null }];
  assert.deepEqual(invoicePaymentStatus(80000, rows, { paid: false }), { label: 'UNPAID', receivedMinor: 0, outstandingMinor: 80000, unverifiedMinor: 0 });
  assert.deepEqual(invoicePaymentDetails(rows, { paid: false }), { mode: 'CREDIT', references: '' }, 'the moved code is not evidence for the source bill');
  assert.equal(rows[0].reference, 'TESTMOV001', 'the record itself is untouched');
  assert.deepEqual(invoicePaymentDetails([{ method: 'MPESA', amount: 800, reference: 'TESTMOV001', verified: 0 }], { paid: true }), { mode: 'MPESA', references: 'TESTMOV001' });
});

test('invoice payment details: a paid sale with no payment rows on this device says so, and invents no method', () => {
  assert.deepEqual(invoicePaymentStatus(50000, [], { paid: true }), { label: EVIDENCE_LABEL.recorded, receivedMinor: 0, outstandingMinor: 0, unverifiedMinor: 0 });
  assert.deepEqual(invoicePaymentDetails([], { paid: true }), { mode: 'Details not synced to this device', references: '' });
  const present = [{ method: 'CASH', amount: 200 }, { method: 'MPESA', amount: 300, reference: 'TESTSYN001', verified: 1 }];
  assert.equal(invoicePaymentStatus(50000, present, { paid: true }).label, 'PAID & CONFIRMED');
  assert.deepEqual(invoicePaymentDetails(present, { paid: true }), { mode: 'CASH, MPESA', references: 'TESTSYN001' });
  // An unpaid bill with nothing recorded is still plainly unpaid; a voided one names no method.
  assert.equal(invoicePaymentDetails([], { paid: false }).mode, 'UNPAID');
  assert.equal(invoicePaymentDetails([], { paid: true, voided: true }).mode, '\u2014');
});
