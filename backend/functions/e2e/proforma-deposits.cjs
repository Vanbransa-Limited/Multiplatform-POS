'use strict';
const assert = require('node:assert/strict');
require('../../../scripts/lib/test-target.cjs').emulatorTestTarget();
assert.equal(Number(process.versions.node.split('.')[0]), 22);
const { db } = require('../lib/lib/firebase');
const { Timestamp } = require('firebase-admin/firestore');
const { issueProforma, payProforma } = require('../lib/modules/proformas');
const { standardReceiptPolicy } = require('../lib/shared/receipt-policy');
const repair = require('../../../scripts/reconcile-austria-deposit-20261210.cjs');
const tenantId = 'deposit-emulator-tenant', branchId = 'deposit-emulator-branch';
const auth = tenant => ({ token: { tenant_id: tenant || tenantId, staff_id: 'deposit-cashier', staff_role: 'owner' } });
const invoice = number => ({ business: { name: 'Demo' }, client: { name: 'Demo Event' }, number,
  date: '2026-12-07', dueDate: '2026-12-10', bank: {}, lines: [{ description: 'Event catering', qty: 1, unitMinor: 7050000 }], discountMinor: 0 });
const issue = number => issueProforma.run({ auth: auth(), data: { requestId: number, branchId, invoice: invoice(number) } });
const pay = (id, amountMinor, requestId, reference = requestId, method = 'bank_transfer', extra = {}, identity = auth()) =>
  payProforma.run({ auth: identity, data: { proformaId: id, amountMinor, requestId, reference, method, ...extra } });
