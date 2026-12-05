'use strict';
// Reusable M-Pesa receipt balances (5 Dec 2026) on the demo emulator with invented codes.
const assert = require('node:assert/strict');
if (process.env.GCLOUD_PROJECT !== 'demo-tokgut-pos'
  || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  throw Error('Run only against the local demo-tokgut-pos Firestore emulator.');
}
const { db } = require('../lib/lib/firebase');
const { settleSale } = require('../lib/modules/sales/settle');
const { lookupMpesaReceipt } = require('../lib/modules/sales/receipt-balance');
const { correctReceiptTotal } = require('../lib/modules/sales/correct-receipt');
const { deterministicId } = require('../lib/shared/identifiers');
const { standardReceiptPolicy } = require('../lib/shared/receipt-policy');
const { printedBill } = require('../test/fixtures/printed-bill.cjs');

const T = 'reuse-tenant', B = 'reuse-branch', B2 = 'reuse-branch-2', OTHER = 'reuse-other-business';
const as = (role, staff = `reuse-${role}`, tenant = T) => ({ uid: staff, token: { tenant_id: tenant, staff_id: staff, staff_role: role } });
const saleId = (uuid, tenant = T) => deterministicId('sale', `${tenant}:${uuid}`);
const claimOf = async (code, tenant = T) => (await db.doc(`payment_receipt_claims/${deterministicId('mpesa-receipt', `${tenant}:${code}`)}`).get()).data();
const lookup = (code, branchId = B, auth = as('cashier')) => lookupMpesaReceipt.run({ auth, data: { reference: code, branchId } });
const settle = (uuid, code, { receiptAmountMinor, requestId = `${uuid}-${code}`, staff = 'reuse-cashier', tenant = T } = {}) =>
  settleSale.run({ auth: as('cashier', staff, tenant), data: { saleUuid: uuid, requestId, method: 'mpesa', reference: code,
    ...(receiptAmountMinor !== undefined ? { receiptAmountMinor } : {}) } });
async function bill(uuid, amountMinor, invoiceNumber, { branch = B, tenant = T } = {}) {
  await db.doc(`sales/${saleId(uuid, tenant)}`).set(printedBill({ tenantId: tenant, branchId: branch, totalMinor: amountMinor, status: 'COMPLETED', invoiceNumber }));
  await db.doc(`payments/credit-${tenant}-${uuid}`).set({ tenantId: tenant, saleId: saleId(uuid, tenant), method: 'credit', amountMinor });
}
async function owed(uuid) {
  const rows = await db.collection('payments').where('saleId', '==', saleId(uuid)).get();
  return rows.docs.map(doc => doc.data()).filter(row => row.method === 'credit' && !row.settledAt).reduce((sum, row) => sum + row.amountMinor, 0);
}
const ledger = async code => (await db.collection('payments').where('reference', '==', code).get()).docs.map(doc => doc.data());
const ledgerTotal = async code => (await ledger(code)).reduce((sum, row) => sum + row.amountMinor, 0);

