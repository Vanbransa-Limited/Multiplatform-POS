'use strict';
// Owner/manager corrections against the real Firestore emulator: moving a
// typed M-Pesa payment to the right bill, then refunding a paid bill.
const assert = require('node:assert/strict');
if (process.env.GCLOUD_PROJECT !== 'demo-tokgut-pos' || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  throw Error('Run only against the local demo-tokgut-pos Firestore emulator');
}
const { db } = require('../lib/lib/firebase');
const { Timestamp } = require('firebase-admin/firestore');
const { movePayment, refundSale } = require('../lib/modules/sales/corrections');
const { readReceiptUsage } = require('../lib/shared/mpesa-receipt');
const { deterministicId } = require('../lib/shared/identifiers');

const T = 'corr-tenant', B = 'corr-branch', CODE = 'CORRMOVE01';
const as = (id, role) => ({ uid: `uid-${id}`, token: { tenant_id: T, staff_id: id, staff_role: role } });
const owner = as('corr-owner', 'owner');
const ledger = async saleId => (await db.collection('payments').where('saleId', '==', saleId).get()).docs.map(d => d.data());
const owed = rows => rows.filter(r => r.method === 'credit' && !r.settledAt && r.status !== 'voided').reduce((s, r) => s + r.amountMinor, 0);
const paid = rows => rows.filter(r => r.method !== 'credit' && r.status === 'completed').reduce((s, r) => s + r.amountMinor, 0);

async function main() {
  const now = Timestamp.now();
  const claimId = deterministicId('mpesa-receipt', `${T}:${CODE}`);
  const rows = {
    [`tenants/${T}`]: { status: 'active' },
    'staff/corr-owner': { tenantId: T, role: 'owner', status: 'active', authUid: 'uid-corr-owner' },
    'staff/corr-cashier': { tenantId: T, role: 'cashier', status: 'active', authUid: 'uid-corr-cashier' },
    'sales/corr-wrong': { tenantId: T, branchId: B, status: 'completed', totalMinor: 80000, invoiceNumber: 'INV-CORR-1' },
    'payments/corr-wrong-credit': { tenantId: T, saleId: 'corr-wrong', method: 'credit', amountMinor: 80000, status: 'completed', settledAt: now },
    'payments/corr-wrong-mpesa': { tenantId: T, branchId: B, saleId: 'corr-wrong', method: 'mpesa', amountMinor: 80000, reference: CODE,
      status: 'completed', source: 'sale_settlement', verified: false, paidAt: now },
    'sales/corr-right': { tenantId: T, branchId: B, status: 'completed', totalMinor: 80000, invoiceNumber: 'INV-CORR-2' },
    'payments/corr-right-credit': { tenantId: T, saleId: 'corr-right', method: 'credit', amountMinor: 80000, status: 'completed' },
    [`payment_receipt_claims/${claimId}`]: { tenantId: T, branchId: B, reference: CODE, amountSource: 'staff_recorded_receipt',
      limitMinor: 80000, allocatedMinor: 80000, targets: ['sale:corr-wrong'], verified: false },
    'stock_movements/corr-right_movement_01': { tenantId: T, branchId: B, productId: 'wine', location: 'HOUSE', type: 'SALE', qty: -2, referenceId: 'corr-right' },
    [`stock_balances/${B}_wine_HOUSE`]: { tenantId: T, branchId: B, productId: 'wine', location: 'HOUSE', qty: 5 },
    // The same line, finished off from the Store.
    'stock_movements/corr-right_movement_02': { tenantId: T, branchId: B, productId: 'wine', location: 'STORE', type: 'SALE', qty: -3, referenceId: 'corr-right' },
    [`stock_balances/${B}_wine_STORE`]: { tenantId: T, branchId: B, productId: 'wine', location: 'STORE', qty: 20 },
  };
  const batch = db.batch();
  for (const [path, data] of Object.entries(rows)) batch.set(db.doc(path), data);
  await batch.commit();

  await assert.rejects(movePayment.run({ auth: as('corr-cashier', 'cashier'), data: { paymentId: 'corr-wrong-mpesa', toSaleId: 'corr-right', reason: 'x' } }), /owner or manager/);

  const moved = await movePayment.run({ auth: owner, data: { paymentId: 'corr-wrong-mpesa', toSaleId: 'corr-right', reason: 'Belonged to INV-CORR-2' } });
  assert.equal(moved.toOutstandingMinor, 0);
  const [wrong, right] = [await ledger('corr-wrong'), await ledger('corr-right')];
  assert.deepEqual([owed(wrong), paid(wrong)], [80000, 0], 'the wrong bill owes again');
  assert.deepEqual([owed(right), paid(right)], [0, 80000], 'the right bill is paid');
  assert.deepEqual((await db.doc(`payment_receipt_claims/${claimId}`).get()).data().targets, ['sale:corr-right']);
  const usage = await db.runTransaction(tx => readReceiptUsage(tx, T, CODE));
  assert.equal(usage.payments.reduce((s, r) => s + r.amountMinor, 0), 80000, 'the receipt is counted once');

  // The right bill, now paid, is refunded with its two bottles put back.
  const refund = await refundSale.run({ auth: owner, data: { saleId: 'corr-right', reason: 'Returned unopened', refundMethod: 'cash', restock: true } });
  assert.deepEqual([refund.amountMinor, refund.restoredLines], [80000, 2]);
  assert.equal((await db.doc('sales/corr-right').get()).data().status, 'VOIDED');
  assert.ok((await ledger('corr-right')).every(r => r.status === 'voided'));
  assert.equal((await db.doc(`stock_balances/${B}_wine_HOUSE`).get()).data().qty, 7);
  assert.equal((await db.doc(`stock_balances/${B}_wine_STORE`).get()).data().qty, 23, 'each room gets back what it gave');
  const audits = (await db.collection('audit_logs').where('tenantId', '==', T).get()).docs.map(d => d.data().action).sort();
  assert.deepEqual(audits, ['payment.moved', 'sale.refunded']);
  console.log('[bill-corrections] move and refund verified');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
