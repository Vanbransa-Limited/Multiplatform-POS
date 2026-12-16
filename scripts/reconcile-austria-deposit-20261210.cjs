'use strict';
// The supplied NCBA message confirms a KES 40,000 deposit, not full KES 70,500 payment.
// Default is read-only. Applying requires the exact fingerprint of the reviewed records.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash } = require('node:crypto');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const { Timestamp, FieldValue } = backend('firebase-admin/firestore');
const tenantId = 'tenant-01', branchId = 'branch-nai-01', reference = 'FTX26338CDUZX';
const proformaId = 'proforma-59429749b3de12153ddf3ece0117a2245bc0cb6f4d06ebc3';
const paymentId = 'proforma-payment-69c834d198ec427693f9a19708c9098d08bbf5e92f78e9fe';
const archiveId = 'austria-deposit-20261210';
const stable = value => value?.toMillis ? { timestampMs: value.toMillis() } : Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const fingerprint = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
async function reconcile(db, { apply = false, expectedHash } = {}) {
  return db.runTransaction(async tx => {
    const invoiceRef = db.doc(`proformas/${proformaId}`), paymentRef = db.doc(`payments/${paymentId}`);
    const archiveRef = db.doc(`reconciliation_archives/${archiveId}`);
    const [invoice, payment, branch, archive] = await tx.getAll(invoiceRef, paymentRef, db.doc(`branches/${branchId}`), archiveRef);
    assert.equal(branch.data()?.tenantId, tenantId); assert.equal(branch.data()?.status, 'active');
    const current = invoice.data(), receipt = payment.data();
    assert.equal(current?.tenantId, tenantId); assert.equal(current.branchId, branchId);
    assert.equal(current.invoice?.number, 'PF-261207-01'); assert.equal(current.invoice?.client?.name, 'AUSTRIA EMBASSY');
    assert.equal(current.invoice.dueMinor, 7050000); assert.ok(!current.linkedSaleId);
    assert.equal(receipt?.tenantId, tenantId); assert.equal(receipt.branchId, branchId); assert.equal(receipt.proformaId, proformaId);
    assert.equal(receipt.method, 'bank_transfer'); assert.equal(receipt.reference, reference);
    assert.equal(receipt.status, 'completed'); assert.equal(receipt.verified, false);
    if (archive.exists) {
      assert.equal(archive.data()?.tenantId, tenantId);
      assert.equal(receipt.amountMinor, 4000000);
      // Subsequent legitimate payments may have reduced the remaining balance.
      return { result: 'already corrected', archiveId, paymentId, proformaId };
    }
    const [ledger, sameReference] = await Promise.all([
      tx.get(db.collection('payments').where('proformaId', '==', proformaId)),
      tx.get(db.collection('payments').where('tenantId', '==', tenantId).where('reference', '==', reference)),
    ]);
    assert.deepEqual(ledger.docs.map(doc => doc.id), [paymentId]);
    assert.deepEqual(sameReference.docs.map(doc => doc.id), [paymentId]);
    assert.equal(receipt.amountMinor, 7050000); assert.equal(current.paymentStatus, 'paid');
    const records = [{ path: invoice.ref.path, data: current }, { path: payment.ref.path, data: receipt }];
    const hash = fingerprint(records);
    const plan = { invoice: 'PF-261207-01', client: 'AUSTRIA EMBASSY', reference,
      invoiceKES: 70500, recordedKES: 70500, correctedDepositKES: 40000, remainingKES: 30500,
      method: 'bank_transfer', verified: false, paymentId, proformaId };
    if (!apply) return { result: 'dry run; no writes', hash, plan };
    assert.equal(expectedHash, hash, 'Records changed after preview; review again.');
    const now = Timestamp.now(), reason = 'User supplied the NCBA transfer message and confirmed the KES 40,000 was a deposit towards KES 70,500. The full invoice amount had been recorded in error.';
    tx.create(archiveRef, { tenantId, branchId, records, sourceFingerprint: hash, plan, reason, createdAt: now });
    tx.update(paymentRef, { amountMinor: 4000000, correctedAt: now, reconciliationId: archiveId });
    tx.update(invoiceRef, { paymentStatus: 'partial', paidMinor: 4000000, outstandingMinor: 3050000,
      paidAt: FieldValue.delete(), lastPaymentAt: receipt.paidAt, reconciliationId: archiveId, updatedAt: now });
    tx.create(db.doc(`audit_logs/${archiveId}`), { tenantId, branchId, actorType: 'user_authorized_maintenance',
      actorStaffId: `reconciliation:${archiveId}`, action: 'proforma.deposit_corrected', entityType: 'proforma', entityId: proformaId,
      metadata: { ...plan, previousAmountMinor: 7050000, amountMinor: 4000000, outstandingMinor: 3050000, reason }, createdAt: now });
    return { result: 'corrected', archiveId, hash, plan };
  });
}
async function main() {
  assert.equal(Number(process.versions.node.split('.')[0]), 22);
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST);
  const args = process.argv.slice(2), value = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
  assert.equal(value('--project'), 'vanbransa-pos');
  const { initializeApp, applicationDefault } = backend('firebase-admin/app');
  const { getFirestore } = backend('firebase-admin/firestore');
  const app = initializeApp({ projectId: 'vanbransa-pos', credential: applicationDefault() });
  try { console.log(JSON.stringify(await reconcile(getFirestore(app), { apply: args.includes('--apply'), expectedHash: value('--expected-hash') }), null, 2)); }
  finally { await app.delete(); }
}
module.exports = { reconcile, tenantId, branchId, reference, proformaId, paymentId, archiveId };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
