'use strict';
// Lewis (ORD-LEWIS-892098, INV-BH001-005747, KES 400) stayed owed after M-Pesa ULSPG7FJPF paid KES 400:
// on 28 Dec 2026 at 14:53 UTC an STK prompt for that amount was sent from Table 5's bill
// (ORD-5-697008, INV-BH001-005742) and Safaricom confirmed it (callback and STK query), so the
// receipt settled INV-005742. Authorized 1 January 2027: the payment was allocated to the wrong invoice.
//
// movePayment refuses STK payments ("a reviewed reconciliation"), so this is that reconciliation.
// One transaction moves the receipt's payment to INV-005747 and settles it, and re-opens INV-005742
// as KES 400 owed until its own payment is found. The receipt stays confirmed and capped at KES 400;
// nothing is counted twice. The original payment row stays at KES 0, marked moved; a new confirmed row
// pays INV-005747 under the same allocation. Safaricom's records (the STK attempt, the payment intent
// and the receipt) are read and checked but never written: they truthfully say which bill the prompt
// was sent for, and the attempt's settled amount stays at its cap so a replayed callback settles nothing.
// A before-image is archived and every change audited.
//
// node scripts/move-receipt-ulspg7fjpf-20270101.cjs --project vanbransa-pos          (dry run)
// ... --apply --expected-hash <hash from the dry run>
// Credentials: application default credentials, or GOOGLE_OAUTH_ACCESS_TOKEN (gcloud auth print-access-token).
const assert = require('node:assert/strict'), path = require('node:path'), { createHash } = require('node:crypto');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const { Firestore, Timestamp, FieldValue } = backend('@google-cloud/firestore');

const PLAN = {
  tenantId: 'tenant-01', branchId: 'branch-nai-01', reference: 'ULSPG7FJPF', amountMinor: 40000,
  attemptId: 'mpesa-attempt-9aafa3dd6ad566233b9e92c45c3b8efbf6357cc4cbd7f5cc',
  fromInvoice: 'INV-BH001-005742', toInvoice: 'INV-BH001-005747', toOrder: 'ORD-LEWIS-892098',
  archiveId: 'move-receipt-ulspg7fjpf-20270101',
  reason: 'Payment was allocated to the wrong invoice.',
  authorization: 'Authorized 1 January 2027: M-Pesa ULSPG7FJPF (KES 400, STK, confirmed) paid INV-BH001-005747 '
    + '(ORD-LEWIS-892098) but was allocated to INV-BH001-005742 by mistake. INV-BH001-005742 is owed until its own payment is found.',
};
const id = (prefix, value) => `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 48)}`;
const stable = v => v?.toMillis ? { timestampMs: v.toMillis() } : Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const fingerprint = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const SUCCESSFUL = ['completed', 'paid', 'success'];
const OPEN_PROMPT = ['pending', 'initiating', 'verification_pending', 'ambiguous'];

