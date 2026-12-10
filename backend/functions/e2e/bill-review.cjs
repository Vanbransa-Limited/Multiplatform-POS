'use strict';
// A manager's bill review is a note in audit_logs and nothing else: who may
// write one, what happens on retries, and proof that no money record moves.
const assert = require('node:assert/strict');
if (process.env.GCLOUD_PROJECT !== 'demo-tokgut-pos' || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  throw Error('Run only against the local demo-tokgut-pos Firestore emulator');
}
const { db } = require('../lib/lib/firebase');
const { Timestamp } = require('firebase-admin/firestore');
const { recordBillReview } = require('../lib/modules/sales/bill-review');

const T = 'review-tenant', O = 'review-other-tenant', B = 'review-branch';
const MONEY = ['sales', 'payments', 'payment_receipt_claims', 'mpesa_payments', 'print_jobs', 'open_orders', 'table_sessions', 'customer_orders'];
const as = (staffId, role, tenant = T, uid = `uid-${staffId}`) => ({ uid, token: { tenant_id: tenant, staff_id: staffId, staff_role: role } });
const call = (auth, data) => recordBillReview.run({ auth, data });
const review = (patch = {}) => ({ requestId: `req-${'0'.repeat(16)}`, saleIds: ['rv-s1', 'rv-s2'], outcome: 'confirmed_paid',
  note: 'Customer 0712345678 showed the M-Pesa SMS', ...patch });

async function dump() {
  const out = {};
  for (const name of MONEY) {
    for (const doc of (await db.collection(name).get()).docs) out[`${name}/${doc.id}`] = JSON.stringify(doc.data());
  }
  return out;
}
const reviews = async () => (await db.collection('audit_logs').where('tenantId', '==', T).where('action', '==', 'bill.reviewed').get()).docs;

