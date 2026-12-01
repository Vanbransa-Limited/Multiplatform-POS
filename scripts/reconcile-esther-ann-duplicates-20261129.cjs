'use strict';
// User confirmed both pairs were entered twice. Default: read-only preview.
// Reuse voidSale so stock restoration, locks and audit follow the normal path.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash } = require('node:crypto');
const backend = require('node:module').createRequire(path.resolve(__dirname, '../backend/functions/package.json'));
const { Timestamp } = backend('firebase-admin/firestore');
const { deterministicId } = require('../backend/functions/lib/shared/identifiers');
const tenantId = 'tenant-01', branchId = 'branch-nai-01', archiveId = 'esther-ann-duplicates-20261129';
const pairs = [
  { duplicate: 'sale-fe0832c8a16e674fb071f6de242f4fa180e193164a050865', paid: 'sale-6373d620c3cc0adedcf534d97fa693242e52b79b59325b66',
    invoice: 'INV-BH001-003537', paidInvoice: 'INV-BH001-003540', totalMinor: 125000, reference: 'UKROW46C3N', receiptMinor: 135000 },
  { duplicate: 'sale-5c11ae89f92358543ffbd737ee9a4759016a4d121d480b8f', paid: 'sale-91599ac5e96fbbce5bb2ab885381428a9af92904b86a5596',
    invoice: 'INV-BH001-003560', paidInvoice: 'INV-BH001-003562', totalMinor: 10000, reference: 'UKRD33QV5Y', receiptMinor: 10000 },
];
const stable = v => v?.toMillis ? { timestampMs: v.toMillis() } : Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])) : v;
const fingerprint = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const signature = docs => docs.map(d=>{const x=d.data();return [x.productId,x.qty,x.unitPriceMinor,x.lineTotalMinor,x.discountMinor||0,x.taxMinor||0];})
  .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
const authorization = 'User explicitly confirmed on 29 November 2026 that both Esther 003537/003540 and Ann 003560/003562 were the same orders entered twice.';

