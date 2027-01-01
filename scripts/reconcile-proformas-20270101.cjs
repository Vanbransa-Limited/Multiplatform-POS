'use strict';
// Three reviewed proforma corrections, 1 January 2027. Default is a read-only dry run.
//
// austria: the embassy paid KES 40,000 + 26,300 on PF-261207-01 (70,500); the remaining 4,200 is a
//   deduction the business allowed. On 29 Dec the same 40,000 transfer was entered again on
//   PF-261202-01, the 58,000 quote PF-261207-01 had replaced, leaving 18,000 falsely owed.
//   Closes the first with the deduction on record, voids the second entry, retires the old quote.
// kncc: registers PF-OC29 and PF-0001..3. Together they re-present eight open till bills on the
//   Diana account, to the shilling, so those receivables move onto the proformas: owed once.
// lile: PF-261218-01 (Mr. Li Le, screen booking, KES 10,000) was never this system's business. Takes it
//   off the register, which has no cancelled state, and voids the receipt recorded on it. The whole
//   invoice stays in the archive, and its number stays reserved.
//
// node scripts/reconcile-proformas-20270101.cjs --job austria|kncc|lile --project vanbransa-pos
// ... --apply --expected-hash <hash from the dry run>
const assert = require('node:assert/strict'), path = require('node:path'), { createHash } = require('node:crypto');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const { Timestamp } = backend('firebase-admin/firestore');

const TENANT = 'tenant-01', BRANCH = 'branch-nai-01';
const JUDITH = 'staff-073f331f9793cae5c133b69f034d593420e102389e798ecd';
const AUSTRIA = {
  archiveId: 'austria-closure-20270101', allowedMinor: 420000,
  current: 'proforma-59429749b3de12153ddf3ece0117a2245bc0cb6f4d06ebc3',
  replaced: 'proforma-a7d6b67bb290956b19ad152ff3e24eefc792a1c0428ee430',
  duplicate: 'proforma-payment-116a79f10a82b3c0037bb49cc94c2f220e576ec5dbd8d78d',
};
const LILE = {
  archiveId: 'lile-removal-20270101', proforma: 'proforma-5f58085695e8853b9d23c3c0a50ea272fe64ac7f911c30c0',
  payment: 'proforma-payment-35805f527cd3d54efdd7a76deec51bcccfdeffbb0a5649c4',
};
const business = { name: 'Savahope Ltd', address: 'The Navigators, Kindaruma Road, Nairobi, Kenya', phone: '+254 141 761 447', email: '', kraPin: 'P052136964I' };
const centre = { company: 'Kenya National Cultural Centre', address: 'Nairobi, Kenya', phone: '', email: '', kraPin: 'P051579611J' };
const buffet = (number, department, committee, where, amount, sha256) => ({ sha256, invoice: {
  business, client: { ...centre, name: department }, number, date: '2026-11-11', dueDate: '2026-12-11',
  subject: `Buffet (breakfast & lunch) – ${committee}`, terms: 'Payment due within 30 days of the invoice date.', paybill: 'Buy Goods till: 4567515', bank: {},
  lines: [{ description: `Buffet (breakfast & lunch) set-up for the ${committee}, held at the ${where}`, qty: 1, unitMinor: amount * 100 }] } });
