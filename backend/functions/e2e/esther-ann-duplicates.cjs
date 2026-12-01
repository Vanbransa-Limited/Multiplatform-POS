'use strict';
const assert=require('node:assert/strict');
if(Number(process.versions.node.split('.')[0])!==22||process.env.GCLOUD_PROJECT!=='demo-tokgut-pos'||!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||'')) throw Error('Node 22 and local demo Firestore emulator required');
const {db}=require('../lib/lib/firebase');
const {Timestamp}=require('firebase-admin/firestore');
const {deterministicId}=require('../lib/shared/identifiers');
const {voidSale}=require('../lib/modules/sales/settle');
const {prepareRepair,applyRepair,verifyRepair,pairs,tenantId:T,branchId:B,archiveId}=require('../../../scripts/reconcile-esther-ann-duplicates-20261129.cjs');
async function main(){
  const batch=db.batch();
  batch.set(db.doc(`branches/${B}`),{tenantId:T,status:'active'});
  const uuids=['f3db10a9-f3f4-4375-b257-2086ec255cc2','e4b1abf3-c9fe-40e7-aee7-1c7356ad4cd1','6c8a3dd0-3b5b-4ecf-bb7a-df3cf1b5b6c3','065f32f2-cfa7-4a13-8022-a55bc9132d7c'];
  for(const [i,p] of pairs.entries()){
    const productId=`demo-product-${i}`;
    for(const [j,id] of [p.duplicate,p.paid].entries()){
      batch.set(db.doc(`sales/${id}`),{tenantId:T,branchId:B,status:'completed',totalMinor:p.totalMinor,staffId:`staff-${i}`,
        idempotencyKey:uuids[i*2+j],invoiceNumber:j?p.paidInvoice:p.invoice,soldAt:Timestamp.fromDate(new Date(`2026-11-27T10:${j?'20':'00'}:00Z`)),fiscalStatus:'pending'});
      batch.set(db.doc(`payments/${id}-credit`),{tenantId:T,saleId:id,method:'credit',amountMinor:p.totalMinor,status:'completed',
        ...(j?{settledAt:Timestamp.now(),settledReference:p.reference}:{})});
      batch.set(db.doc(`sale_lines/${id}-line`),{tenantId:T,saleId:id,productId,qty:1,unitPriceMinor:p.totalMinor,lineTotalMinor:p.totalMinor,taxMinor:0,discountMinor:0});
      if(j) batch.set(db.doc(`payments/${id}-mpesa`),{tenantId:T,saleId:id,method:'mpesa',amountMinor:p.totalMinor,status:'completed',reference:p.reference,verified:false,paidAt:Timestamp.fromDate(new Date('2026-11-27T11:00:00Z'))});
    }
    batch.set(db.doc(`stock_movements/${p.duplicate}-sale`),{tenantId:T,branchId:B,productId,location:'store',type:'SALE',qty:-1,referenceId:p.duplicate});
    batch.set(db.doc(`stock_balances/${B}_${productId}_store`),{tenantId:T,branchId:B,productId,location:'store',qty:7});
    batch.set(db.doc(`payment_receipt_claims/${deterministicId('mpesa-receipt',`${T}:${p.reference}`)}`),{tenantId:T,branchId:B,reference:p.reference,limitMinor:p.receiptMinor,allocatedMinor:p.receiptMinor,verified:false,targets:[`sale:${p.paid}`]});
    if(p.receiptMinor>p.totalMinor) batch.set(db.doc('payments/demo-other-round'),{tenantId:T,saleId:'demo-other-round',method:'mpesa',amountMinor:p.receiptMinor-p.totalMinor,status:'completed',reference:p.reference,verified:false});
  }
  await batch.commit();
  const preview=await prepareRepair(db);
  assert.equal(preview.result,'dry run; no writes');
  assert.equal((await db.doc(`reconciliation_archives/${archiveId}`).get()).exists,false);
  await assert.rejects(applyRepair(db,voidSale,{expectedHash:preview.hash}),/confirmation/);
  await assert.rejects(applyRepair(db,voidSale,{expectedHash:'0'.repeat(64),confirmedDuplicates:true}),/Records changed/);
  const target=db.doc(`sales/${pairs[0].duplicate}`);
  await target.update({checkoutExpiresAt:Timestamp.fromMillis(Date.now()+60000)});
  await assert.rejects(prepareRepair(db),/Checkout in progress/);
  await target.update({checkoutExpiresAt:Timestamp.fromMillis(0)});
  const line=db.doc(`sale_lines/${pairs[0].duplicate}-line`);
  await line.update({qty:2}); await assert.rejects(prepareRepair(db)); await line.update({qty:1});
  await target.update({tenantId:'other-tenant'}); await assert.rejects(prepareRepair(db)); await target.update({tenantId:T});
  const reviewed=await prepareRepair(db);
  let calls=0;
  await assert.rejects(applyRepair(db,{run:async request=>{if(++calls===2)throw Error('simulated interruption');return voidSale.run(request);}},
    {expectedHash:reviewed.hash,confirmedDuplicates:true}),/simulated interruption/);
  assert.equal((await target.get()).data().status,'VOIDED');
  assert.equal((await db.doc(`sales/${pairs[1].duplicate}`).get()).data().status,'completed');
  await Promise.all([1,2].map(()=>applyRepair(db,voidSale,{expectedHash:reviewed.hash,confirmedDuplicates:true})));
  const result=await verifyRepair(db);
  for(const [i]of pairs.entries()) assert.equal((await db.doc(`stock_balances/${B}_demo-product-${i}_store`).get()).data().qty,8);
  assert.equal((await db.doc(`reconciliation_archives/${archiveId}`).get()).data().status,'complete');
  console.log(JSON.stringify({...result,staleHashBlocked:true,tenantAndItemMismatchBlocked:true,activeCheckoutBlocked:true,interruptedRepairResumed:true,concurrentReplaySafe:true}));
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>db.terminate());