async function run(db, { plan = PLAN, apply = false, expectedHash, now = Timestamp.now() } = {}) {
  const { tenantId, branchId, reference, amountMinor, attemptId, fromInvoice, toInvoice, archiveId } = plan;
  assert.ok(tenantId && branchId && reference && attemptId && archiveId && plan.reason && plan.authorization);
  assert.ok(Number.isSafeInteger(amountMinor) && amountMinor > 0 && fromInvoice !== toInvoice);
  const archiveRef = db.doc(`reconciliation_archives/${archiveId}`);
  const claimRef = db.doc(`payment_receipt_claims/${id('mpesa-receipt', `${tenantId}:${reference}`)}`);
  const attemptRef = db.doc(`mpesa_payments/${attemptId}`);
  const intentRef = db.doc(`payment_intents/${id('intent', `${tenantId}:${reference}`)}`);
  const receiptRef = db.doc(`mpesa_receipts/${id('mpesa-receipt', reference)}`);
  const allocationId = `attempt:${attemptId}`;
  return db.runTransaction(async tx => {
    // Every read precedes every write.
    const [archive, claimDoc, attemptDoc, intentDoc, receiptDoc] = await tx.getAll(archiveRef, claimRef, attemptRef, intentRef, receiptRef);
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
    const [used, attempts, fromLedger, toLedger, toPrompts] = await Promise.all([
      // Across every business: the code must be recorded by this one only.
      tx.get(db.collection('payments').where('reference', '==', reference)),
      tx.get(db.collection('mpesa_payments').where('receipt', '==', reference)),
      tx.get(db.collection('payments').where('tenantId', '==', tenantId).where('saleId', '==', fromSale.id)),
      tx.get(db.collection('payments').where('tenantId', '==', tenantId).where('saleId', '==', toSale.id)),
      tx.get(db.collection('mpesa_payments').where('tenantId', '==', tenantId).where('settlementSaleIds', 'array-contains', toSale.id)),
    ]);

    // Safaricom's records: one paid prompt for exactly this amount, raised for and settled on the wrong bill only.
    const attempt = attemptDoc.data();
    assert.deepEqual(attempts.docs.map(d => d.id), [attemptId], 'expected exactly one M-Pesa attempt with this receipt');
    assert.deepEqual([attempt?.tenantId, attempt.branchId, attempt.status, attempt.receipt, attempt.amountMinor, attempt.resultCode],
      [tenantId, branchId, 'paid', reference, amountMinor, 0], 'M-Pesa attempt is not this confirmed payment');
    assert.ok(!attempt.customerOrderId, 'attempt belongs to a customer order');
    assert.deepEqual(attempt.settlementSaleIds, [fromSale.id]); assert.deepEqual(attempt.settledSaleIds, [fromSale.id]);
    assert.deepEqual([attempt.settlementStatus, attempt.settledMinor], ['settled_sale', amountMinor]);
    assert.equal(attempt.idempotencyKey, fromSale.data().checkoutStkKey, `the prompt was not raised from ${fromInvoice}`);
    const intent = intentDoc.data();
    assert.deepEqual([intent?.tenantId, intent.attemptId, intent.providerTransactionId, intent.amountMinor, intent.status, intent.consumedSaleId],
      [tenantId, attemptId, reference, amountMinor, 'consumed', fromSale.id], 'payment intent does not match');
    const receipt = receiptDoc.data();
    assert.deepEqual([receipt?.tenantId, receipt.receipt, receipt.attemptId, receipt.amountMinor], [tenantId, reference, attemptId, amountMinor],
      'Safaricom receipt record does not match');

    // The receipt's allocation: confirmed, exactly this amount, spent only on the wrong bill.
    const claim = claimDoc.data();
    assert.equal(claim?.tenantId, tenantId, 'receipt belongs to another business');
    assert.deepEqual([claim.reference, claim.allocationId, claim.verified, claim.limitMinor, claim.allocatedMinor],
      [reference, allocationId, true, amountMinor, amountMinor], 'receipt allocation does not match');
    assert.deepEqual(claim.targets, [`sale:${fromSale.id}`], 'receipt must be spent only on the bill it is moved from');

    const live = used.docs.filter(doc => SUCCESSFUL.includes(String(doc.data().status || 'completed').toLowerCase()));
    assert.ok(used.docs.every(doc => doc.data().tenantId === tenantId), 'another business recorded this code');
    assert.equal(live.length, 1, 'expected one payment row for this receipt');
    const payment = live[0], pay = payment.data();
    assert.deepEqual([pay.saleId, pay.method, pay.amountMinor, pay.verified, pay.branchId, pay.receiptAllocationId, pay.receiptLimitMinor],
      [fromSale.id, 'mpesa', amountMinor, true, branchId, allocationId, amountMinor], 'payment row does not match');

    // Both bills: same business and branch, not voided, not a proforma or eTIMS-signed, no payment in progress.
    for (const [sale, invoice] of [[fromSale, fromInvoice], [toSale, toInvoice]]) {
      const d = sale.data();
      assert.deepEqual([d.tenantId, d.branchId], [tenantId, branchId], `${invoice}: wrong business or branch`);
      assert.notEqual(String(d.status).toUpperCase(), 'VOIDED', `${invoice} is voided`);
      assert.ok(!d.proformaId, `${invoice} belongs to a proforma`);
      assert.ok(!d.etrReceiptId && !d.etr, `${invoice} has an eTIMS receipt`);
      assert.equal(d.totalMinor, amountMinor, `${invoice}: total changed`);
      assert.ok(Number(d.checkoutExpiresAt?.toMillis?.() || 0) < now.toMillis(), `${invoice}: a payment is in progress`);
    }
    assert.equal(toSale.data().orderReference, plan.toOrder, `${toInvoice} is not ${plan.toOrder}`);
    assert.ok(!toSale.data().checkoutStkKey, `${toInvoice}: has an M-Pesa prompt; review it first`);
    assert.ok(toPrompts.docs.every(d => !OPEN_PROMPT.includes(String(d.data().status).toLowerCase())), `${toInvoice}: an M-Pesa prompt is open`);
    assert.equal(toPrompts.size, 0, `${toInvoice}: an M-Pesa prompt was raised for it; review it first`);

    // The wrong bill: one receivable, settled by this code, plus this payment. The right bill: one unsettled receivable, nothing else.
    const fromCredits = fromLedger.docs.filter(doc => doc.data().method === 'credit');
    assert.equal(fromCredits.length, 1); const fromCredit = fromCredits[0].data();
    assert.ok(fromCredit.settledAt, `${fromInvoice}: not settled`);
    assert.deepEqual([fromCredit.settledReference, fromCredit.amountMinor, fromCredit.status], [reference, amountMinor, 'completed']);
    assert.deepEqual(fromLedger.docs.map(d => d.id).sort(), [fromCredits[0].id, payment.id].sort(), `${fromInvoice}: unexpected payment rows`);
    assert.equal(toLedger.docs.length, 1, `${toInvoice}: already has a payment`);
    const toCredit = toLedger.docs[0].data();
    assert.equal(toCredit.method, 'credit'); assert.ok(!toCredit.settledAt, `${toInvoice}: already settled`);
    assert.equal(toCredit.status, 'completed'); assert.equal(toCredit.amountMinor, amountMinor);

    const records = [claimDoc, attemptDoc, intentDoc, receiptDoc, fromSale, toSale, ...fromLedger.docs, ...toLedger.docs]
      .map(doc => ({ path: doc.ref.path, data: doc.data() }));
    const hash = fingerprint({ plan, records });
    const movedRef = db.doc(`payments/${id('sale-settlement', `${tenantId}:${toSale.id}:${archiveId}`)}`);
    const summary = { reference, amountKES: amountMinor / 100, confirmed: true, paymentId: payment.id, newPaymentId: movedRef.id,
      from: { invoice: fromInvoice, order: fromSale.data().orderReference, saleId: fromSale.id, outstandingKES: { before: 0, after: amountMinor / 100 } },
      to: { invoice: toInvoice, order: plan.toOrder, saleId: toSale.id, outstandingKES: { before: amountMinor / 100, after: 0 } },
      writes: [`update ${payment.ref.path} (status moved, KES 0)`, `create ${movedRef.path} (KES ${amountMinor / 100}, verified)`,
        `update ${fromCredits[0].ref.path} (re-opened)`, `update ${toLedger.docs[0].ref.path} (settled)`,
        `update ${claimRef.path} (targets -> ${toInvoice})`, `update ${fromSale.ref.path}, ${toSale.ref.path} (reconciliationId)`,
        `create ${archiveRef.path}`, `create audit_logs/${archiveId}, ${archiveId}-from, ${archiveId}-to`],
      untouched: [attemptRef.path, intentRef.path, receiptRef.path] };
    if (!apply) return { result: 'dry run; no writes', hash, ...summary };
    assert.equal(expectedHash, hash, 'Records changed since the reviewed dry run');

    const actor = `reconciliation:${archiveId}`;
    tx.create(archiveRef, { tenantId, branchId, reference, fromInvoice, toInvoice, reason: plan.reason, authorization: plan.authorization,
      sourceFingerprint: hash, records, status: 'complete', createdAt: now });
    tx.update(claimRef, { targets: [`sale:${toSale.id}`], reconciliationId: archiveId, movedFromSaleId: fromSale.id,
      movedAt: now, moveReason: plan.reason, updatedAt: now });
    // The original row is keyed by the wrong bill's request id, so a till replaying that request gets it back.
    // It stays, at KES 0 and marked moved, so that replay says nothing was applied; a new row pays the right bill.
    const toUuid = toSale.data().idempotencyKey ?? null;
    tx.update(payment.ref, { status: 'moved', amountMinor: 0, originalAmountMinor: amountMinor, movedToSaleId: toSale.id,
      movedToPaymentId: movedRef.id, movedAt: now, moveReason: plan.reason, reconciliationId: archiveId, updatedAt: now,
      ...(pay.result ? { result: { ...pay.result, settledMinor: 0, outstandingMinor: amountMinor, movedToInvoice: toInvoice, reconciliationId: archiveId } } : {}) });
    tx.create(movedRef, { tenantId, branchId, saleId: toSale.id, method: 'mpesa', amountMinor, reference, status: 'completed',
      source: 'sale_settlement', verified: true, receiptAllocationId: allocationId, receiptLimitMinor: amountMinor,
      receivedByStaffId: pay.receivedByStaffId ?? null, paidAt: pay.paidAt ?? now, createdAt: now, movedFromPaymentId: payment.id,
      movedFromSaleId: fromSale.id, moveReason: plan.reason, reconciliationId: archiveId,
      result: { paymentId: movedRef.id, saleId: toSale.id, saleUuid: toUuid, method: 'mpesa', reference, settledMinor: amountMinor,
        outstandingMinor: 0, availableMinor: null, receivedMinor: amountMinor, receiptAllocationId: allocationId,
        receiptLimitMinor: amountMinor, verified: true } });
    tx.update(fromCredits[0].ref, { settledAt: FieldValue.delete(), settledByStaffId: FieldValue.delete(), settledMethod: FieldValue.delete(),
      settledReference: FieldValue.delete(), reopenedAt: now, reconciliationId: archiveId, updatedAt: now });
    tx.update(toLedger.docs[0].ref, { settledAt: now, settledByStaffId: actor, settledMethod: 'mpesa', settledReference: reference,
      reconciliationId: archiveId, updatedAt: now });
    for (const sale of [fromSale, toSale]) tx.update(sale.ref, { reconciliationId: archiveId, updatedAt: now });
    const audit = (suffix, action, entityType, entityId, metadata) => tx.create(db.doc(`audit_logs/${archiveId}${suffix}`),
      { tenantId, branchId, actorStaffId: actor, action, entityType, entityId, metadata: { reference, archiveId, reason: plan.reason, ...metadata }, createdAt: now });
    audit('', 'receipt.reallocated', 'payment_receipt_claim', claimRef.id,
      { amountMinor, fromInvoice, toInvoice, fromSaleId: fromSale.id, toSaleId: toSale.id, fromPaymentId: payment.id, toPaymentId: movedRef.id,
        attemptId, verified: true, authorization: plan.authorization });
    audit('-from', 'sale.settlement_reversed', 'sale', fromSale.id, { invoiceNumber: fromInvoice, reopenedMinor: amountMinor, movedTo: toInvoice, paymentId: payment.id });
    audit('-to', 'sale.settled', 'sale', toSale.id, { invoiceNumber: toInvoice, method: 'mpesa', settledMinor: amountMinor,
      receivedMinor: amountMinor, verified: true, paymentId: movedRef.id, movedFrom: fromInvoice });
    return { result: 'applied', ...summary };
  });
}

function firestore() {
  const token = process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
  if (!token) return new Firestore({ projectId: 'vanbransa-pos' });
  // google-gax's own copy of the auth library, so the client and the credentials agree.
  const { OAuth2Client } = require('node:module').createRequire(backend.resolve('google-gax'))('google-auth-library');
  const authClient = new OAuth2Client(); authClient.setCredentials({ access_token: token });
  return new Firestore({ projectId: 'vanbransa-pos', authClient });
}

async function main() {
  const args = process.argv.slice(2), value = k => args.includes(k) ? args[args.indexOf(k) + 1] : null;
  assert.equal(value('--project'), 'vanbransa-pos', 'Pass --project vanbransa-pos');
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST, 'Unset FIRESTORE_EMULATOR_HOST to reach production');
  const db = firestore();
  try {
    const out = await run(db, { apply: args.includes('--apply'), expectedHash: value('--expected-hash') });
    console.log(JSON.stringify(out, (k, v) => v?.toDate ? v.toDate().toISOString() : v, 2));
  } finally { await db.terminate(); }
}
module.exports = { run, PLAN };
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