const KNCC = {
  archiveId: 'kncc-proformas-20270101', customerId: 'customer-5112c981f7941294852afaf08f41750c8f76c72850cd76f2',
  groups: [{
    bills: { 'INV-BH001-000932': 18160, 'INV-BH001-000956': 8940, 'INV-BH001-000974': 200, 'INV-BH001-001026': 1400, 'INV-BH001-001691': 80730 },
    documents: [{ sha256: 'c7653460157e9861437352a877d1835a0d09047cdb8c0262c2c7c82fe9f0ad71', invoice: {
      business, client: { ...centre, name: 'KNCC', company: '', address: 'Nairobi' }, number: 'PF-OC29', date: '2026-10-29', dueDate: '2026-10-30',
      subject: 'FOOD', lpo: 'LPO 29', terms: 'Payment due by 30/10/2026.', paybill: 'Buy Goods till: 4567515', bank: {},
      lines: [['08/10/26 Breakfast & Lunch', 18160], ['09/10/26 Breakfast & Lunch', 10540], ['26/27/10/26 Breakfast & Lunch Buffet', 80730]]
        .map(([description, amount]) => ({ description, qty: 1, unitMinor: amount * 100 })) } }],
  }, {
    bills: { 'INV-BH001-001692': 9100, 'INV-BH001-001724': 15000, 'INV-BH001-001783': 27000 },
    documents: [
      buffet('PF-0001', 'Human Resource Department', 'Interview Committee', 'Board Room on 28th & 29th October 2026', 19000, '4b602527657c2cb94cdd79251ce5cc359801218bdf9175dbeb07e5181c938e13'),
      buffet('PF-0002', 'Finance Department', 'Tender Opening Committee', "Auditors' Office on 29th & 30th October 2026", 15650, '9cdc49ca368c06199f799eb034bb7782a75bbe959c8245ce3c18d4276bdf7e2b'),
      buffet('PF-0003', 'Human Resource Department', 'Performance Contract Evaluation', 'Board Room on 30th October 2026', 16450, '5427f4489ff43a757d791bf6838a8ab567e9a9fdba546827b3a40fcb81fe12e2'),
    ],
  }],
};
const id = (prefix, value) => `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 48)}`;
const stable = v => v?.toMillis ? { timestampMs: v.toMillis() } : Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const fingerprint = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const sum = rows => rows.reduce((total, n) => total + n, 0);

async function guarded(db, tx, { archiveId, apply, expectedHash, docs, summary, reason, write }) {
  const records = docs.map(doc => ({ path: doc.ref.path, data: doc.data() }));
  const hash = fingerprint({ archiveId, summary, records });
  if (!apply) return { result: 'dry run; no writes', hash, ...summary };
  assert.equal(expectedHash, hash, 'Records changed since the reviewed dry run');
  const now = Timestamp.now(), actor = `reconciliation:${archiveId}`;
  tx.create(db.doc(`reconciliation_archives/${archiveId}`), { tenantId: TENANT, branchId: BRANCH, records, sourceFingerprint: hash, summary, reason, createdAt: now });
  const audit = (suffix, action, entityType, entityId, metadata) => tx.create(db.doc(`audit_logs/${archiveId}-${suffix}`),
    { tenantId: TENANT, branchId: BRANCH, actorType: 'user_authorized_maintenance', actorStaffId: actor, action, entityType, entityId, metadata: { ...metadata, reason }, createdAt: now });
  write({ now, actor, audit });
  return { result: 'applied', archiveId, ...summary };
}
async function done(db, tx, archiveId) {
  const archive = await tx.get(db.doc(`reconciliation_archives/${archiveId}`));
  return archive.exists ? { result: 'already applied', archiveId } : null;
}

const austria = (db, options = {}) => db.runTransaction(async tx => {
  const { archiveId, allowedMinor, ...ids } = AUSTRIA;
  const applied = await done(db, tx, archiveId); if (applied) return applied;
  const [current, replaced, duplicate] = await tx.getAll(db.doc(`proformas/${ids.current}`), db.doc(`proformas/${ids.replaced}`), db.doc(`payments/${ids.duplicate}`));
  const ledger = async pf => (await tx.get(db.collection('payments').where('proformaId', '==', pf))).docs;
  const [paid, old] = [await ledger(ids.current), await ledger(ids.replaced)];
  for (const doc of [current, replaced, duplicate, ...paid]) assert.equal(doc.data()?.tenantId, TENANT);
  assert.deepEqual([current.data().invoice.number, replaced.data().invoice.number], ['PF-261207-01', 'PF-261202-01']);
  assert.equal(current.data().correctsProformaId, ids.replaced);
  assert.ok(!current.data().linkedSaleId && !replaced.data().linkedSaleId);
  assert.deepEqual(paid.map(doc => [doc.data().reference, doc.data().amountMinor, doc.data().status]).sort(),
    [['FTX26338CDUZX', 4000000, 'completed'], ['FTX26344CNVAM', 2630000, 'completed']]);
  assert.equal(current.data().invoice.dueMinor - 6630000, allowedMinor);
  assert.deepEqual(old.map(doc => doc.id), [ids.duplicate]);
  assert.deepEqual([duplicate.data().reference, duplicate.data().amountMinor, duplicate.data().status], ['FTX26338CDUZX', 4000000, 'completed']);
  const oldDue = replaced.data().invoice.dueMinor;
  return guarded(db, tx, { ...options, archiveId, docs: [current, replaced, ...paid, duplicate],
    summary: { closed: 'PF-261207-01', receivedKES: 66300, deductionAllowedKES: 4200, retired: 'PF-261202-01', voidedDuplicateKES: 40000, falselyOwedKES: 18000 },
    reason: 'Lloyd, 1 January 2027: Austria is paid; the KES 4,200 short was an allowed deduction, and the second entry of the KES 40,000 transfer was a double entry.',
    write: ({ now, audit }) => {
      tx.update(current.ref, { paymentStatus: 'paid', outstandingMinor: 0, writtenOffMinor: allowedMinor, paidAt: current.data().lastPaymentAt, reconciliationId: archiveId, updatedAt: now });
      tx.update(duplicate.ref, { status: 'voided', voidedAt: now, voidReason: 'Same bank transfer already recorded on PF-261207-01', reconciliationId: archiveId });
      // 'paid' is the register's only closed state; replacedByNumber says why it is closed.
      tx.update(replaced.ref, { paymentStatus: 'paid', paidMinor: 0, outstandingMinor: 0, writtenOffMinor: oldDue,
        replacedByProformaId: ids.current, replacedByNumber: 'PF-261207-01', closedAt: now, reconciliationId: archiveId, updatedAt: now });
      audit('current', 'proforma.deduction_allowed', 'proforma', ids.current, { number: 'PF-261207-01', writtenOffMinor: allowedMinor });
      audit('duplicate', 'payment.voided', 'payment', ids.duplicate, { reference: 'FTX26338CDUZX', amountMinor: 4000000 });
      audit('replaced', 'proforma.replaced', 'proforma', ids.replaced, { number: 'PF-261202-01', replacedBy: 'PF-261207-01' });
    } });
});

