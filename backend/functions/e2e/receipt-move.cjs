'use strict';
// Demo-emulator test of scripts/move-receipt-ul3sgb1x22-20261207.cjs with invented codes and bills.
const assert = require('node:assert/strict');
if (process.env.GCLOUD_PROJECT !== 'demo-tokgut-pos'
  || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  throw Error('Run only against the local demo-tokgut-pos Firestore emulator.');
}
const { db } = require('../lib/lib/firebase');
const { settleSale } = require('../lib/modules/sales/settle');
const { lookupMpesaReceipt } = require('../lib/modules/sales/receipt-balance');
const { deterministicId } = require('../lib/shared/identifiers');
const { standardReceiptPolicy } = require('../lib/shared/receipt-policy');
const { printedBill } = require('../test/fixtures/printed-bill.cjs');
const { run } = require('../../../scripts/move-receipt-ul3sgb1x22-20261207.cjs');

const T = 'move-tenant', B = 'move-branch';
const auth = { token: { tenant_id: T, staff_id: 'move-cashier', staff_role: 'cashier' } };
const saleId = uuid => deterministicId('sale', `${T}:${uuid}`);
const plan = (code, from, to, extra = {}) => ({ tenantId: T, branchId: B, reference: code, amountMinor: 80000,
  fromInvoice: from, toInvoice: to, archiveId: `move-test-${code}`, authorization: 'Emulator test of a receipt move', ...extra });
async function bill(uuid, invoiceNumber, amountMinor = 80000, extra = {}) {
  await db.doc(`sales/${saleId(uuid)}`).set(printedBill({ tenantId: T, branchId: B, totalMinor: amountMinor, status: 'completed', invoiceNumber, idempotencyKey: uuid, ...extra }));
  await db.doc(`payments/${saleId(uuid)}_payment_01`).set({ tenantId: T, saleId: saleId(uuid), method: 'credit', amountMinor, status: 'completed' });
}
const owed = async uuid => (await db.collection('payments').where('saleId', '==', saleId(uuid)).get()).docs.map(d => d.data())
  .filter(p => p.method === 'credit' && !p.settledAt && p.status !== 'voided').reduce((s, p) => s + p.amountMinor, 0);
const pay = (uuid, code, receiptAmountMinor) => settleSale.run({ auth, data: { saleUuid: uuid, requestId: `${uuid}-${code}`, method: 'mpesa', reference: code,
  ...(receiptAmountMinor ? { receiptAmountMinor } : {}) } });
const claimOf = async code => (await db.doc(`payment_receipt_claims/${deterministicId('mpesa-receipt', `${T}:${code}`)}`).get()).data();
const ledger = async code => (await db.collection('payments').where('reference', '==', code).get()).docs.map(d => ({ id: d.id, ...d.data() }));

