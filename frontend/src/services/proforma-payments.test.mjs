import test from 'node:test';
import assert from 'node:assert/strict';
import { proformaBalance, proformaPaymentAmount } from './proforma-payments.js';

test('payment amounts must be explicitly entered, positive, precise and within the remaining balance', () => {
  for (const value of ['', '0', '-1', '1e4', '40000.001', 'Infinity', '9007199254740991']) {
    assert.throws(() => proformaPaymentAmount(value, 7050000));
  }
  assert.equal(proformaPaymentAmount('40000', 7050000), 4000000);
  assert.equal(proformaPaymentAmount('30500.25', 3050025), 3050025);
  assert.throws(() => proformaPaymentAmount('30501', 3050000), /exceeds/);
});

test('an agreed deduction closes an invoice without counting as money received', () => {
  const invoice = { id: 'pf', tenantId: 'tenant', invoice: { dueMinor: 7050000 }, paymentStatus: 'paid', writtenOffMinor: 420000 };
  assert.deepEqual(proformaBalance(invoice), { totalMinor: 7050000, paidMinor: 6630000, outstandingMinor: 0, writtenOffMinor: 420000 });
});

test('only successful receipts from the same tenant and invoice reduce a proforma balance', () => {
  const invoice = { id: 'pf', tenantId: 'tenant', invoice: { dueMinor: 7050000 }, paymentStatus: 'partial' };
  const deposit = { tenantId: 'tenant', proformaId: 'pf', method: 'bank_transfer', amountMinor: 4000000, status: 'completed' };
  assert.deepEqual(proformaBalance(invoice, [deposit, { ...deposit, tenantId: 'other' },
    { ...deposit, proformaId: 'other' }, { ...deposit, status: 'reversed' }]),
  { totalMinor: 7050000, paidMinor: 4000000, outstandingMinor: 3050000 });
});
