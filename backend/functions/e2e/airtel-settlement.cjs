'use strict';
// Airtel Money settlement under real Firestore contention. Emulator only; invented IDs.
const assert = require('node:assert/strict');
if (process.env.GCLOUD_PROJECT !== 'demo-tokgut-pos'
  || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  throw Error('Run only against the local demo-tokgut-pos Firestore emulator.');
}
const { db } = require('../lib/lib/firebase');
const { settleSale, claimSalePayment } = require('../lib/modules/sales/settle');
const { deterministicId } = require('../lib/shared/identifiers');
const { printedBill } = require('../test/fixtures/printed-bill.cjs');

const branchId = 'airtel-branch';
const auth = (tenantId, staff) => ({ token: { tenant_id: tenantId, staff_id: staff, staff_role: 'cashier' } });
const saleId = (tenantId, uuid) => deterministicId('sale', `${tenantId}:${uuid}`);
const claimRef = (tenantId, reference) => db.doc(`airtel_references/${deterministicId('airtel-ref', `${tenantId}:${reference}`)}`);
const settle = (tenantId, uuid, reference, requestId, staff = requestId, checkoutId) => settleSale.run({ auth: auth(tenantId, staff),
  data: { saleUuid: uuid, reference, requestId, method: 'airtel_money', ...(checkoutId ? { checkoutId } : {}) } });
const settlements = async (tenantId, uuid) => (await db.collection('payments')
  .where('saleId', '==', saleId(tenantId, uuid)).where('source', '==', 'sale_settlement').get()).docs;

async function seed(tenantId, methods, sales) {
  const batch = db.batch();
  batch.set(db.doc(`tenant_settings/${tenantId}`), { acceptedPaymentMethods: methods });
  for (const [uuid, amountMinor] of sales) {
    batch.set(db.doc(`sales/${saleId(tenantId, uuid)}`), printedBill({ tenantId, branchId, totalMinor: amountMinor, status: 'COMPLETED' }));
    batch.set(db.doc(`payments/airtel-credit-${tenantId}-${uuid}`), { tenantId, saleId: saleId(tenantId, uuid), method: 'credit', amountMinor });
  }
  await batch.commit();
}

async function main() {
  const tenant = 'airtel-regression', other = 'airtel-regression-other', off = 'airtel-regression-off';
  await seed(tenant, ['cash', 'airtel_money'], [['race-a', 30000], ['race-b', 30000], ['replay', 30000], ['bill-1', 20000], ['bill-2', 10000], ['bill-out', 5000], ['twice', 30000]]);
  await seed(other, ['airtel_money'], [['race-a', 30000]]);
  await seed(off, ['cash'], [['race-a', 30000]]);

  // Two cashiers type the same Airtel ID on two different bills at once.
  const race = await Promise.allSettled([settle(tenant, 'race-a', 'TSTRACE0001', 'cashier-a'), settle(tenant, 'race-b', 'tstrace0001', 'cashier-b')]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1, 'exactly one bill is paid by one transfer');
  assert.match(race.find(r => r.status === 'rejected').reason.message, /already been recorded/);
  const winner = race.find(r => r.status === 'fulfilled').value;
  const claim = (await claimRef(tenant, 'TSTRACE0001').get()).data();
  assert.deepEqual(claim.settledSaleIds, [winner.saleId]);
  assert.deepEqual(claim.paymentIds, [winner.paymentId]);
  const paid = [...await settlements(tenant, 'race-a'), ...await settlements(tenant, 'race-b')];
  assert.equal(paid.length, 1, 'the claim and the payment commit together or not at all');
  assert.equal(paid[0].data().method, 'airtel_money');
  assert.equal(paid[0].data().verified, false);
  console.log('PASS: concurrent use of one Airtel ID on two bills records exactly one payment and one claim');

  // A lost response replayed four times at once is still one payment.
  const replays = await Promise.all(Array.from({ length: 4 }, () => settle(tenant, 'replay', 'TSTREPLAY01', 'lost-response', 'one-cashier')));
  assert.ok(replays.every(result => result.paymentId === replays[0].paymentId));
  assert.equal((await settlements(tenant, 'replay')).length, 1);
  assert.deepEqual((await claimRef(tenant, 'TSTREPLAY01').get()).data().settledSaleIds, [saleId(tenant, 'replay')]);
  console.log('PASS: identical concurrent Airtel retries return the first settlement');

  // One bill's rounds settled at the same moment with one transfer: both pay, the claim lists both, nothing else joins.
  await claimSalePayment.run({ auth: auth(tenant, 'table-cashier'), data: { saleUuids: ['bill-1', 'bill-2'], checkoutId: 'table-bill' } });
  const rounds = await Promise.all([settle(tenant, 'bill-1', 'TSTBILL0001', 'table-bill-0', 'table-cashier', 'table-bill'),
    settle(tenant, 'bill-2', 'TSTBILL0001', 'table-bill-1', 'table-cashier', 'table-bill')]);
  assert.deepEqual(rounds.map(r => r.settledMinor), [20000, 10000]);
  assert.deepEqual([...(await claimRef(tenant, 'TSTBILL0001').get()).data().settledSaleIds].sort(), [saleId(tenant, 'bill-1'), saleId(tenant, 'bill-2')].sort());
  await assert.rejects(settle(tenant, 'bill-out', 'TSTBILL0001', 'outsider', 'table-cashier', 'table-bill'), /already been recorded/);
  assert.equal((await settlements(tenant, 'bill-out')).length, 0);
  console.log('PASS: concurrent rounds of one bill share one Airtel transfer, and no other bill can join it');

  // The same sale, two request ids at once: exactly one payment.
  const twice = await Promise.allSettled([settle(tenant, 'twice', 'TSTTWICE001', 'first-try'), settle(tenant, 'twice', 'TSTTWICE001', 'second-try')]);
  assert.equal(twice.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await settlements(tenant, 'twice')).length, 1);
  assert.equal((await claimRef(tenant, 'TSTTWICE001').get()).data().paymentIds.length, 1);
  console.log('PASS: one sale settled under two request ids at once records one payment');

  // Another business may hold the same ID; a disabled business records nothing.
  assert.equal((await settle(other, 'race-a', 'TSTRACE0001', 'other-request')).settledMinor, 30000);
  await assert.rejects(settle(off, 'race-a', 'TSTOFF00001', 'off-request'), /not enabled Airtel Money/);
  assert.equal((await claimRef(off, 'TSTOFF00001').get()).exists, false);
  assert.equal((await settlements(off, 'race-a')).length, 0);
  console.log('PASS: Airtel claims are per business, and refused where Airtel is not enabled');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
