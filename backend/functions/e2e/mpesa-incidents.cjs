'use strict';
// Incidents of 3-4 Dec 2026 on the demo emulator with invented codes; never production.
const assert = require('node:assert/strict');
if (process.env.GCLOUD_PROJECT !== 'demo-tokgut-pos'
  || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  throw Error('Run only against the local demo-tokgut-pos Firestore emulator.');
}
const { db } = require('../lib/lib/firebase');
const { settleSale, claimSalePayment } = require('../lib/modules/sales/settle');
const { deterministicId } = require('../lib/shared/identifiers');
const { standardReceiptPolicy } = require('../lib/shared/receipt-policy');
const { printedBill } = require('../test/fixtures/printed-bill.cjs');

const tenantId = 'incident-tenant', branchId = 'incident-branch', otherBranch = 'incident-branch-2', otherTenant = 'incident-other';
const auth = (tenant = tenantId, staff = 'incident-staff') => ({ token: { tenant_id: tenant, staff_id: staff, staff_role: 'cashier' } });
const saleId = (uuid, tenant = tenantId) => deterministicId('sale', `${tenant}:${uuid}`);
const claimOf = async (code, tenant = tenantId) => (await db.doc(`payment_receipt_claims/${deterministicId('mpesa-receipt', `${tenant}:${code}`)}`).get()).data();
async function seedRound(uuid, amountMinor, { branch = branchId, tenant = tenantId } = {}) {
  await db.doc(`sales/${saleId(uuid, tenant)}`).set(printedBill({ tenantId: tenant, branchId: branch, totalMinor: amountMinor, status: 'COMPLETED' }));
  await db.doc(`payments/credit-${tenant}-${uuid}`).set({ tenantId: tenant, saleId: saleId(uuid, tenant), method: 'credit', amountMinor });
}
async function owed(uuids, tenant = tenantId) {
  let total = 0;
  for (const uuid of uuids) {
    const rows = await db.collection('payments').where('saleId', '==', saleId(uuid, tenant)).get();
    total += rows.docs.map(doc => doc.data()).filter(row => row.method === 'credit' && !row.settledAt).reduce((sum, row) => sum + row.amountMinor, 0);
  }
  return total;
}
const settle = (uuid, reference, receiptAmountMinor, checkoutId, { requestId = `${checkoutId}-${reference}-${uuid}`, staff, tenant } = {}) =>
  settleSale.run({ auth: auth(tenant, staff), data: { saleUuid: uuid, checkoutId, requestId, method: 'mpesa', reference, receiptAmountMinor } });
/** The Orders/Till sequence: reserve the exact bill, then settle each round from what the receipt has left. */
async function payBill(uuids, reference, receiptAmountMinor, checkoutId, expectedMinor) {
  const claim = await claimSalePayment.run({ auth: auth(), data: { saleUuids: uuids, checkoutId, method: 'mpesa', expectedMinor } });
  let applied = 0, available = Infinity;
  for (const uuid of uuids) {
    if (available <= 0) break;
    if (!(await owed([uuid]))) continue;
    const result = await settle(uuid, reference, receiptAmountMinor, checkoutId);
    applied += result.settledMinor; available = result.availableMinor;
  }
  return { due: claim.dueMinor, applied, available };
}
const ledgerTotal = async code => (await db.collection('payments').where('reference', '==', code).get())
  .docs.reduce((sum, doc) => sum + doc.data().amountMinor, 0);

