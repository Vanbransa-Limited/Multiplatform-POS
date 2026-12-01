'use strict';
// INV-BH001-003717 (walk-in, 29 Nov 13:26) repeats the six items Stacy re-billed at VIP 2 as
// INV-BH001-003775/003777/003778, which M-Pesa UKTIM4GZI1 (KES 1,700) fully paid that evening.
// This withdraws the unpaid duplicate; it does not invent a second payment.
const assert=require('node:assert/strict'),path=require('node:path'),{createHash}=require('node:crypto');
const backend=require('node:module').createRequire(path.resolve(__dirname,'../backend/functions/package.json'));
const {Timestamp}=backend('firebase-admin/firestore');
const {deterministicId}=require('../backend/functions/lib/shared/identifiers');
const T='tenant-01',B='branch-nai-01',saleId='sale-6ac7e918594fc45895627f04d9a79f3d123c2d819488d06b';
const uuid='45d72a97-2a4b-4a4c-addb-2557274a9b00',archiveId='stacy-duplicate-003717-20261130';
const actor=`reconciliation:${archiveId}`;
const reason='Duplicate of VIP 2 bills INV-BH001-003775/003777/003778 (same six items, KES 1,700), already paid by M-Pesa UKTIM4GZI1; withdraw duplicate INV-BH001-003717. No new payment is recorded.';
const stable=v=>v?.toMillis?{timestampMs:v.toMillis()}:Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
async function prepare(db,{apply=false,expectedHash}={}){
  return db.runTransaction(async tx=>{
    const archiveRef=db.doc(`reconciliation_archives/${archiveId}`),archive=await tx.get(archiveRef);
    if(archive.exists){assert.equal(archive.data().tenantId,T);assert.equal(archive.data().reason,reason);return{result:'previously authorized',hash:archive.data().sourceFingerprint,archiveId};}
    const sale=await tx.get(db.doc(`sales/${saleId}`)),branch=await tx.get(db.doc(`branches/${B}`)),d=sale.data();
    assert.equal(branch.data()?.tenantId,T);assert.equal(branch.data().status,'active');
    assert.equal(d?.tenantId,T);assert.equal(d.branchId,B);assert.equal(d.invoiceNumber,'INV-BH001-003717');assert.equal(d.status,'completed');
    assert.equal(d.staffId,'staff-6ca0f1778ce752e79122c252d76b0ffc90cfa26228a86c81');assert.equal(d.totalMinor,170000);assert.equal(d.subtotalMinor,170000);assert.equal(d.discountMinor,0);
    assert.equal(d.idempotencyKey,uuid);assert.equal(deterministicId('sale',`${T}:${uuid}`),saleId);
    assert.equal(d.soldAt.toDate().toISOString().slice(0,10),'2026-11-29');
    assert.ok(!d.proformaId&&!d.etr&&!d.etrReceiptId&&!['signed','fiscalized'].includes(String(d.fiscalStatus||'').toLowerCase()));
    assert.ok(Number(d.checkoutExpiresAt?.toMillis?.()||0)<Date.now(),'Payment in progress');assert.ok(!d.checkoutStkKey,'Review the M-Pesa prompt first');
    const [payments,lines,movements]=await Promise.all([
      tx.get(db.collection('payments').where('saleId','==',saleId)),tx.get(db.collection('sale_lines').where('saleId','==',saleId)),tx.get(db.collection('stock_movements').where('referenceId','==',saleId))]);
    assert.ok([...payments.docs,...lines.docs,...movements.docs].every(x=>x.data().tenantId===T));
    assert.equal(payments.size,1);const credit=payments.docs[0].data();assert.equal(credit.method,'credit');assert.equal(credit.amountMinor,170000);assert.equal(credit.status,'completed');assert.ok(!credit.settledAt);
    const actual=lines.docs.map(x=>{const l=x.data();return[l.productId,l.qty,l.unitPriceMinor,l.discountMinor,l.lineTotalMinor];}).sort((a,b)=>a[0].localeCompare(b[0]));
    const expected=[['product-918a97815efce4dcff3b18d20095f1718e49cd9e12831cd7',1,15000,0,15000],['product-4934d97c76b3a9ae079bf3c52c5c2b66604776d781025c1f',1,15000,0,15000],['product-b6d2cd82c39f32b1629deca86242d8ec6148b33f47dd64e3',1,20000,0,20000],['product-c99cbafe2abddfb6b39840a21a92d65f2609ba461851f7c6',1,50000,0,50000],['product-07f7653d1cb9e16206e373e221b3d2fa268f7de36daef578',1,20000,0,20000],['product-4aa4fb309959028a468a538a907567958cdb53f8ecb0307e',1,50000,0,50000]].sort((a,b)=>a[0].localeCompare(b[0]));
    assert.deepEqual(actual,expected);
    const docs=[sale,...payments.docs,...lines.docs,...movements.docs];
    for(const m of movements.docs){const v=m.data();assert.equal(v.type,'SALE');assert.equal(v.branchId,B);assert.ok(v.qty<0);const balance=await tx.get(db.doc(`stock_balances/${B}_${v.productId}_${v.location}`));assert.equal(balance.data()?.tenantId,T);assert.equal(balance.data().branchId,B);docs.push(balance);}
    const records=docs.map(x=>({path:x.ref.path,data:x.data()})).sort((a,b)=>a.path.localeCompare(b.path)),fingerprint=hash(records);
    if(apply){assert.equal(expectedHash,fingerprint,'Records changed after review');const now=Timestamp.now();
      tx.create(archiveRef,{tenantId:T,branchId:B,saleId,reason,authorization:'Lloyd confirmed voiding duplicate INV-BH001-003717, 30 November 2026',sourceFingerprint:fingerprint,records,status:'authorized',createdAt:now});
      tx.create(db.doc(`audit_logs/${archiveId}`),{tenantId:T,branchId:B,action:'sale.duplicate_void_authorized',actorStaffId:actor,entityType:'sale',entityId:saleId,metadata:{invoiceNumber:d.invoiceNumber,totalMinor:170000,reason,archiveId,paidCounterpartIdentified:true,paidCounterparts:['INV-BH001-003775','INV-BH001-003777','INV-BH001-003778'],receipt:'UKTIM4GZI1'},createdAt:now});}
    return{result:apply?'authorized':'dry run; no writes',hash:fingerprint,invoice:d.invoiceNumber,duplicateDebtKES:1700,restoreMovementCount:movements.size,archiveId,reason};
  });
}
async function verify(db){
  const archive=(await db.doc(`reconciliation_archives/${archiveId}`).get()).data();assert.ok(archive);
  const sale=(await db.doc(`sales/${saleId}`).get()).data();assert.equal(sale.status,'VOIDED');assert.equal(sale.totalMinor,170000);assert.match(sale.voidReason,/duplicate/);
  const ledger=await db.collection('payments').where('saleId','==',saleId).get();assert.equal(ledger.size,1);assert.equal(ledger.docs[0].data().method,'credit');assert.equal(ledger.docs[0].data().status,'voided');
  const moves=await db.collection('stock_movements').where('referenceId','==',saleId).get(),originals=archive.records.filter(r=>r.path.startsWith('stock_movements/'));
  assert.equal(moves.docs.filter(d=>d.data().type==='SALE_VOID').length,originals.length);
  for(const row of originals)assert.ok(moves.docs.some(d=>d.data().type==='SALE_VOID'&&d.data().productId===row.data.productId&&d.data().location===row.data.location&&d.data().qty===-row.data.qty));
  return{verified:true,invoice:'INV-BH001-003717',status:'VOIDED',duplicateDebtRemovedKES:1700,newPaymentsCreated:0,stockRestoredOnce:true,archiveId};
}
async function apply(db,voidSale,{expectedHash,confirmedDuplicate=false}={}){
  assert.equal(confirmedDuplicate,true,'Owner duplicate-removal confirmation required');assert.match(expectedHash||'',/^[a-f0-9]{64}$/);
  await prepare(db,{apply:true,expectedHash});await voidSale.run({auth:{uid:'user-authorized-maintenance',token:{tenant_id:T,staff_id:actor,staff_role:'owner'}},data:{saleUuid:uuid,reason}});
  const result=await verify(db);await db.doc(`reconciliation_archives/${archiveId}`).update({status:'complete',completedAt:Timestamp.now(),result});return result;
}
async function main(){const args=process.argv.slice(2),value=k=>args.includes(k)?args[args.indexOf(k)+1]:null;
  assert.equal(Number(process.versions.node.split('.')[0]),22);assert.equal(value('--project'),'vanbransa-pos');assert.ok(!process.env.FIRESTORE_EMULATOR_HOST);
  const {initializeApp,applicationDefault}=backend('firebase-admin/app'),app=initializeApp({projectId:'vanbransa-pos',credential:applicationDefault()}),{db}=require('../backend/functions/lib/lib/firebase');
  try{console.log(JSON.stringify(args.includes('--verify')?await verify(db):args.includes('--apply')?await apply(db,require('../backend/functions/lib/modules/sales/settle').voidSale,{expectedHash:value('--expected-hash'),confirmedDuplicate:args.includes('--confirmed-duplicate')}):await prepare(db),null,2));}finally{await app.delete();}}
module.exports={prepare,apply,verify,T,B,saleId,uuid,archiveId};
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
