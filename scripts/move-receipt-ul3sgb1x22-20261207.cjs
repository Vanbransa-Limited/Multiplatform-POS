'use strict';
// Table 8 (ORD-8-003830, INV-BH001-004256, 2 x wine glass, KES 800) stayed owed after its customer
// paid KES 800 by M-Pesa UL3SGB1X22: on 4 Dec 2026 at 01:06 that code was entered on
// INV-BH001-004252 (Jinro soju and two waters, no table) by mistake, 24 minutes before Table 8 was
// rung. Owner decision, 7 Dec 2026: the receipt belongs to Table 8.
//
// One transaction moves the receipt's payment to INV-004256 and settles it, and re-opens
// INV-004252 as KES 800 owed until its own payment is found. The receipt stays capped at KES 800
// and unverified; nothing is counted twice. The original payment row stays at KES 0, marked moved,
// so a till replaying its old request is told nothing was applied; a new row pays INV-004256.
// A before-image is archived and every change audited.
//
// node scripts/move-receipt-ul3sgb1x22-20261207.cjs --project vanbransa-pos          (dry run)
// ... --apply --expected-hash <hash from the dry run>
const assert = require('node:assert/strict'), path = require('node:path'), { createHash } = require('node:crypto');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const { Timestamp, FieldValue } = backend('firebase-admin/firestore');

const PLAN = {
  tenantId: 'tenant-01', branchId: 'branch-nai-01', reference: 'UL3SGB1X22', amountMinor: 80000,
  fromInvoice: 'INV-BH001-004252', toInvoice: 'INV-BH001-004256', archiveId: 'move-receipt-ul3sgb1x22-20261207',
  authorization: 'Owner decision, 7 December 2026: M-Pesa UL3SGB1X22 was the Table 8 customer\'s payment for '
    + 'INV-BH001-004256, entered on INV-BH001-004252 by mistake. INV-BH001-004252 is owed until its own payment is found.',
};
const id = (prefix, value) => `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 48)}`;
const stable = v => v?.toMillis ? { timestampMs: v.toMillis() } : Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const fingerprint = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const SUCCESSFUL = ['completed', 'paid', 'success'];