async function main() {
  for (const [tenant, branches] of [[tenantId, [branchId, otherBranch]], [otherTenant, ['other-branch']]]) {
    for (const branch of branches) await db.doc(`branches/${branch}`).set({ tenantId: tenant, status: 'active' });
    await db.doc(`mpesa_receipt_controls/${tenant}`).set(standardReceiptPolicy(tenant, branches, 'emulator-authorization'));
  }

  // Incident A: Table 5 (KES 700 over two rounds) and Table 6 (KES 300) each clear with their own receipt.
  await seedRound('t5-r1', 40000); await seedRound('t5-r2', 30000);
  await seedRound('t5-released', 50000);
  // The till once swept a released bill at the same table into the payment. The server refuses
  // a reservation that differs from what the cashier was shown, before any money is allocated.
  await assert.rejects(claimSalePayment.run({ auth: auth(), data: { saleUuids: ['t5-r1', 't5-r2', 't5-released'],
    checkoutId: 'chk-t5-wide', method: 'mpesa', expectedMinor: 70000 } }), /amount due changed/);
  assert.equal(await claimOf('TESTA00001'), undefined);
  assert.deepEqual(await payBill(['t5-r1', 't5-r2'], 'TESTA00001', 70000, 'chk-t5', 70000), { due: 70000, applied: 70000, available: 0 });
  assert.equal(await owed(['t5-r1', 't5-r2']), 0);
  assert.equal(await owed(['t5-released']), 50000, 'the other bill keeps its own debt');
  await seedRound('t6-r1', 30000);
  assert.deepEqual(await payBill(['t6-r1'], 'TESTA00002', 30000, 'chk-t6', 30000), { due: 30000, applied: 30000, available: 0 });
  assert.equal(await owed(['t6-r1']), 0);
  // A repeated submission replays the first payment; reuse on another bill is refused.
  const replay = await settle('t6-r1', 'TESTA00002', 30000, 'chk-t6');
  assert.equal(replay.settledMinor, 30000);
  assert.equal(await ledgerTotal('TESTA00002'), 30000);
  await assert.rejects(settle('t5-released', 'TESTA00002', 30000, 'chk-reuse'), /no unallocated money left/);
  await assert.rejects(settle('t5-released', 'TESTA00001', 70000, 'chk-reuse'), /no unallocated money left/);
  assert.equal(await owed(['t5-released']), 50000);
  console.log('PASS: Table 5 / Table 6 receipts clear their own bills once, and only those bills');

  // Incident B: one KES 26,579 receipt pays KES 20,579 and then KES 6,000 on another debt.
  const code = 'TESTB00001';
  await seedRound('debt-1', 2057900); await seedRound('debt-2', 600000);
  await seedRound('debt-3', 600000); await seedRound('debt-x', 100);
  await seedRound('debt-branch2', 600000, { branch: otherBranch });
  assert.equal((await payBill(['debt-1'], code, 2657900, 'chk-d1', 2057900)).available, 600000);
  // The remaining value is not a new full-value receipt: the original total must be entered.
  await assert.rejects(settle('debt-2', code, 600000, 'chk-d2'), /recorded total of KES 26579.00/);
  await assert.rejects(settle('debt-branch2', code, 2657900, 'chk-b2'), /another branch/);
  await assert.rejects(settle('foreign', code, 2657900, 'chk-f', { tenant: otherTenant }), /Sale not found/);
  await seedRound('foreign', 600000, { tenant: otherTenant, branch: 'other-branch' });
  await assert.rejects(settle('foreign', code, 2657900, 'chk-f', { tenant: otherTenant }), /another business/);
  // Two tills race for the KES 6,000 left: exactly one wins, the other is told nothing is left.
  await Promise.all(['debt-2', 'debt-3'].map((uuid, index) => claimSalePayment.run({ auth: auth(tenantId, `racer-${index}`),
    data: { saleUuids: [uuid], checkoutId: `race-${uuid}`, method: 'mpesa', expectedMinor: 600000 } })));
  const race = await Promise.allSettled(['debt-2', 'debt-3'].map((uuid, index) =>
    settle(uuid, code, 2657900, `race-${uuid}`, { staff: `racer-${index}` })));
  assert.equal(race.filter(row => row.status === 'fulfilled').length, 1);
  for (const row of race.filter(row => row.status === 'rejected')) assert.match(row.reason.message, /balance or bill amount changed|no unallocated money left/);
  assert.equal(await owed(['debt-2', 'debt-3']), 600000);
  await assert.rejects(settle('debt-x', code, 2657900, 'chk-x'), /no unallocated money left: recorded KES 26579.00, already used KES 26579.00/);
  const claim = await claimOf(code);
  assert.equal(claim.limitMinor, 2657900);
  assert.equal(claim.allocatedMinor, 2657900);
  assert.equal(claim.targets.length, 2);
  assert.equal(await ledgerTotal(code), 2657900);
  const audits = await db.collection('audit_logs').where('tenantId', '==', tenantId).where('action', '==', 'sale.settled').get();
  assert.deepEqual(audits.docs.filter(doc => doc.data().metadata.reference === code).map(doc => doc.data().metadata.receivedMinor), [2657900, 2657900]);
  assert.equal(await claimOf(code, otherTenant), undefined);
  console.log('PASS: KES 26,579 = 20,579 + 6,000 once; replays, races, over-allocation, other branches and businesses are refused');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
