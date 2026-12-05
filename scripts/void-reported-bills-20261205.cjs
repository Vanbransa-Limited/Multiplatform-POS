'use strict';
// Voids eight unpaid bills from the 1–4 Dec field reports, authorized by Lloyd on 5 Dec 2026.
// Four are re-rung copies whose M-Pesa code paid the other copy, three are KES 100 prompt
// tests, and INV-BH001-003920 is withdrawn at the owner's word. No payment is recorded.
// node scripts/void-reported-bills-20261205.cjs --project vanbransa-pos            (dry run)
// ... --apply --expected-hash <hash from dry run> --confirmed                      (void)
const assert = require('node:assert/strict'), path = require('node:path'), { createHash } = require('node:crypto');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const { Timestamp } = backend('firebase-admin/firestore');
const T = 'tenant-01', B = 'branch-nai-01', archiveId = 'reported-bills-20261205', actor = `reconciliation:${archiveId}`;
const AUTH = 'Lloyd confirmed voiding these bills, 5 December 2026';
const dup = (paid, code) => `Duplicate of ${paid}, already paid by M-Pesa ${code}. No new payment is recorded.`;
const test = 'KES 100 bill rung to test the M-Pesa prompt; not a real sale.';
const BILLS = [
  ['INV-BH001-003829', 45000, dup('INV-BH001-003859', 'UKUQU3UN6I')],
  ['INV-BH001-003926', 60000, dup('INV-BH001-003916', 'UL133475KG')],
  ['INV-BH001-003928', 60000, dup('INV-BH001-003941', 'UL1OC4AG7V')],
  ['INV-BH001-004142', 225000, dup('INV-BH001-004281', 'UL3IG4S75J')],
  ['INV-BH001-004008', 10000, test], ['INV-BH001-004009', 10000, test], ['INV-BH001-004010', 10000, test],
  ['INV-BH001-003920', 880000, 'Withdrawn on the owner\'s instruction (Esther, 1 Dec system fault). No payment is recorded.'],
];
const stable = v => v?.toMillis ? { timestampMs: v.toMillis() } : Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const hash = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');

async function prepare(db) {
  const records = [], plan = [];
  for (const [invoice, totalMinor, reason] of BILLS) {
    const snap = await db.collection('sales').where('tenantId', '==', T).where('invoiceNumber', '==', invoice).get();
    assert.equal(snap.size, 1, `${invoice}: expected one sale`);
    const sale = snap.docs[0], d = sale.data();
    assert.equal(d.branchId, B); assert.equal(d.status, 'completed', `${invoice} is ${d.status}`); assert.equal(d.totalMinor, totalMinor, `${invoice} total`);
    assert.ok(!d.proformaId && !d.etrReceiptId && !['signed', 'fiscalized'].includes(String(d.fiscalStatus || '').toLowerCase()), `${invoice} is fiscalized`);
    const pays = await db.collection('payments').where('saleId', '==', sale.id).get();
    assert.ok(pays.docs.every(p => p.data().method === 'credit' && !p.data().settledAt), `${invoice} has a real payment`);
    records.push({ path: sale.ref.path, data: d }, ...pays.docs.map(p => ({ path: p.ref.path, data: p.data() })));
    plan.push({ invoice, saleId: sale.id, saleUuid: d.idempotencyKey, totalKES: totalMinor / 100, reason });
  }
  return { plan, records, hash: hash(records), totalKES: plan.reduce((s, p) => s + p.totalKES, 0) };
}

async function apply(db, voidSale, expectedHash) {
  const archiveRef = db.doc(`reconciliation_archives/${archiveId}`), prior = (await archiveRef.get()).data();
  const prepared = prior ? null : await prepare(db);
  if (prepared) {
    assert.equal(prepared.hash, expectedHash, 'Records changed after review; dry-run again');
    const now = Timestamp.now();
    await archiveRef.create({ tenantId: T, branchId: B, authorization: AUTH, sourceFingerprint: prepared.hash, plan: prepared.plan, records: prepared.records, status: 'authorized', createdAt: now });
    await db.doc(`audit_logs/${archiveId}`).create({ tenantId: T, branchId: B, action: 'sale.reported_bills_void_authorized', actorStaffId: actor,
      entityType: 'sale', entityId: archiveId, metadata: { invoices: prepared.plan.map(p => p.invoice), totalKES: prepared.totalKES, authorization: AUTH }, createdAt: now });
  }
  const plan = prepared?.plan || prior.plan, auth = { uid: 'user-authorized-maintenance', token: { tenant_id: T, staff_id: actor, staff_role: 'owner' } };
  await releaseFailedPrompts(db, plan);
  for (const p of plan) await voidSale.run({ auth, data: { saleUuid: p.saleUuid, reason: p.reason } }); // idempotent on re-run
  const result = await verify(db, plan);
  await archiveRef.update({ status: 'complete', completedAt: Timestamp.now(), result });
  return result;
}