async function prepareRepair(db, { apply = false, expectedHash } = {}) {
  return db.runTransaction(async tx=>{
    const archiveRef=db.doc(`reconciliation_archives/${archiveId}`), archive=await tx.get(archiveRef);
    if(archive.exists) {
      assert.equal(archive.data().tenantId,tenantId);
      assert.equal(archive.data().authorization,authorization);
      return {result:'previously authorized',hash:archive.data().sourceFingerprint,archiveId};
    }
    const branch=await tx.get(db.doc(`branches/${branchId}`));
    assert.equal(branch.data()?.tenantId,tenantId); assert.equal(branch.data().status,'active');
    const originals=[branch];
    for(const pair of pairs){
      const [dup,paid,claim]=await tx.getAll(db.doc(`sales/${pair.duplicate}`),db.doc(`sales/${pair.paid}`),
        db.doc(`payment_receipt_claims/${deterministicId('mpesa-receipt',`${tenantId}:${pair.reference}`)}`));
      for(const doc of [dup,paid]) {
        const d=doc.data(); assert.equal(d?.tenantId,tenantId); assert.equal(d.branchId,branchId);
        assert.equal(d.status,'completed'); assert.equal(d.totalMinor,pair.totalMinor);
        assert.equal(deterministicId('sale',`${tenantId}:${d.idempotencyKey}`),doc.id);
        assert.ok(!d.proformaId&&!d.etr&&!d.etrReceiptId&&!['signed','fiscalized'].includes(String(d.fiscalStatus||'').toLowerCase()));
        assert.equal(d.soldAt.toDate().toISOString().slice(0,10),'2026-11-27');
      }
      assert.equal(dup.data().invoiceNumber,pair.invoice); assert.equal(paid.data().invoiceNumber,pair.paidInvoice);
      assert.equal(dup.data().staffId,paid.data().staffId);
      assert.ok(dup.data().soldAt.toMillis()<paid.data().soldAt.toMillis());
      assert.ok(Number(dup.data().checkoutExpiresAt?.toMillis?.()||0)<Date.now(),'Checkout in progress');
      assert.ok(!dup.data().checkoutStkKey,'Review any pending M-Pesa prompt first');
      const [dupLedger,paidLedger,dupLines,paidLines,movements,receiptLedger]=await Promise.all([
        tx.get(db.collection('payments').where('saleId','==',dup.id)),tx.get(db.collection('payments').where('saleId','==',paid.id)),
        tx.get(db.collection('sale_lines').where('saleId','==',dup.id)),tx.get(db.collection('sale_lines').where('saleId','==',paid.id)),
        tx.get(db.collection('stock_movements').where('referenceId','==',dup.id)),
        tx.get(db.collection('payments').where('tenantId','==',tenantId).where('reference','==',pair.reference)),
      ]);
      for(const doc of [...dupLedger.docs,...paidLedger.docs,...dupLines.docs,...paidLines.docs,...movements.docs]) assert.equal(doc.data().tenantId,tenantId);
      assert.equal(dupLedger.size,1); const credit=dupLedger.docs[0].data();
      assert.equal(credit.method,'credit'); assert.ok(!credit.settledAt); assert.equal(credit.amountMinor,pair.totalMinor); assert.equal(credit.status,'completed');
      assert.ok(dupLines.size>0); assert.deepEqual(signature(dupLines.docs),signature(paidLines.docs));
      assert.equal(paidLedger.size,2);
      assert.ok(paidLedger.docs.some(d=>d.data().method==='credit'&&d.data().settledAt&&d.data().settledReference===pair.reference));
      assert.ok(paidLedger.docs.some(d=>d.data().method==='mpesa'&&d.data().status==='completed'&&d.data().reference===pair.reference&&d.data().amountMinor===pair.totalMinor&&d.data().verified===false));
      assert.equal(claim.data()?.tenantId,tenantId); assert.equal(claim.data().limitMinor,pair.receiptMinor);
      assert.equal(claim.data().allocatedMinor,pair.receiptMinor); assert.equal(claim.data().verified,false);
      assert.ok(claim.data().targets.includes(`sale:${paid.id}`)); assert.ok(!claim.data().targets.includes(`sale:${dup.id}`));
      assert.equal(receiptLedger.docs.filter(d=>d.data().status==='completed').reduce((n,d)=>n+d.data().amountMinor,0),pair.receiptMinor);
      originals.push(dup,paid,claim,...dupLedger.docs,...paidLedger.docs,...dupLines.docs,...paidLines.docs,...movements.docs,...receiptLedger.docs);
      for(const movement of movements.docs){
        const d=movement.data(); assert.equal(d.type,'SALE'); assert.equal(d.branchId,branchId); assert.ok(d.qty<0);
        const balance=await tx.get(db.doc(`stock_balances/${branchId}_${d.productId}_${d.location}`));
        assert.equal(balance.data()?.tenantId,tenantId); assert.equal(balance.data().branchId,branchId); originals.push(balance);
      }
    }
    const records=[...new Map(originals.map(d=>[d.ref.path,{path:d.ref.path,data:d.data()}])).values()].sort((a,b)=>a.path.localeCompare(b.path));
    const hash=fingerprint(records);
    if(apply){
      assert.equal(expectedHash,hash,'Records changed after preview; review again');
      const now=Timestamp.now();
      tx.create(archiveRef,{tenantId,branchId,authorization,sourceFingerprint:hash,records,status:'authorized',createdAt:now});
      tx.create(db.doc(`audit_logs/${archiveId}`),{tenantId,branchId,actorStaffId:`reconciliation:${archiveId}`,action:'sale.duplicate_void_authorized',
        entityType:'reconciliation',entityId:archiveId,metadata:{authorization,invoices:pairs.map(p=>p.invoice),removedDuplicateDebtMinor:135000},createdAt:now});
    }
    return {result:apply?'authorized':'dry run; no writes',hash,archiveId,removedDuplicateDebtKES:1350,
      plan:pairs.map(p=>({void:p.invoice,keepPaid:p.paidInvoice,duplicateKES:p.totalMinor/100,reference:p.reference})),authorization};
  });
}