const kncc = (db, options = {}) => db.runTransaction(async tx => {
  const { parseProforma } = require('../backend/functions/lib/modules/proformas');
  const { archiveId, customerId, groups } = KNCC;
  const applied = await done(db, tx, archiveId); if (applied) return applied;
  const staff = await tx.get(db.doc(`staff/${JUDITH}`));
  assert.deepEqual([staff.data()?.tenantId, staff.data()?.status], [TENANT, 'active']);
  const docs = [], plan = [];
  for (const group of groups) {
    const invoices = group.documents.map(row => {
      const invoice = parseProforma(row.invoice), pf = id('proforma', `${TENANT}:${archiveId}:${invoice.number}`);
      return { ...row, invoice, id: pf, ref: db.doc(`proformas/${pf}`), numberRef: db.doc(`proforma_numbers/${id('number', `${TENANT}:${invoice.number.toUpperCase()}`)}`) };
    });
    for (const doc of await tx.getAll(...invoices.flatMap(row => [row.ref, row.numberRef]))) assert.ok(!doc.exists, `${doc.ref.path} already exists`);
    const bills = [];
    for (const [number, amount] of Object.entries(group.bills)) {
      const found = (await tx.get(db.collection('sales').where('tenantId', '==', TENANT).where('invoiceNumber', '==', number))).docs;
      assert.equal(found.length, 1, number);
      const sale = found[0], data = sale.data();
      assert.deepEqual([data.customerId, data.branchId, data.status, data.totalMinor, data.proformaId ?? null], [customerId, BRANCH, 'completed', amount * 100, null], number);
      const ledger = (await tx.get(db.collection('payments').where('saleId', '==', sale.id))).docs;
      assert.equal(ledger.length, 1, `${number}: unexpected payment rows`);
      const credit = ledger[0];
      assert.deepEqual([credit.data().method, credit.data().amountMinor, credit.data().status, Boolean(credit.data().settledAt)], ['credit', amount * 100, 'completed', false], `${number} is no longer wholly unpaid`);
      docs.push(sale, credit); bills.push({ number, sale, credit });
    }
    // The whole case for moving the debt is that both sides are the same money.
    assert.equal(sum(invoices.map(row => row.invoice.dueMinor)), sum(bills.map(row => row.credit.data().amountMinor)), 'proformas and till bills differ');
    plan.push({ invoices, bills });
  }
  const all = plan.flatMap(group => group.invoices);
  return guarded(db, tx, { ...options, archiveId, docs,
    summary: { registeredKES: Object.fromEntries(all.map(row => [row.invoice.number, row.invoice.dueMinor / 100])),
      totalKES: sum(all.map(row => row.invoice.dueMinor)) / 100, tillBillsMoved: plan.flatMap(group => group.bills.map(row => row.number)) },
    reason: 'Supplied Savahope proformas to KNCC. They re-present these open till bills for the same amounts, so the debt is carried once, on the proformas.',
    write: ({ now, actor, audit }) => {
      for (const { invoices, bills } of plan) {
        const numbers = invoices.map(row => row.invoice.number), saleIds = bills.map(row => row.sale.id);
        for (const row of invoices) {
          tx.create(row.ref, { tenantId: TENANT, branchId: BRANCH, invoice: row.invoice, fingerprint: id('content', JSON.stringify({ invoice: row.invoice, branchId: BRANCH })),
            createdAt: now, importedAt: now, createdByStaffId: JUDITH, paymentStatus: 'unpaid', importReference: archiveId, source: { sha256: row.sha256 }, representsSaleIds: saleIds });
          tx.create(row.numberRef, { tenantId: TENANT, proformaId: row.id });
          audit(row.invoice.number, 'proforma.imported', 'proforma', row.id, { number: row.invoice.number, dueMinor: row.invoice.dueMinor, saleIds });
        }
        for (const { number, sale, credit } of bills) {
          tx.update(credit.ref, { settledAt: now, settledByStaffId: actor, settledMethod: 'proforma', settledReference: numbers.join(', '), reconciliationId: archiveId, updatedAt: now });
          tx.update(sale.ref, { billedOnProformaIds: invoices.map(row => row.id), reconciliationId: archiveId, updatedAt: now });
          audit(number, 'sale.billed_on_proforma', 'sale', sale.id, { invoiceNumber: number, proformas: numbers, amountMinor: credit.data().amountMinor });
        }
      }
    } });
});