async function run(db, { plan = PLAN, apply = false, expectedHash, now = Timestamp.now() } = {}) {
  const { tenantId, branchId, reference, amountMinor, fromInvoice, toInvoice, archiveId } = plan;
  assert.ok(tenantId && branchId && reference && archiveId && plan.authorization);
  assert.ok(Number.isSafeInteger(amountMinor) && amountMinor > 0 && fromInvoice !== toInvoice);
  const archiveRef = db.doc(`reconciliation_archives/${archiveId}`);
  const claimRef = db.doc(`payment_receipt_claims/${id('mpesa-receipt', `${tenantId}:${reference}`)}`);
  return db.runTransaction(async tx => {
    // Every read precedes every write.
    const [archive, claimDoc, ...proofs] = await tx.getAll(archiveRef, claimRef,
      db.doc(`mpesa_c2b_events/${id('c2b', `confirmation:${reference}`)}`),
      db.doc(`payment_intents/${id('intent', `${tenantId}:${reference}`)}`),
      db.doc(`mpesa_receipts/${id('mpesa-receipt', reference)}`));
    if (archive.exists) {
      const done = archive.data();
      assert.equal(done.reference, reference); assert.equal(done.toInvoice, toInvoice);
      return { result: 'already applied', archiveId, appliedAt: done.createdAt };
    }
    const saleOf = async invoice => {
      const snap = await tx.get(db.collection('sales').where('tenantId', '==', tenantId).where('invoiceNumber', '==', invoice));
      assert.equal(snap.size, 1, `${invoice}: expected exactly one sale`);
      return snap.docs[0];
    };
    const [fromSale, toSale] = [await saleOf(fromInvoice), await saleOf(toInvoice)];
    const [used, fromLedger, toLedger] = await Promise.all([
      tx.get(db.collection('payments').where('tenantId', '==', tenantId).where('reference', '==', reference)),
      tx.get(db.collection('payments').where('tenantId', '==', tenantId).where('saleId', '==', fromSale.id)),
      tx.get(db.collection('payments').where('tenantId', '==', tenantId).where('saleId', '==', toSale.id)),
    ]);

    // The receipt: staff-recorded, unverified, exactly this amount, spent only on the wrong bill.
    const claim = claimDoc.data();
    assert.equal(claim?.tenantId, tenantId, 'receipt belongs to another business'); assert.equal(claim.branchId, branchId);
    assert.equal(claim.amountSource, 'staff_recorded_receipt'); assert.equal(claim.verified, false);
    assert.equal(claim.limitMinor, amountMinor); assert.equal(claim.allocatedMinor, amountMinor);
    assert.deepEqual(claim.targets, [`sale:${fromSale.id}`], 'receipt must be spent only on the bill it is moved from');
    assert.ok(proofs.every(doc => !doc.exists), 'Safaricom records exist for this code; review before moving it');
    const live = used.docs.filter(doc => SUCCESSFUL.includes(String(doc.data().status || 'completed').toLowerCase()));
    assert.equal(live.length, 1, 'expected one payment row for this receipt');
    const payment = live[0], pay = payment.data();
    assert.deepEqual([pay.saleId, pay.method, pay.amountMinor, pay.verified, pay.branchId], [fromSale.id, 'mpesa', amountMinor, false, branchId]);

    // Both bills: same business and branch, not voided, not a proforma, no payment in progress.
    for (const [sale, invoice] of [[fromSale, fromInvoice], [toSale, toInvoice]]) {
      const d = sale.data();
      assert.deepEqual([d.tenantId, d.branchId], [tenantId, branchId], `${invoice}: wrong business or branch`);
      assert.notEqual(String(d.status).toUpperCase(), 'VOIDED', `${invoice} is voided`);
      assert.ok(!d.proformaId, `${invoice} belongs to a proforma`);
      assert.equal(d.totalMinor, amountMinor, `${invoice}: total changed`);
      assert.ok(Number(d.checkoutExpiresAt?.toMillis?.() || 0) < now.toMillis(), `${invoice}: a payment is in progress`);
    }
    assert.ok(!toSale.data().checkoutStkKey, `${toInvoice}: has an M-Pesa prompt; review it first`);
    // The wrong bill: one receivable, settled by this code. The right bill: one unsettled receivable, nothing else.
    const fromCredits = fromLedger.docs.filter(doc => doc.data().method === 'credit');
    assert.equal(fromCredits.length, 1); const fromCredit = fromCredits[0].data();
    assert.ok(fromCredit.settledAt, `${fromInvoice}: not settled`);
    assert.deepEqual([fromCredit.settledReference, fromCredit.amountMinor], [reference, amountMinor]);
    assert.equal(fromLedger.docs.length, 2, `${fromInvoice}: unexpected payment rows`);
    assert.equal(toLedger.docs.length, 1, `${toInvoice}: already has a payment`);
    const toCredit = toLedger.docs[0].data();
    assert.equal(toCredit.method, 'credit'); assert.ok(!toCredit.settledAt, `${toInvoice}: already settled`);
    assert.notEqual(toCredit.status, 'voided'); assert.equal(toCredit.amountMinor, amountMinor);

    const records = [claimDoc, fromSale, toSale, ...fromLedger.docs, ...toLedger.docs].map(doc => ({ path: doc.ref.path, data: doc.data() }));
    const hash = fingerprint({ plan, records });
    const summary = { reference, amountKES: amountMinor / 100, from: { invoice: fromInvoice, saleId: fromSale.id, becomesOwedKES: amountMinor / 100 },
      to: { invoice: toInvoice, saleId: toSale.id, becomesPaid: true }, paymentId: payment.id };
    if (!apply) return { result: 'dry run; no writes', hash, ...summary };
    assert.equal(expectedHash, hash, 'Records changed since the reviewed dry run');

    const actor = `reconciliation:${archiveId}`;
    tx.create(archiveRef, { tenantId, branchId, reference, fromInvoice, toInvoice, authorization: plan.authorization,
      sourceFingerprint: hash, records, status: 'complete', createdAt: now });
    tx.update(claimRef, { targets: [`sale:${toSale.id}`], reconciliationId: archiveId, movedFromSaleId: fromSale.id,
      movedAt: now, moveReason: plan.authorization, updatedAt: now });
    // The original row is keyed by the wrong bill's request id, so a till replaying that request gets it back.
    // It stays, at KES 0 and marked moved, so that replay says nothing was applied; a new row pays the right bill.
    const movedRef = db.doc(`payments/${id('sale-settlement', `${tenantId}:${toSale.id}:${archiveId}`)}`);
    const toUuid = toSale.data().idempotencyKey ?? null;
    tx.update(payment.ref, { status: 'moved', amountMinor: 0, originalAmountMinor: amountMinor, movedToSaleId: toSale.id,
      movedToPaymentId: movedRef.id, reconciliationId: archiveId, updatedAt: now,
      ...(pay.result ? { result: { ...pay.result, settledMinor: 0, outstandingMinor: amountMinor, availableMinor: 0,
        movedToInvoice: toInvoice, reconciliationId: archiveId } } : {}) });
    tx.create(movedRef, { tenantId, branchId, saleId: toSale.id, method: 'mpesa', amountMinor, reference, status: 'completed',
      source: 'sale_settlement', verified: false, receiptAllocationId: claim.allocationId ?? null, receiptLimitMinor: amountMinor,
      receivedByStaffId: pay.receivedByStaffId ?? null, paidAt: pay.paidAt ?? now, createdAt: now, movedFromPaymentId: payment.id,
      movedFromSaleId: fromSale.id, reconciliationId: archiveId,
      result: { paymentId: movedRef.id, saleId: toSale.id, saleUuid: toUuid, method: 'mpesa', reference, settledMinor: amountMinor,
        outstandingMinor: 0, availableMinor: 0, receivedMinor: amountMinor, receiptAllocationId: claim.allocationId ?? null,
        receiptLimitMinor: amountMinor, verified: false } });
    tx.update(fromCredits[0].ref, { settledAt: FieldValue.delete(), settledByStaffId: FieldValue.delete(), settledMethod: FieldValue.delete(),
      settledReference: FieldValue.delete(), reopenedAt: now, reconciliationId: archiveId, updatedAt: now });
    tx.update(toLedger.docs[0].ref, { settledAt: now, settledByStaffId: actor, settledMethod: 'mpesa', settledReference: reference,
      reconciliationId: archiveId, updatedAt: now });
    for (const sale of [fromSale, toSale]) tx.update(sale.ref, { reconciliationId: archiveId, updatedAt: now });
    const audit = (suffix, action, entityType, entityId, metadata) => tx.create(db.doc(`audit_logs/${archiveId}${suffix}`),
      { tenantId, branchId, actorStaffId: actor, action, entityType, entityId, metadata: { reference, archiveId, ...metadata }, createdAt: now });
    audit('', 'receipt.reallocated', 'payment_receipt_claim', claimRef.id,
      { amountMinor, fromInvoice, toInvoice, fromSaleId: fromSale.id, toSaleId: toSale.id, fromPaymentId: payment.id, toPaymentId: movedRef.id, reason: plan.authorization });
    audit('-from', 'sale.settlement_reversed', 'sale', fromSale.id, { invoiceNumber: fromInvoice, reopenedMinor: amountMinor, movedTo: toInvoice, paymentId: payment.id });
    audit('-to', 'sale.settled', 'sale', toSale.id, { invoiceNumber: toInvoice, method: 'mpesa', settledMinor: amountMinor,
      receivedMinor: amountMinor, verified: false, paymentId: movedRef.id, movedFrom: fromInvoice });
    return { result: 'applied', ...summary, newPaymentId: movedRef.id };
  });
}

async function main() {
  const args = process.argv.slice(2), value = k => args.includes(k) ? args[args.indexOf(k) + 1] : null;
  assert.equal(value('--project'), 'vanbransa-pos', 'Pass --project vanbransa-pos');
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST, 'Unset FIRESTORE_EMULATOR_HOST to reach production');
  const { initializeApp, applicationDefault } = backend('firebase-admin/app');
  const app = initializeApp({ projectId: 'vanbransa-pos', credential: applicationDefault() });
  const { db } = require('../backend/functions/lib/lib/firebase');
  try {
    const out = await run(db, { apply: args.includes('--apply'), expectedHash: value('--expected-hash') });
    console.log(JSON.stringify(out, (k, v) => v?.toDate ? v.toDate().toISOString() : v, 2));
  } finally { await app.delete(); }
}
module.exports = { run, PLAN };
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