async function verifyRepair(db){
  const archive=(await db.doc(`reconciliation_archives/${archiveId}`).get()).data(); assert.ok(archive);
  const preserved=archive.records.filter(row=>row.path.startsWith('payment_receipt_claims/')
    ||(row.path.startsWith('payments/')&&!pairs.some(p=>row.data.saleId===p.duplicate))
    ||(row.path.startsWith('sales/')&&pairs.some(p=>row.path===`sales/${p.paid}`)));
  for(const row of preserved) assert.equal(fingerprint((await db.doc(row.path).get()).data()),fingerprint(row.data),`Changed preserved record ${row.path}`);
  for(const pair of pairs){
    assert.equal((await db.doc(`sales/${pair.duplicate}`).get()).data().status,'VOIDED');
    const ledger=await db.collection('payments').where('saleId','==',pair.duplicate).get();
    assert.equal(ledger.size,1); assert.equal(ledger.docs[0].data().method,'credit'); assert.equal(ledger.docs[0].data().status,'voided');
    const moves=await db.collection('stock_movements').where('referenceId','==',pair.duplicate).get();
    const originals=archive.records.filter(r=>r.path.startsWith('stock_movements/')&&r.data.referenceId===pair.duplicate);
    assert.equal(moves.docs.filter(d=>d.data().type==='SALE_VOID').length,originals.length);
    for(const row of originals) assert.ok(moves.docs.some(d=>d.data().type==='SALE_VOID'&&d.data().productId===row.data.productId&&d.data().location===row.data.location&&d.data().qty===-row.data.qty));
  }
  return {verified:true,voidedInvoices:pairs.map(p=>p.invoice),removedDuplicateDebtKES:1350,existingPaymentsAndReceiptLimitsUnchanged:true,stockRestoredOnce:true,archiveId};
}

async function applyRepair(db, voidSale, { expectedHash, confirmedDuplicates = false }={}){
  assert.equal(confirmedDuplicates,true,'User confirmation that both pairs are duplicates is required');
  assert.match(expectedHash||'',/^[a-f0-9]{64}$/);
  await prepareRepair(db,{apply:true,expectedHash});
  for(const pair of pairs){
    const sale=(await db.doc(`sales/${pair.duplicate}`).get()).data();
    await voidSale.run({auth:{uid:'user-authorized-maintenance',token:{tenant_id:tenantId,staff_id:`reconciliation:${archiveId}`,staff_role:'owner'}},
      data:{saleUuid:sale.idempotencyKey,reason:`User confirmed duplicate of ${pair.paidInvoice}, paid with ${pair.reference}; entered twice. ${archiveId}`}});
  }
  const result=await verifyRepair(db);
  await db.doc(`reconciliation_archives/${archiveId}`).update({status:'complete',completedAt:Timestamp.now(),result});
  return result;
}

async function main(){
  const args=process.argv.slice(2),value=k=>args.includes(k)?args[args.indexOf(k)+1]:null;
  assert.equal(Number(process.versions.node.split('.')[0]),22,'Node 22 required');
  assert.equal(value('--project'),'vanbransa-pos','Explicit production project required');
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST,'Production entry point cannot use an emulator override');
  const {initializeApp,applicationDefault}=backend('firebase-admin/app');
  const app=initializeApp({projectId:'vanbransa-pos',credential:applicationDefault()});
  const {db}=require('../backend/functions/lib/lib/firebase');
  try{
    const result=args.includes('--verify')?await verifyRepair(db):args.includes('--apply')
      ?await applyRepair(db,require('../backend/functions/lib/modules/sales/settle').voidSale,{expectedHash:value('--expected-hash'),confirmedDuplicates:args.includes('--confirmed-duplicates')})
      :await prepareRepair(db);
    console.log(JSON.stringify(result,null,2));
  }finally{await app.delete();}
}
module.exports={prepareRepair,applyRepair,verifyRepair,pairs,tenantId,branchId,archiveId};
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