const lile = (db, options = {}) => db.runTransaction(async tx => {
  const { archiveId, ...ids } = LILE;
  const applied = await done(db, tx, archiveId); if (applied) return applied;
  const proforma = await tx.get(db.doc(`proformas/${ids.proforma}`)), pf = proforma.data();
  const ledger = (await tx.get(db.collection('payments').where('proformaId', '==', ids.proforma))).docs;
  assert.deepEqual([pf?.tenantId, pf?.invoice.number, pf?.invoice.client.name, pf?.invoice.dueMinor, pf?.linkedSaleId ?? null],
    [TENANT, 'PF-261218-01', 'MR.LI LE', 1000000, null]);
  assert.deepEqual(ledger.map(doc => [doc.id, doc.data().reference, doc.data().amountMinor, doc.data().status]),
    [[ids.payment, 'ULJLQ6GAC9', 1000000, 'completed']]);
  return guarded(db, tx, { ...options, archiveId, docs: [proforma, ...ledger],
    summary: { removed: 'PF-261218-01', client: 'MR.LI LE', voidedReceipt: 'ULJLQ6GAC9', takenOffKES: 10000, takingsDay: '2026-12-19' },
    reason: 'Lloyd, 1 January 2027: PF-261218-01 for Mr. Li Le was not for this system.',
    write: ({ now, audit }) => {
      tx.update(ledger[0].ref, { status: 'voided', voidedAt: now, voidReason: 'PF-261218-01 was not for this system', reconciliationId: archiveId });
      tx.delete(proforma.ref);
      audit('payment', 'payment.voided', 'payment', ids.payment, { reference: 'ULJLQ6GAC9', amountMinor: 1000000 });
      audit('proforma', 'proforma.removed', 'proforma', ids.proforma, { number: 'PF-261218-01', dueMinor: 1000000 });
    } });
});

async function main() {
  const args = process.argv.slice(2), value = k => args.includes(k) ? args[args.indexOf(k) + 1] : undefined;
  const job = { austria, kncc, lile }[value('--job')];
  assert.ok(job, 'Pass --job austria, kncc or lile');
  assert.equal(value('--project'), 'vanbransa-pos', 'Pass --project vanbransa-pos');
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST, 'Unset FIRESTORE_EMULATOR_HOST to reach production');
  const { initializeApp, applicationDefault } = backend('firebase-admin/app');
  const app = initializeApp({ projectId: 'vanbransa-pos', credential: applicationDefault() });
  const { db } = require('../backend/functions/lib/lib/firebase');
  try { console.log(JSON.stringify(await job(db, { apply: args.includes('--apply'), expectedHash: value('--expected-hash') }), null, 2)); }
  finally { await app.delete(); }
}
module.exports = { austria, kncc, lile, AUSTRIA, KNCC, LILE, TENANT, BRANCH, JUDITH };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
