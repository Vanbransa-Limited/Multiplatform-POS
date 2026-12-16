'use strict';
// Read-only search for the reported VIP 1 payment. Never queries the provider.
const assert = require('node:assert/strict');
const path = require('node:path');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const stable = value => value?.toDate ? value.toDate().toISOString() : Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stable(item)])) : value;
async function main() {
  assert.equal(Number(process.versions.node.split('.')[0]), 22);
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST);
  const args = process.argv.slice(2), value = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
  assert.equal(value('--project'), 'vanbransa-pos');
  const tenantId = value('--tenant'), branchId = value('--branch');
  assert.match(tenantId || '', /^[A-Za-z0-9_-]{1,128}$/);
  assert.match(branchId || '', /^[A-Za-z0-9_-]{1,128}$/);
  const { initializeApp, applicationDefault } = backend('firebase-admin/app');
  const { getFirestore } = backend('firebase-admin/firestore');
  const app = initializeApp({ projectId: 'vanbransa-pos', credential: applicationDefault() }), db = getFirestore(app);
  const pick = (doc, fields) => ({ id: doc.id, ...stable(Object.fromEntries(fields.filter(key => doc.data()?.[key] !== undefined).map(key => [key, doc.data()[key]]))) });
  const records = new Map();
  const fields = {
    payments: ['saleId', 'customerOrderId', 'proformaId', 'method', 'amountMinor', 'reference', 'providerTransactionId', 'status', 'verified', 'settledAt', 'paidAt', 'createdAt', 'source', 'receivedByStaffId', 'staffId'],
    payment_intents: ['amountMinor', 'status', 'reference', 'attemptId', 'orderReference', 'settlementSaleIds', 'consumedSaleId', 'createdAt', 'consumedAt', 'authorizedStaffId', 'branchId'],
    payment_receipt_claims: ['reference', 'limitMinor', 'allocatedMinor', 'verified', 'targets', 'createdAt', 'updatedAt', 'recordedByStaffId', 'branchId', 'amountSource'],
    mpesa_payments: ['amountMinor', 'status', 'receipt', 'orderReference', 'settlementSaleIds', 'settledSaleIds', 'requestedAt', 'completedAt', 'staffId', 'branchId', 'callbackClaim', 'verifiedBy'],
    mpesa_c2b_events: ['disposition', 'receivedAt', 'createdAt', 'settlementStatus', 'settledSaleId', 'settledMinor', 'branchId'],
  };
  try {
    assert.equal((await db.doc(`branches/${branchId}`).get()).data()?.tenantId, tenantId);
    const results = await Promise.all(Object.keys(fields).map(async collection => {
      // Fetch the tenant's proof feeds once; no dependence on cashier, date or branch fields being present.
      const snapshot = await db.collection(collection).where('tenantId', '==', tenantId).get();
      records.set(collection, snapshot.docs);
      return [collection, snapshot.size];
    }));
    const staff = await db.collection('staff').where('tenantId', '==', tenantId).select('name').get();
    const names = new Map(staff.docs.map(doc => [doc.id, doc.data().name]));
    const report = { readOnly: true, writes: 0, scanned: Object.fromEntries(results), matches: {}, relatedSales: [] };
    const targetKeys = ['sale-41971bb5895a32cc9d4125b1e724e53b3c95bd049501528e', 'f09a90e4-79c5-477b-bd8a-2f86e99ad9e9',
      '53441bf7-7fb5-4fc7-977d-05d1235823a0', 'ORD-VIP 1-597154', 'INV-BH001-004470'];
    report.targetMatches = Object.fromEntries([...records].map(([collection, docs]) => [collection,
      docs.filter(doc => targetKeys.some(key => JSON.stringify(doc.data()).includes(key)))
        .map(doc => pick(doc, fields[collection].filter(key => key !== 'callbackClaim')))]));
    report.unallocated = {
      intents: records.get('payment_intents').filter(doc => {
        const row = doc.data();
        return row.status === 'verified' && !row.consumedSaleId && (!row.branchId || row.branchId === branchId)
          && String(stable(row.createdAt) || '') >= '2026-12-06';
      }).map(doc => pick(doc, fields.payment_intents)),
      receiptBalances: records.get('payment_receipt_claims').filter(doc => {
        const row = doc.data();
        return row.limitMinor > Number(row.allocatedMinor || 0) && (!row.branchId || row.branchId === branchId)
          && String(stable(row.createdAt || row.updatedAt) || '') >= '2026-12-06';
      }).map(doc => pick(doc, fields.payment_receipt_claims)),
    };
    const relatedIds = new Set();
    for (const [collection, docs] of records) {
      const selected = docs.filter(doc => {
        const row = doc.data();
        const date = stable(row.requestedAt || row.paidAt || row.createdAt || row.receivedAt || row.completedAt || row.updatedAt);
        const amount = row.amountMinor ?? row.limitMinor ?? row.payload?.amountMinor;
        return amount === 50000 && (!date || String(date) >= '2026-12-06T00:00:00.000Z') && (!row.branchId || row.branchId === branchId);
      });
      report.matches[collection] = selected.map(doc => {
        const row = doc.data();
        for (const id of [row.saleId, row.consumedSaleId, row.settledSaleId, ...(row.settlementSaleIds || []), ...(row.settledSaleIds || []), ...(row.targets || []).filter(target => target.startsWith('sale:')).map(target => target.slice(5))]) if (id) relatedIds.add(id);
        // Do not output callback metadata, payer phone numbers or merchant credentials.
        const selectedFields = fields[collection].filter(key => key !== 'callbackClaim');
        return { ...pick(doc, selectedFields), staffName: names.get(row.staffId || row.receivedByStaffId || row.authorizedStaffId || row.recordedByStaffId),
          ...(row.callbackClaim ? { callback: { receipt: row.callbackClaim.receipt, amountMinor: row.callbackClaim.amountMinor, resultCode: row.callbackClaim.resultCode } } : {}),
          ...(row.payload ? { receipt: row.payload.transId || row.payload.transactionId || row.payload.receipt, amountMinor: row.payload.amountMinor } : {}) };
      });
    }
    relatedIds.add('sale-41971bb5895a32cc9d4125b1e724e53b3c95bd049501528e');
    for (const id of relatedIds) {
      const sale = await db.doc(`sales/${id}`).get();
      if (sale.data()?.tenantId !== tenantId || sale.data()?.branchId !== branchId) continue;
      const lines = await db.collection('sale_lines').where('saleId', '==', id).get();
      report.relatedSales.push({ ...pick(sale, ['invoiceNumber', 'totalMinor', 'status', 'staffId', 'createdAt', 'tableNumber', 'orderReference', 'idempotencyKey']),
        staffName: names.get(sale.data().staffId), lines: lines.docs.filter(doc => doc.data().tenantId === tenantId).map(doc => pick(doc, ['productName', 'productId', 'qty', 'lineTotalMinor'])) });
    }
    const targetIds = targetKeys.slice(0, 3);
    const audits = await Promise.all(targetIds.map(id => db.collection('audit_logs').where('tenantId', '==', tenantId).where('entityId', '==', id).get()));
    report.audit = audits.flatMap(snap => snap.docs.map(doc => pick(doc, ['action', 'entityType', 'entityId', 'actorStaffId', 'createdAt'])));
    require('node:fs').writeFileSync(path.resolve(__dirname, '../.tmp/vip1-payment-search-evidence.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally { await app.delete(); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