async function main() {
  await db.doc(`branches/${B}`).set({ tenantId: T, status: 'active' });
  await db.doc(`mpesa_receipt_controls/${T}`).set(standardReceiptPolicy(T, [B], 'emulator-authorization'));

  // The incident: the Table 8 customer's code was entered on another KES 800 bill.
  await bill('wrong', 'INV-MOVE-004252'); await bill('table8', 'INV-MOVE-004256', 80000, { tableNumber: '8' });
  await pay('wrong', 'TESTMV0001', 80000);
  assert.deepEqual([await owed('wrong'), await owed('table8')], [0, 80000]);
  await assert.rejects(pay('table8', 'TESTMV0001'), /no unallocated money left/, 'the cap blocks paying Table 8 a second time');
  const p = plan('TESTMV0001', 'INV-MOVE-004252', 'INV-MOVE-004256');

  const dry = await run(db, { plan: p });
  assert.equal(dry.result, 'dry run; no writes');
  assert.deepEqual([await owed('wrong'), await owed('table8')], [0, 80000], 'a dry run writes nothing');
  await assert.rejects(run(db, { plan: p, apply: true, expectedHash: 'not-the-reviewed-hash' }), /changed since the reviewed dry run/);
  await assert.rejects(run(db, { plan: p, apply: true }), /changed since the reviewed dry run/, 'apply needs the reviewed hash');

  const applied = await run(db, { plan: p, apply: true, expectedHash: dry.hash });
  assert.equal(applied.result, 'applied');
  assert.deepEqual([await owed('wrong'), await owed('table8')], [80000, 0], 'Table 8 paid; the wrong bill owed again');
  const claim = await claimOf('TESTMV0001');
  assert.deepEqual([claim.limitMinor, claim.allocatedMinor, claim.targets, claim.verified, claim.amountSource],
    [80000, 80000, [`sale:${saleId('table8')}`], false, 'staff_recorded_receipt']);
  const rows = await ledger('TESTMV0001');
  const old = rows.find(r => r.status === 'moved'), moved = rows.find(r => r.status === 'completed');
  assert.equal(rows.length, 2);
  assert.deepEqual([old.saleId, old.amountMinor, old.originalAmountMinor, old.movedToSaleId, old.result.settledMinor, old.result.outstandingMinor],
    [saleId('wrong'), 0, 80000, saleId('table8'), 0, 80000]);
  assert.deepEqual([moved.saleId, moved.amountMinor, moved.verified, moved.source, moved.movedFromPaymentId, moved.result.saleId],
    [saleId('table8'), 80000, false, 'sale_settlement', old.id, saleId('table8')]);
  assert.equal(rows.filter(r => r.status === 'completed').reduce((s, r) => s + r.amountMinor, 0), 80000, 'the money is counted once');
  // A till replaying the original request is told nothing was applied, and nothing is written.
  const replay = await pay('wrong', 'TESTMV0001');
  assert.deepEqual([replay.settledMinor, replay.outstandingMinor, replay.paymentId], [0, 80000, old.id]);
  assert.equal(await owed('wrong'), 80000);
  const t8 = (await db.doc(`payments/${saleId('table8')}_payment_01`).get()).data();
  assert.deepEqual([t8.settledMethod, t8.settledReference], ['mpesa', 'TESTMV0001']);
  const reopened = (await db.doc(`payments/${saleId('wrong')}_payment_01`).get()).data();
  assert.ok(!reopened.settledAt && !reopened.settledReference && reopened.reopenedAt);
  const moveAudits = (await db.collection('audit_logs').where('tenantId', '==', T).get()).docs.map(d => d.data())
    .filter(a => a.metadata?.archiveId === p.archiveId).map(a => `${a.action}:${a.entityId}`).sort();
  assert.deepEqual(moveAudits, [`receipt.reallocated:${deterministicId('mpesa-receipt', `${T}:TESTMV0001`)}`,
    `sale.settled:${saleId('table8')}`, `sale.settlement_reversed:${saleId('wrong')}`]);
  assert.ok((await db.doc(`reconciliation_archives/${p.archiveId}`).get()).data().records.length >= 5, 'before-image archived');
  const preview = await lookupMpesaReceipt.run({ auth, data: { reference: 'TESTMV0001', branchId: B } });
  assert.deepEqual([preview.status, preview.allocations], ['exhausted', [{ bill: 'INV-MOVE-004256 (Table 8)', amountMinor: 80000 }]]);
  await assert.rejects(settleSale.run({ auth, data: { saleUuid: 'wrong', requestId: 'fresh-attempt', method: 'mpesa', reference: 'TESTMV0001' } }),
    /no unallocated money left: recorded KES 800\.00, already used KES 800\.00 on INV-MOVE-004256/, 'the re-opened bill cannot reuse the moved receipt');
  assert.equal((await run(db, { plan: p, apply: true, expectedHash: dry.hash })).result, 'already applied');
  assert.equal((await ledger('TESTMV0001')).length, 2, 'a second apply adds nothing');
  await pay('wrong', 'TESTMV0002', 80000);
  assert.equal(await owed('wrong'), 0, 'the re-opened bill can be paid with its own receipt');
  console.log('PASS: a mis-entered receipt moves to its bill once: the target is paid, the other re-opened, the cap kept and audited');

  // Refusals: changed records, a target already paid, a receipt spread over two bills, a voided target.
  await bill('a', 'INV-MOVE-A'); await bill('b', 'INV-MOVE-B');
  await pay('a', 'TESTMV0003', 80000);
  const q = plan('TESTMV0003', 'INV-MOVE-A', 'INV-MOVE-B');
  const before = await run(db, { plan: q });
  await db.doc(`sales/${saleId('b')}`).update({ note: 'changed after review' });
  await assert.rejects(run(db, { plan: q, apply: true, expectedHash: before.hash }), /changed since the reviewed dry run/);
  await pay('b', 'TESTMV0004', 80000);
  await assert.rejects(run(db, { plan: q }), /INV-MOVE-B: already has a payment|already settled/);
  await bill('c', 'INV-MOVE-C', 40000); await bill('d', 'INV-MOVE-D', 40000); await bill('e', 'INV-MOVE-E');
  await pay('c', 'TESTMV0005', 80000); await pay('d', 'TESTMV0005');
  await assert.rejects(run(db, { plan: plan('TESTMV0005', 'INV-MOVE-C', 'INV-MOVE-E') }), /spent only on the bill it is moved from|limitMinor|deepStrictEqual|Expected values/);
  await bill('f', 'INV-MOVE-F'); await bill('g', 'INV-MOVE-G', 80000, { status: 'VOIDED' });
  await pay('f', 'TESTMV0006', 80000);
  await assert.rejects(run(db, { plan: plan('TESTMV0006', 'INV-MOVE-F', 'INV-MOVE-G') }), /is voided/);
  assert.equal(await owed('f'), 0, 'refusals write nothing');
  console.log('PASS: changed records, an already-paid target, a shared receipt and a voided target are refused without writes');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
