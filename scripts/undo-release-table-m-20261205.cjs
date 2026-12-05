'use strict';
// Table M (Gogo Nicole) was released at 21:02 on 5 Dec 2026 with KES 30,570 owed while the same
// customer was still seated; their next round (INV-BH001-004411) opened a second tab, so paying
// took two M-Pesa prompts. Authorized by Lloyd: undo the release and put 004411 back on the
// original tab, so the table is one bill again. No amount, payment or status changes.
// node scripts/undo-release-table-m-20261205.cjs --project vanbransa-pos        (dry run)
// ... --apply --expected-hash <hash>
const assert = require('node:assert/strict'), path = require('node:path'), { createHash } = require('node:crypto');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const { Timestamp, FieldValue } = backend('firebase-admin/firestore');
const T = 'tenant-01', B = 'branch-nai-01', archiveId = 'undo-release-table-m-20261205';
const TAB = 'bb51e3e9-4783-42ab-892f-7ab9e219fe63', REF = 'ORD-M-692990';
const RELEASED = ['INV-BH001-004377', 'INV-BH001-004379', 'INV-BH001-004384', 'INV-BH001-004391', 'INV-BH001-004394', 'INV-BH001-004410'];
const MOVED = 'INV-BH001-004411', OWED = 3157000;
const stable = v => v?.toMillis ? { timestampMs: v.toMillis() } : Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const hash = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');

async function run(db, { apply = false, expectedHash } = {}) {
  return db.runTransaction(async tx => {
    const archiveRef = db.doc(`reconciliation_archives/${archiveId}`);
    if ((await tx.get(archiveRef)).exists) return { result: 'already applied' };
    const docs = [];
    for (const invoice of [...RELEASED, MOVED]) {
      const snap = await tx.get(db.collection('sales').where('tenantId', '==', T).where('invoiceNumber', '==', invoice));
      assert.equal(snap.size, 1, invoice); docs.push(snap.docs[0]);
    }
    let owed = 0;
    for (const doc of docs) {
      const d = doc.data(), invoice = d.invoiceNumber;
      assert.equal(d.branchId, B); assert.equal(d.status, 'completed'); assert.equal(String(d.tableNumber), 'M', invoice);
      assert.ok(Number(d.checkoutExpiresAt?.toMillis?.() || 0) < Date.now(), `${invoice}: payment in progress`);
      const pays = await tx.get(db.collection('payments').where('saleId', '==', doc.id));
      assert.ok(pays.docs.every(p => p.data().method === 'credit' && !p.data().settledAt), `${invoice}: already paid`);
      owed += pays.docs.reduce((s, p) => s + p.data().amountMinor, 0);
      if (invoice === MOVED) { assert.ok(!d.tableRelease); assert.equal(d.orderReference, 'ORD-M-826000'); }
      else { assert.equal(d.tabId, TAB); assert.equal(d.orderReference, REF); assert.ok(d.tableRelease); }
    }
    assert.equal(owed, OWED);
    const records = docs.map(d => ({ path: d.ref.path, data: d.data() })), fingerprint = hash(records);
    if (!apply) return { result: 'dry run; no writes', hash: fingerprint, owedKES: owed / 100, bills: docs.length };
    assert.equal(expectedHash, fingerprint, 'Records changed after review');
    const now = Timestamp.now();
    for (const doc of docs) {
      tx.update(doc.ref, doc.data().invoiceNumber === MOVED
        ? { tabId: TAB, orderReference: REF, updatedAt: now }
        : { tableRelease: FieldValue.delete(), updatedAt: now });
    }
    tx.create(archiveRef, { tenantId: T, branchId: B, authorization: 'Lloyd, 5 December 2026: undo premature release of table M',
      sourceFingerprint: fingerprint, records, status: 'complete', createdAt: now });
    tx.create(db.doc(`audit_logs/${archiveId}`), { tenantId: T, branchId: B, action: 'table.release_undone', actorStaffId: `reconciliation:${archiveId}`,
      entityType: 'tab', entityId: TAB, metadata: { tableNumber: 'M', orderReference: REF, movedInvoice: MOVED, fromTab: docs.at(-1).data().tabId, owedKES: owed / 100 }, createdAt: now });
    return { result: 'applied', owedKES: owed / 100 };
  });
}

async function main() {
  const args = process.argv.slice(2), value = k => args.includes(k) ? args[args.indexOf(k) + 1] : null;
  assert.equal(value('--project'), 'vanbransa-pos'); assert.ok(!process.env.FIRESTORE_EMULATOR_HOST);
  const { initializeApp, applicationDefault } = backend('firebase-admin/app');
  const app = initializeApp({ projectId: 'vanbransa-pos', credential: applicationDefault() });
  const { db } = require('../backend/functions/lib/lib/firebase');
  try {
    const out = await run(db, { apply: args.includes('--apply'), expectedHash: value('--expected-hash') });
    if (out.result === 'applied') out.session = await require('../backend/functions/lib/modules/sales/tab-identity').refreshTableSession(T, B, 'M');
    console.log(JSON.stringify(out, (k, v) => v?.toDate ? v.toDate().toISOString() : v, 2));
  } finally { await app.delete(); }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
