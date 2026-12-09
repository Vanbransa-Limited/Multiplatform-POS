import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentMethodKey, paymentEvidence, ledgerEvidence, combinedEvidence, EVIDENCE_LABEL } from './payment-evidence.js';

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