async function main() {
  const now = Timestamp.now();
  const staff = (id, role, extra = {}) => ({ tenantId: T, role, status: 'active', authUid: `uid-${id}`, name: id, ...extra });
  const rows = {
    [`tenants/${T}`]: { status: 'active' }, [`tenants/${O}`]: { status: 'active' }, 'tenants/review-closed': { status: 'suspended' },
    'staff/rv-owner': staff('rv-owner', 'owner'), 'staff/rv-manager': staff('rv-manager', 'manager'),
    'staff/rv-cashier': staff('rv-cashier', 'cashier'), 'staff/rv-gone': staff('rv-gone', 'manager', { status: 'inactive' }),
    'staff/rv-demoted': staff('rv-demoted', 'cashier'), 'staff/rv-elsewhere': staff('rv-elsewhere', 'manager', { tenantId: O }),
    'staff/rv-closed': staff('rv-closed', 'owner', { tenantId: 'review-closed' }),
    'sales/rv-s1': { tenantId: T, branchId: B, status: 'completed', totalMinor: 50000, invoiceNumber: 'INV-RV-1' },
    'payments/rv-p1': { tenantId: T, saleId: 'rv-s1', method: 'mpesa', amountMinor: 50000, reference: 'TESTREV001', status: 'completed', verified: false, paidAt: now },
    'sales/rv-s2': { tenantId: T, branchId: B, status: 'completed', totalMinor: 30000, invoiceNumber: 'INV-RV-2' },
    'payments/rv-p2': { tenantId: T, saleId: 'rv-s2', method: 'credit', amountMinor: 30000, status: 'completed' },
    'sales/rv-other': { tenantId: O, branchId: 'x', status: 'completed', totalMinor: 100, invoiceNumber: 'INV-OTHER' },
    'payment_receipt_claims/rv-claim': { tenantId: T, reference: 'TESTREV001', limitMinor: 50000, allocatedMinor: 50000, verified: false },
    'mpesa_payments/rv-attempt': { tenantId: T, status: 'ambiguous', settledSaleId: 'rv-s2', amountMinor: 30000 },
    'print_jobs/rv-job': { tenantId: T, status: 'printed' }, 'open_orders/rv-open': { tenantId: T, ref: 'T-1' },
  };
  const batch = db.batch();
  for (const [path, data] of Object.entries(rows)) batch.set(db.doc(path), data);
  await batch.commit();
  const before = await dump();

  // Refused: nobody, the wrong role, stale or forged identities, other businesses, bad input.
  const denied = /Only an (active )?owner or manager/;
  await assert.rejects(recordBillReview.run({ data: review() }), denied, 'unauthenticated');
  await assert.rejects(call(as('rv-cashier', 'cashier'), review()), denied, 'cashier');
  await assert.rejects(call(as('rv-cashier', 'manager'), review()), denied, 'cashier with a forged manager claim');
  await assert.rejects(call(as('rv-gone', 'manager'), review()), denied, 'deactivated manager');
  await assert.rejects(call(as('rv-demoted', 'manager'), review()), denied, 'demoted since the token was issued');
  await assert.rejects(call(as('rv-manager', 'manager', T, 'uid-someone-else'), review()), denied, 'token for a different sign-in');
  await assert.rejects(call(as('rv-elsewhere', 'manager'), review()), denied, 'staff record belongs to another business');
  await assert.rejects(call(as('rv-manager', 'manager', 'review-no-such-tenant'), review()), denied, 'unknown tenant');
  await assert.rejects(call(as('rv-closed', 'owner', 'review-closed'), review()), denied, 'suspended tenant');
  await assert.rejects(call(as('rv-owner', 'owner'), review({ saleIds: ['rv-s1', 'rv-other'] })), /not found in this business/, 'cross-tenant bill');
  await assert.rejects(call(as('rv-owner', 'owner'), review({ saleIds: ['rv-missing'] })), /not found/, 'missing bill');
  await assert.rejects(call(as('rv-owner', 'owner'), review({ saleIds: Array.from({ length: 21 }, (_, i) => `rv-s${i}`) })), /between 1 and 20/);
  await assert.rejects(call(as('rv-owner', 'owner'), review({ outcome: 'mark_paid' })), /review outcomes/);
  await assert.rejects(call(as('rv-owner', 'owner'), review({ note: 'x'.repeat(501) })), /at most 500/);
  assert.equal((await reviews()).length, 0, 'a refused request leaves no audit row');

  // Accepted: exactly one row, server-read figures, masked note.
  const first = await call(as('rv-owner', 'owner'), review());
  assert.equal(first.replayed, false);
  let rowsNow = await reviews();
  assert.equal(rowsNow.length, 1);
  const entry = rowsNow[0].data();
  assert.equal(rowsNow[0].id, first.reviewId);
  assert.equal(entry.actorStaffId, 'rv-owner'); assert.equal(entry.actorRole, 'owner'); assert.equal(entry.branchId, B);
  assert.deepEqual(entry.entityIds, ['rv-s1', 'rv-s2']);
  assert.equal(entry.metadata.outcome, 'confirmed_paid');
  assert.equal(entry.metadata.note, 'Customer •••678 showed the M-Pesa SMS');
  assert.ok(!JSON.stringify(entry).includes('0712345678'));
  const s2 = entry.metadata.bills.find(b => b.saleId === 'rv-s2');
  assert.equal(s2.outstandingMinor, 30000, '"confirmed paid" is recorded against a bill the ledger still shows unpaid');
  assert.equal(entry.metadata.bills.find(b => b.saleId === 'rv-s1').payments[0].verified, false);
  assert.equal(entry.metadata.bills.find(b => b.saleId === 'rv-s2').payments[0].verified, null, 'an absent flag is recorded as absent, not as verified');

  // Retries: the same request replays; a different review under that id is refused; nothing is overwritten.
  assert.deepEqual(await call(as('rv-owner', 'owner'), review()), { ...first, replayed: true });
  await assert.rejects(call(as('rv-owner', 'owner'), review({ note: 'something else' })), /already used/);
  await assert.rejects(call(as('rv-manager', 'manager'), review()), /already used/, 'another reviewer cannot reuse the id');
  rowsNow = await reviews();
  assert.equal(rowsNow.length, 1);
  assert.equal(rowsNow[0].data().metadata.note, entry.metadata.note);

  // Two identical requests racing still make one row.
  const raced = await Promise.all([1, 2].map(() => call(as('rv-manager', 'manager'), review({ requestId: `req-${'1'.repeat(16)}`, outcome: 'escalate_to_owner', note: '' }))));
  assert.equal(raced[0].reviewId, raced[1].reviewId);
  assert.deepEqual(raced.map(r => r.replayed).sort(), [false, true]);
  assert.equal((await reviews()).length, 2);

  // No money record changed, however the review was worded.
  assert.deepEqual(await dump(), before);
  console.log(JSON.stringify({ billReview: 'passed', refusals: 14, oneRowPerReview: true, idempotent: true, raceSafe: true, masked: true, financialCollectionsUnchanged: Object.keys(before).length }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