async function main() {
  for (const [tenant, branches] of [[T, [B, B2]], [OTHER, ['reuse-other-branch']]]) {
    for (const branch of branches) await db.doc(`branches/${branch}`).set({ tenantId: tenant, status: 'active' });
    await db.doc(`mpesa_receipt_controls/${tenant}`).set(standardReceiptPolicy(tenant, branches, 'emulator-authorization'));
  }

  // 1. The incident: the bill amount (20,579) was typed as the receipt total (26,579).
  const code = 'TESTR26579';
  await bill('inv-a', 2057900, 'INV-TEST-004223');
  assert.deepEqual(await lookup(code), { reference: code, status: 'new' });
  await settle('inv-a', code, { receiptAmountMinor: 2057900 });
  let preview = await lookup(code);
  assert.deepEqual([preview.status, preview.receivedMinor, preview.allocatedMinor, preview.availableMinor], ['exhausted', 2057900, 2057900, 0]);
  assert.deepEqual(preview.allocations, [{ bill: 'INV-TEST-004223', amountMinor: 2057900 }]);
  await bill('inv-b', 600000, 'INV-TEST-004226');
  await assert.rejects(settle('inv-b', code, { receiptAmountMinor: 2657900 }), /recorded total of KES 20579\.00/, 'a cashier cannot raise the total');
  await assert.rejects(settle('inv-b', code), /no unallocated money left/);
  await assert.rejects(correctReceiptTotal.run({ auth: as('cashier'), data: { reference: code, totalMinor: 2657900, reason: 'x' } }), /Only the owner/);
  await assert.rejects(correctReceiptTotal.run({ auth: as('manager'), data: { reference: code, totalMinor: 2657900, reason: 'x' } }), /Only the owner/);
  await assert.rejects(correctReceiptTotal.run({ auth: as('owner'), data: { reference: code, totalMinor: 1000000, reason: 'Typed wrongly' } }), /already used on bills/);
  assert.equal((await claimOf(code)).limitMinor, 2057900, 'refused corrections change nothing');
  const corrected = await correctReceiptTotal.run({ auth: as('owner'), data: { reference: code, totalMinor: 2657900,
    reason: 'Staff entered the bill amount instead of the receipt amount' } });
  assert.deepEqual([corrected.fromMinor, corrected.totalMinor, corrected.availableMinor], [2057900, 2657900, 600000]);
  const correction = (await db.collection('audit_logs').where('tenantId', '==', T).where('action', '==', 'receipt.total_corrected').get()).docs.map(doc => doc.data());
  assert.equal(correction.length, 1);
  assert.deepEqual([correction[0].actorStaffId, correction[0].metadata.fromMinor, correction[0].metadata.toMinor, correction[0].metadata.allocatedMinor],
    ['reuse-owner', 2057900, 2657900, 2057900]);
  assert.equal((await owed('inv-a')), 0, 'the earlier bill is untouched by the correction');
  preview = await lookup(code);
  assert.deepEqual([preview.status, preview.receivedMinor, preview.allocatedMinor, preview.availableMinor, preview.verified], ['available', 2657900, 2057900, 600000, false]);
  console.log('PASS: a wrongly typed total is corrected only by the owner, audited, and leaves earlier bills unchanged');

  // 2. Two tills race for the KES 6,000 left with two KES 4,000 bills: never more than 6,000 is spent.
  await bill('race-1', 400000, 'INV-TEST-RACE-1'); await bill('race-2', 400000, 'INV-TEST-RACE-2');
  const raced = await Promise.allSettled([settle('race-1', code, { staff: 'reuse-till-1' }), settle('race-2', code, { staff: 'reuse-till-2' })]);
  const settled = raced.filter(row => row.status === 'fulfilled').map(row => row.value.settledMinor).sort((a, b) => b - a);
  for (const row of raced.filter(row => row.status === 'rejected')) assert.match(row.reason.message, /no unallocated money left/);
  assert.equal(settled.reduce((sum, value) => sum + value, 0), 600000);
  assert.equal(settled[0], 400000);
  assert.equal(await owed('race-1') + await owed('race-2'), 200000, 'the bill that got less keeps the rest owed');
  const claim = await claimOf(code);
  assert.deepEqual([claim.limitMinor, claim.allocatedMinor, claim.amountSource, claim.verified], [2657900, 2657900, 'reviewed_receipt', false]);
  assert.equal(await ledgerTotal(code), 2657900);
  preview = await lookup(code);
  assert.equal(preview.status, 'exhausted');
  assert.equal(preview.allocations[0].bill, 'INV-TEST-004223');
  assert.equal(preview.allocations.reduce((sum, row) => sum + row.amountMinor, 0), 2657900);
  await bill('inv-c', 10000, 'INV-TEST-THIRD');
  const before = JSON.stringify(await ledger(code));
  await assert.rejects(settle('inv-c', code), /no unallocated money left: recorded KES 26579\.00, already used KES 26579\.00/);
  assert.equal(JSON.stringify(await ledger(code)), before, 'a refused third use writes nothing');
  const audits = (await db.collection('audit_logs').where('tenantId', '==', T).where('action', '==', 'sale.settled').get()).docs
    .map(doc => doc.data()).filter(row => row.metadata.reference === code);
  assert.ok(audits.every(row => row.branchId === B && Number.isSafeInteger(row.metadata.receiptAvailableAfterMinor)));
  assert.deepEqual(audits.map(row => row.metadata.receiptAvailableAfterMinor).sort((a, b) => a - b).slice(0, 1), [0]);
  console.log('PASS: KES 26,579 = 20,579 + 6,000 across bills; racing tills never exceed it and a third use is refused');

  // 3. A partly used receipt pays the smaller of bill and balance.
  await bill('big', 1000000, 'INV-TEST-BIG'); await bill('first', 2057900, 'INV-TEST-FIRST'); await bill('small', 400000, 'INV-TEST-SMALL');
  await settle('first', 'TESTR00002', { receiptAmountMinor: 2657900 });
  const partial = await settle('big', 'TESTR00002');
  assert.deepEqual([partial.settledMinor, partial.outstandingMinor, partial.availableMinor], [600000, 400000, 0]);
  await bill('first-2', 2057900, 'INV-TEST-FIRST-2');
  await settle('first-2', 'TESTR00003', { receiptAmountMinor: 2657900 });
  const change = await settle('small', 'TESTR00003');
  assert.deepEqual([change.settledMinor, change.outstandingMinor, change.availableMinor], [400000, 0, 200000]);
  assert.equal((await lookup('TESTR00003')).availableMinor, 200000);
  console.log('PASS: 6,000 on a 10,000 bill leaves 4,000 owed; 4,000 from 6,000 leaves 2,000 on the receipt');

  // 4. Identical requests at once, and a retry after a lost response, record one payment.
  await bill('dup', 300000, 'INV-TEST-DUP');
  const dupes = await Promise.all(Array.from({ length: 5 }, () => settle('dup', 'TESTR00004', { receiptAmountMinor: 500000, requestId: 'same-request' })));
  assert.ok(dupes.every(row => row.paymentId === dupes[0].paymentId));
  assert.deepEqual(await settle('dup', 'TESTR00004', { receiptAmountMinor: 500000, requestId: 'same-request' }), dupes[0]);
  await assert.rejects(settle('dup', 'TESTR00004', { requestId: 'another-request' }), /Nothing is outstanding/);
  assert.equal((await claimOf('TESTR00004')).allocatedMinor, 300000);
  assert.equal(await ledgerTotal('TESTR00004'), 300000);
  console.log('PASS: duplicate and retried requests record one allocation');

  // 5. The two used-up receipts from the field reports (invented codes): recognised, explained, refused, unchanged.
  for (const [code0, amount, uuid, invoice] of [['TESTEX0700', 70000, 'ex-700', 'INV-TEST-004280'], ['TESTEX0300', 30000, 'ex-300', 'INV-TEST-004296']]) {
    await bill(uuid, amount, invoice);
    await settle(uuid, code0, { receiptAmountMinor: amount });
    const used = await lookup(code0);
    assert.deepEqual([used.status, used.receivedMinor, used.allocatedMinor, used.availableMinor, used.allocations],
      ['exhausted', amount, amount, 0, [{ bill: invoice, amountMinor: amount }]]);
    await bill(`${uuid}-next`, amount, `${invoice}-NEXT`);
    const claimBefore = JSON.stringify(await claimOf(code0));
    await assert.rejects(settle(`${uuid}-next`, code0), new RegExp(`already used KES ${(amount / 100).toFixed(2)} on ${invoice}`));
    await assert.rejects(settle(`${uuid}-next`, code0, { receiptAmountMinor: amount }), /no unallocated money left/);
    assert.equal(JSON.stringify(await claimOf(code0)), claimBefore);
    assert.equal(await owed(`${uuid}-next`), amount);
  }
  console.log('PASS: fully used 700 and 300 receipts are recognised with their bills and refused without writes');

  // 6. Other branches and businesses see nothing and spend nothing.
  await bill('b2-bill', 100000, 'INV-TEST-BRANCH-2', { branch: B2 });
  await assert.rejects(lookup('TESTR00003', B2), /another branch/);
  await assert.rejects(settle('b2-bill', 'TESTR00003'), /another branch/);
  await bill('foreign', 100000, 'INV-OTHER', { tenant: OTHER, branch: 'reuse-other-branch' });
  await assert.rejects(lookup('TESTR00003', 'reuse-other-branch', as('cashier', 'reuse-foreign', OTHER)), /another business/);
  await assert.rejects(settle('foreign', 'TESTR00003', { tenant: OTHER, staff: 'reuse-foreign', receiptAmountMinor: 200000 }), /another business/);
  await assert.rejects(lookup('TESTR00003', B, as('customer')), /Sign in/);
  await assert.rejects(lookupMpesaReceipt.run({ data: { reference: 'TESTR00003', branchId: B } }), /Sign in/);
  assert.equal((await lookup('TESTR00003')).availableMinor, 200000);
  console.log('PASS: other branches, other businesses and signed-out callers cannot see or spend a receipt');

  // 7. A Safaricom-confirmed receipt is reused at its confirmed total, stays verified and cannot be corrected.
  const confirmed = 'TESTC00001';
  await db.doc(`mpesa_c2b_events/${deterministicId('c2b', `confirmation:${confirmed}`)}`).set({ tenantId: T, branchIds: [B],
    disposition: 'manual_review', payload: { amountMinor: 500000 } });
  await bill('c-1', 300000, 'INV-TEST-C1'); await bill('c-2', 300000, 'INV-TEST-C2');
  assert.equal((await settle('c-1', confirmed)).verified, true);
  const second = await settle('c-2', confirmed);
  assert.deepEqual([second.verified, second.settledMinor, second.outstandingMinor, second.availableMinor], [true, 200000, 100000, 0]);
  assert.equal((await lookup(confirmed)).verified, true);
  await assert.rejects(correctReceiptTotal.run({ auth: as('owner'), data: { reference: confirmed, totalMinor: 900000, reason: 'x' } }), /confirmed this payment itself/);
  console.log('PASS: a Safaricom-confirmed receipt is reused at its confirmed total, stays verified and cannot be corrected');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
