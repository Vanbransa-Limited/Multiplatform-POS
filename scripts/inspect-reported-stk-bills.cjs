'use strict';
// Read-only evidence for reported invoices/orders. No provider calls or writes.
const assert = require('node:assert/strict');
const path = require('node:path');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const stable = value => value?.toDate ? value.toDate().toISOString() : Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stable(item)])) : value;
async function main() {
  const args = process.argv.slice(2), value = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
  assert.equal(Number(process.versions.node.split('.')[0]), 22);
  assert.equal(value('--project'), 'vanbransa-pos');
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST);
  const tenantId = value('--tenant'), branchId = value('--branch');
  assert.match(tenantId || '', /^[A-Za-z0-9_-]{1,128}$/);
  assert.match(branchId || '', /^[A-Za-z0-9_-]{1,128}$/);
  const { initializeApp, applicationDefault } = backend('firebase-admin/app');
  const { getFirestore } = backend('firebase-admin/firestore');
  const app = initializeApp({ projectId: 'vanbransa-pos', credential: applicationDefault() });
  const db = getFirestore(app);
  const pick = (doc, fields) => ({ id: doc.id, ...stable(Object.fromEntries(fields.filter(key => doc.data()?.[key] !== undefined).map(key => [key, doc.data()[key]]))) });
  try {
    const branch = await db.doc(`branches/${branchId}`).get();
    assert.equal(branch.data()?.tenantId, tenantId);
    const staff = await db.collection('staff').where('tenantId', '==', tenantId).select('name').get();
    const names = new Map(staff.docs.map(doc => [doc.id, doc.data().name]));
    const saleFields = ['tenantId', 'branchId', 'invoiceNumber', 'orderReference', 'totalMinor', 'status', 'staffId', 'idempotencyKey', 'checkoutId', 'checkoutStkKey', 'checkoutSaleIds', 'checkoutExpiresAt', 'createdAt', 'updatedAt', 'tableNumber', 'tabId'];
    const attemptFields = ['tenantId', 'branchId', 'status', 'staffId', 'amountMinor', 'receipt', 'orderReference', 'resultCode', 'resultDesc', 'settlementStatus', 'settlementSaleIds', 'settledSaleIds', 'settledMinor', 'requestedAt', 'completedAt', 'updatedAt', 'idempotencyKey', 'source', 'verifiedBy'];
    const saleQueries = await Promise.all([
      ...['INV-BH001-004388', 'INV-BH001-004630'].map(invoice => db.collection('sales').where('tenantId', '==', tenantId).where('invoiceNumber', '==', invoice).get()),
      ...['ORD-VIP 1-597154', 'ORD-2-464133'].map(order => db.collection('sales').where('tenantId', '==', tenantId).where('orderReference', '==', order).get()),
    ]);
    const sales = [...new Map(saleQueries.flatMap(snap => snap.docs).filter(doc => doc.data().branchId === branchId).map(doc => [doc.id, doc])).values()];
    const attempts = await db.collection('mpesa_payments').where('tenantId', '==', tenantId).select(...attemptFields).get();
    const relevant = attempts.docs.filter(doc => doc.data().branchId === branchId && (String(stable(doc.data().requestedAt) || '') >= '2026-12-06' || (doc.data().settlementSaleIds || []).some(id => sales.some(sale => sale.id === id))));
    const bills = [];
    for (const sale of sales) {
      const payments = await db.collection('payments').where('saleId', '==', sale.id).get();
      bills.push({ ...pick(sale, saleFields), staffName: names.get(sale.data().staffId), payments: payments.docs.filter(doc => doc.data().tenantId === tenantId).map(doc => pick(doc,
        ['tenantId', 'branchId', 'saleId', 'method', 'amountMinor', 'reference', 'status', 'verified', 'settledAt', 'paidAt', 'createdAt', 'source', 'receivedByStaffId', 'receiptAllocationId', 'settledReference'])) });
    }
    const vipRelated = await db.collection('sales').where('tenantId', '==', tenantId)
      .where('staffId', '==', bills.find(row => row.invoiceNumber === 'INV-BH001-004470')?.staffId || 'missing').get();
    const relatedBills = [];
    for (const sale of vipRelated.docs.filter(doc => doc.data().branchId === branchId
      && ((String(stable(doc.data().createdAt) || '') >= '2026-12-06' && String(stable(doc.data().createdAt) || '') < '2026-12-07' && doc.data().totalMinor === 50000)
        || (String(stable(doc.data().createdAt) || '') >= '2026-12-04' && doc.data().totalMinor === 20000)))) {
      const [lines, payments] = await Promise.all([
        db.collection('sale_lines').where('saleId', '==', sale.id).get(),
        db.collection('payments').where('saleId', '==', sale.id).get(),
      ]);
      relatedBills.push({ ...pick(sale, saleFields),
        lines: lines.docs.filter(doc => doc.data().tenantId === tenantId).map(doc => pick(doc, ['productId', 'productName', 'qty', 'unitPriceMinor', 'lineTotalMinor'])),
        payments: payments.docs.filter(doc => doc.data().tenantId === tenantId).map(doc => pick(doc, ['method', 'amountMinor', 'reference', 'status', 'settledAt', 'verified', 'paidAt'])) });
    }
    const evidence = { readOnly: true, writes: 0, tenantId, branchId, bills, relatedBills,
      attempts: relevant.map(doc => ({ ...pick(doc, attemptFields), staffName: names.get(doc.data().staffId) })) };
    require('node:fs').mkdirSync(path.resolve(__dirname, '../.tmp'), { recursive: true });
    require('node:fs').writeFileSync(path.resolve(__dirname, '../.tmp/reported-stk-bills-evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ ...evidence, attempts: evidence.attempts.filter(row => row.settlementSaleIds?.some(id => sales.some(sale => sale.id === id))) }, null, 2));
  } finally { await app.delete(); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