const ledger = async id => (await db.collection('payments').where('proformaId', '==', id).get()).docs;
async function main() {
  const seed = db.batch();
  seed.set(db.doc(`tenants/${tenantId}`), { status: 'active' });
  seed.set(db.doc(`branches/${branchId}`), { tenantId, status: 'active' });
  seed.set(db.doc(`tenant_settings/${tenantId}`), { acceptedPaymentMethods: ['bank_transfer', 'mpesa', 'cash', 'card'] });
  seed.set(db.doc(`mpesa_receipt_controls/${tenantId}`), standardReceiptPolicy(tenantId, [branchId], 'emulator-deposit-policy'));
  await seed.commit();
  const first = await issue('DEPOSIT-REPLAY');
  const original = (await db.doc(`proformas/${first.id}`).get()).data().invoice;
  for (const amount of [0, -1, 1.5, 7050001]) await assert.rejects(pay(first.id, amount, `bad-${amount}`));
  await assert.rejects(pay(first.id, 4000000, 'foreign', 'FOREIGN', 'bank_transfer', {}, auth('other-tenant')), /not found/);
  const replays = await Promise.all(Array.from({ length: 3 }, () => pay(first.id, 4000000, 'deposit-1', 'BANK-DEPOSIT')));
  assert.ok(replays.every(row => row.outstandingMinor === 3050000));
  assert.equal((await ledger(first.id)).length, 1);
  let saved = (await db.doc(`proformas/${first.id}`).get()).data();
  assert.equal(saved.paymentStatus, 'partial'); assert.equal(saved.paidMinor, 4000000); assert.equal(saved.outstandingMinor, 3050000);
  assert.deepEqual(saved.invoice, original); assert.equal(saved.paidAt, undefined);
  await assert.rejects(pay(first.id, 1, 'deposit-1', 'BANK-DEPOSIT'), /already used/);
  await assert.rejects(pay(first.id, 3050000, 'different-id', 'bank-deposit'), /already recorded/);
  assert.equal((await pay(first.id, 3050000, 'balance-1', 'BANK-BALANCE')).paymentStatus, 'paid');
  assert.equal((await ledger(first.id)).reduce((sum, row) => sum + row.data().amountMinor, 0), 7050000);

  const racing = await issue('DEPOSIT-RACE');
  const race = await Promise.allSettled([pay(racing.id, 4000000, 'racer-a'), pay(racing.id, 4000000, 'racer-b')]);
  assert.equal(race.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal((await ledger(racing.id)).length, 1);
  assert.equal((await db.doc(`proformas/${racing.id}`).get()).data().outstandingMinor, 3050000);
  const duplicate = await issue('DEPOSIT-SAME-REFERENCE');
  const duplicateRace = await Promise.allSettled([pay(duplicate.id, 2000000, 'dup-a', 'ONE-TRANSFER'), pay(duplicate.id, 2000000, 'dup-b', 'ONE-TRANSFER')]);
  assert.equal(duplicateRace.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal((await ledger(duplicate.id)).length, 1);

  const linked = await issue('DEPOSIT-LINKED');
  await db.doc(`proformas/${linked.id}`).update({ linkedSaleId: 'deposit-linked-sale' });
  await db.doc('sales/deposit-linked-sale').set({ tenantId, branchId, proformaId: linked.id, status: 'completed' });
  await db.doc('payments/deposit-linked-credit').set({ tenantId, saleId: 'deposit-linked-sale', method: 'credit', amountMinor: 7050000 });
  await pay(linked.id, 4000000, 'linked-deposit');
  assert.equal((await db.doc('payments/deposit-linked-credit').get()).data().amountMinor, 3050000);
  assert.equal((await db.doc('payments/deposit-linked-credit').get()).data().settledAt, undefined);
  await pay(linked.id, 3050000, 'linked-balance');
  assert.ok((await db.doc('payments/deposit-linked-credit').get()).data().settledAt);
  assert.equal((await ledger(linked.id)).filter(row => row.data().method !== 'credit').length, 2);

  const manual = await issue('DEPOSIT-MANUAL-MPESA');
  await pay(manual.id, 4000000, 'manual-deposit', 'DEP6Q7X8V9', 'mpesa', { receiptAmountMinor: 4000000 });
  const manualRows = await ledger(manual.id);
  assert.equal(manualRows[0].data().verified, false);
  assert.equal(manualRows[0].data().amountMinor, 4000000);
  await assert.rejects(pay(manual.id, 100, 'reuse-manual', 'DEP6Q7X8V9', 'mpesa', { receiptAmountMinor: 5000000 }));
  const foreignBranch = await issue('DEPOSIT-FOREIGN-BRANCH');
  await db.doc(`proformas/${foreignBranch.id}`).update({ branchId: 'deposit-foreign-branch' });
  await db.doc('branches/deposit-foreign-branch').set({ tenantId: 'other-tenant', status: 'active' });
  await assert.rejects(pay(foreignBranch.id, 4000000, 'wrong-branch'), /branch is unavailable/);

  // Exercise the exact incident repair only inside this demo emulator.
  const paidAt = Timestamp.fromDate(new Date('2026-12-09T13:06:59.961Z'));
  await db.doc(`branches/${repair.branchId}`).set({ tenantId: repair.tenantId, status: 'active' });
  await db.doc(`proformas/${repair.proformaId}`).set({ tenantId: repair.tenantId, branchId: repair.branchId,
    invoice: { number: 'PF-261207-01', client: { name: 'AUSTRIA EMBASSY' }, dueMinor: 7050000 }, paymentStatus: 'paid', paidAt });
  await db.doc(`payments/${repair.paymentId}`).set({ tenantId: repair.tenantId, branchId: repair.branchId,
    proformaId: repair.proformaId, method: 'bank_transfer', reference: repair.reference, amountMinor: 7050000, status: 'completed', verified: false, paidAt });
  const preview = await repair.reconcile(db);
  assert.equal((await db.doc(`reconciliation_archives/${repair.archiveId}`).get()).exists, false);
  await assert.rejects(repair.reconcile(db, { apply: true, expectedHash: '0'.repeat(64) }), /Records changed/);
  await Promise.all([1, 2].map(() => repair.reconcile(db, { apply: true, expectedHash: preview.hash })));
  const corrected = (await db.doc(`proformas/${repair.proformaId}`).get()).data();
  assert.equal(corrected.paymentStatus, 'partial'); assert.equal(corrected.outstandingMinor, 3050000); assert.equal(corrected.paidAt, undefined);
  const correctedPayment = (await db.doc(`payments/${repair.paymentId}`).get()).data();
  assert.equal(correctedPayment.amountMinor, 4000000); assert.equal(correctedPayment.paidAt.toMillis(), paidAt.toMillis());
  assert.equal(correctedPayment.verified, false); assert.equal((await ledger(repair.proformaId)).length, 1);
  console.log('PASS: proforma deposits, retry safety, concurrent overpayment/duplicate prevention, linked receivables, manual receipt policy, tenant/branch isolation, and audited incident correction');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.terminate());