// A prompt whose callback failed (1032 cancelled / 1037 unreachable) while the query still said
// "processing" was filed as ambiguous and blocks voidSale. No money moved; record it as failed,
// as the corrected verifyAttempt (outcomesConflict) does.
async function releaseFailedPrompts(db, plan) {
  const { deterministicId } = require('../backend/functions/lib/shared/identifiers');
  for (const p of plan) {
    await db.runTransaction(async tx => {
      const sale = (await tx.get(db.doc(`sales/${p.saleId}`))).data();
      if (sale.status === 'VOIDED' || !sale.checkoutStkKey) return;
      const ref = db.doc(`mpesa_payments/${deterministicId('mpesa-attempt', `${T}:${sale.checkoutStkKey}`)}`), a = (await tx.get(ref)).data();
      if (!a || a.status !== 'ambiguous') return;
      const cb = a.callbackClaim;
      assert.ok(a.tenantId === T && !a.receipt && cb && Number.isInteger(cb.resultCode) && cb.resultCode !== 0 && !cb.receipt,
        `${p.invoice}: prompt is not a plain failure; reconcile by hand`);
      assert.ok(a.settlementSaleIds?.length === 1 && a.settlementSaleIds[0] === p.saleId, `${p.invoice}: prompt covers other sales`);
      const intents = await tx.get(db.collection('payment_intents').where('attemptId', '==', ref.id));
      assert.equal(intents.size, 0, `${p.invoice}: prompt has a payment intent`);
      const now = Timestamp.now();
      tx.update(ref, { status: 'failed', resultCode: cb.resultCode, resultDesc: cb.resultDesc, verifiedBy: 'callback_and_stk_query',
        completedAt: now, updatedAt: now, reconciledBy: actor });
      tx.create(db.doc(`audit_logs/${archiveId}-${ref.id}`), { tenantId: T, branchId: B, action: 'mpesa.ambiguous_failure_resolved', actorStaffId: actor,
        entityType: 'mpesa_payment', entityId: ref.id, metadata: { invoice: p.invoice, callbackCode: cb.resultCode, queryCode: a.resultCode, archiveId }, createdAt: now });
    });
  }
}

async function verify(db, plan) {
  plan ??= (await db.doc(`reconciliation_archives/${archiveId}`).get()).data().plan;
  for (const p of plan) {
    const d = (await db.doc(`sales/${p.saleId}`).get()).data();
    assert.equal(d.status, 'VOIDED', `${p.invoice} not voided`);
    const moves = (await db.collection('stock_movements').where('referenceId', '==', p.saleId).get()).docs.map(m => m.data());
    assert.equal(moves.filter(m => m.type === 'SALE_VOID').length, moves.filter(m => m.type === 'SALE').length, `${p.invoice} stock`);
  }
  return { verified: true, voided: plan.map(p => p.invoice), totalKES: plan.reduce((s, p) => s + p.totalKES, 0), newPaymentsCreated: 0 };
}

async function main() {
  const args = process.argv.slice(2), value = k => args.includes(k) ? args[args.indexOf(k) + 1] : null;
  assert.equal(value('--project'), 'vanbransa-pos'); assert.ok(!process.env.FIRESTORE_EMULATOR_HOST);
  const { initializeApp, applicationDefault } = backend('firebase-admin/app');
  const app = initializeApp({ projectId: 'vanbransa-pos', credential: applicationDefault() });
  const { db } = require('../backend/functions/lib/lib/firebase');
  try {
    let out;
    if (args.includes('--verify')) out = await verify(db);
    else if (args.includes('--apply')) {
      assert.ok(args.includes('--confirmed'), 'Owner confirmation required');
      out = await apply(db, require('../backend/functions/lib/modules/sales/settle').voidSale, value('--expected-hash'));
    } else { const { plan, hash: h, totalKES } = await prepare(db); out = { result: 'dry run; no writes', hash: h, totalKES, plan }; }
    console.log(JSON.stringify(out, null, 2));
  } finally { await app.delete(); }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
