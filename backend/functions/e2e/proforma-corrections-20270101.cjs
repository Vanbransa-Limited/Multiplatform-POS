'use strict';
const assert = require('node:assert/strict');
require('../../../scripts/lib/test-target.cjs').emulatorTestTarget();
const { db } = require('../lib/lib/firebase');
const { Timestamp } = require('firebase-admin/firestore');
const { payProforma } = require('../lib/modules/proformas');
const { outstandingMinor } = require('../lib/modules/sales/settle');
const { austria, kncc, lile, AUSTRIA, KNCC, LILE, TENANT, BRANCH, JUDITH } = require('../../../scripts/reconcile-proformas-20270101.cjs');
const owned = { tenantId: TENANT, branchId: BRANCH };
const get = async path => (await db.doc(path).get()).data();
const applied = async job => {
  const preview = await job(db);
  await assert.rejects(job(db, { apply: true, expectedHash: 'stale' }), /changed since/);
  assert.equal((await job(db, { apply: true, expectedHash: preview.hash })).result, 'applied');
  assert.equal((await job(db, { apply: true, expectedHash: preview.hash })).result, 'already applied');
};
async function main() {
  // The deposit scenario uses the same invoice in the same emulator.
  for (const doc of (await db.collection('payments').where('proformaId', 'in', [AUSTRIA.current, AUSTRIA.replaced]).get()).docs) await doc.ref.delete();
  const at = Timestamp.now(), seed = db.batch(), set = (path, data) => seed.set(db.doc(path), data);
  const transfer = (proformaId, reference, amountMinor) => ({ ...owned, proformaId, reference, amountMinor, method: 'bank_transfer', status: 'completed', paidAt: at });
  set(`proformas/${AUSTRIA.current}`, { ...owned, correctsProformaId: AUSTRIA.replaced, paymentStatus: 'partial', lastPaymentAt: at, invoice: { number: 'PF-261207-01', dueMinor: 7050000 } });
  set(`proformas/${AUSTRIA.replaced}`, { ...owned, paymentStatus: 'partial', invoice: { number: 'PF-261202-01', dueMinor: 5800000 } });
  set('payments/a1', transfer(AUSTRIA.current, 'FTX26338CDUZX', 4000000));
  set('payments/a2', transfer(AUSTRIA.current, 'FTX26344CNVAM', 2630000));
  set(`payments/${AUSTRIA.duplicate}`, transfer(AUSTRIA.replaced, 'FTX26338CDUZX', 4000000));
  set(`proformas/${LILE.proforma}`, { ...owned, paymentStatus: 'paid', invoice: { number: 'PF-261218-01', dueMinor: 1000000, client: { name: 'MR.LI LE' } } });
  set(`payments/${LILE.payment}`, transfer(LILE.proforma, 'ULJLQ6GAC9', 1000000));
  set(`staff/${JUDITH}`, { tenantId: TENANT, status: 'active' });
  set(`branches/${BRANCH}`, { tenantId: TENANT, status: 'active' });
  set(`tenant_settings/${TENANT}`, { acceptedPaymentMethods: ['bank_transfer'] });
  const bills = KNCC.groups.flatMap(group => Object.entries(group.bills));
  for (const [number, amount] of bills) {
    set(`sales/${number}`, { ...owned, customerId: KNCC.customerId, status: 'completed', totalMinor: amount * 100, invoiceNumber: number });
    set(`payments/${number}`, { tenantId: TENANT, saleId: number, method: 'credit', amountMinor: amount * 100, status: 'completed' });
  }
  await seed.commit();

  await applied(austria);
  const [current, replaced, duplicate] = [await get(`proformas/${AUSTRIA.current}`), await get(`proformas/${AUSTRIA.replaced}`), await get(`payments/${AUSTRIA.duplicate}`)];
  assert.deepEqual([current.paymentStatus, current.outstandingMinor, current.writtenOffMinor], ['paid', 0, 420000]);
  assert.deepEqual([replaced.outstandingMinor, replaced.paidMinor, replaced.replacedByNumber, duplicate.status], [0, 0, 'PF-261207-01', 'voided']);

  await applied(kncc);
  const proformas = (await db.collection('proformas').where('importReference', '==', KNCC.archiveId).get()).docs;
  assert.deepEqual(proformas.map(doc => [doc.data().invoice.number, doc.data().invoice.dueMinor]).sort(),
    [['PF-0001', 1900000], ['PF-0002', 1565000], ['PF-0003', 1645000], ['PF-OC29', 10943000]]);
  for (const [number] of bills) assert.equal(outstandingMinor([await get(`payments/${number}`)]), 0, `${number} is owed on the proforma only`);
  const first = proformas.find(doc => doc.data().invoice.number === 'PF-0001');
  const paid = await payProforma.run({ auth: { token: { tenant_id: TENANT, staff_id: JUDITH, staff_role: 'manager' } },
    data: { proformaId: first.id, requestId: 'kncc-pay', amountMinor: 1900000, method: 'bank_transfer', reference: 'KNCC-1' } });
  assert.equal(paid.paymentStatus, 'paid');

  await applied(lile);
  const archived = await get(`reconciliation_archives/${LILE.archiveId}`);
  assert.equal(await get(`proformas/${LILE.proforma}`), undefined);
  assert.equal((await get(`payments/${LILE.payment}`)).status, 'voided');
  assert.deepEqual(archived.records.map(row => row.data.invoice?.number ?? row.data.reference), ['PF-261218-01', 'ULJLQ6GAC9']);
  console.log('PASS: Austria closes with its deduction and one receipt; KNCC debt moves onto payable proformas once; Li Le leaves the register, archived');
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
