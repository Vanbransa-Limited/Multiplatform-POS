'use strict';
const assert=require('node:assert/strict');
if(Number(process.versions.node.split('.')[0])!==22||process.env.GCLOUD_PROJECT!=='demo-tokgut-pos'||!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||''))throw Error('Node 22 and local demo Firestore emulator required');
const {db}=require('../lib/lib/firebase');
const {Timestamp}=require('firebase-admin/firestore');
const {deterministicId}=require('../lib/shared/identifiers');
const {correctReceiptTotal}=require('../lib/modules/sales/correct-receipt');
const {settleSale}=require('../lib/modules/sales/settle');
const {prepareRepair,applyRepair,verifyRepair,tenantId:T,branchId:B,reference,archiveId,target,originals,claimPath}=require('../../../scripts/reconcile-esther-2400-20261129.cjs');
async function main(){
  const paidAt=Timestamp.fromDate(new Date('2026-11-28T12:58:37.346Z'));
  const uuids=['8c299dc5-d364-453d-bdae-243815d77d69','b16b98ed-69ed-40f7-8056-9cc312772e6f','c34b5cdd-6b1f-45a9-8e50-d01e508a8e42'];
  const batch=db.batch();
  batch.set(db.doc(`branches/${B}`),{tenantId:T,status:'active'});
  batch.set(db.doc(`tenant_settings/${T}`),{tenantId:T,acceptedPaymentMethods:['mpesa']});
  batch.set(db.doc(claimPath),{tenantId:T,branchId:B,reference,limitMinor:125000,allocatedMinor:125000,verified:false,paidAt,
    amountSource:'staff_recorded_receipt',allocationId:`receipt:${T}:${reference}`,targets:originals.map(id=>`sale:${id}`)});
  for(const [i,id]of [...originals,target].entries()){
    const amount=[100000,25000,115000][i];
    batch.set(db.doc(`sales/${id}`),{tenantId:T,branchId:B,status:'completed',totalMinor:amount,
      invoiceNumber:['INV-BH001-003643','INV-BH001-003648','INV-BH001-003647'][i],idempotencyKey:uuids[i],
      staffId:'staff-c4ee24d00e03e817fea33a2d0c4b94f53331443283997bee',soldAt:paidAt});
    batch.set(db.doc(`payments/${id}-credit`),{tenantId:T,saleId:id,method:'credit',amountMinor:amount,status:'completed',
      ...(i<2?{settledAt:paidAt,settledReference:reference}:{})});
    if(i<2)batch.set(db.doc(`payments/${id}-mpesa`),{tenantId:T,saleId:id,method:'mpesa',amountMinor:amount,status:'completed',reference,verified:false,paidAt,
      receiptAllocationId:`receipt:${T}:${reference}`,receiptLimitMinor:125000});
  }
  await batch.commit();
  const preview=await prepareRepair(db);
  assert.equal(preview.result,'dry run; no writes');assert.equal((await db.doc(`reconciliation_archives/${archiveId}`).get()).exists,false);
  const deps={correctReceiptTotal,settleSale};
  await assert.rejects(applyRepair(db,deps,{expectedHash:preview.hash}),/confirmation/);
  await assert.rejects(applyRepair(db,deps,{expectedHash:'0'.repeat(64),confirmedTotal:true}),/Records changed/);
  const event=db.doc(`mpesa_c2b_events/${deterministicId('c2b',`confirmation:${reference}`)}`);
  await event.set({tenantId:T});await assert.rejects(prepareRepair(db),/Provider proof/);await event.delete();
  const claim=db.doc(claimPath);await claim.update({allocatedMinor:130000});await assert.rejects(prepareRepair(db));await claim.update({allocatedMinor:125000});
  await assert.rejects(applyRepair(db,{correctReceiptTotal,settleSale:{run:async()=>{throw Error('simulated interruption after correction');}}},
    {expectedHash:preview.hash,confirmedTotal:true}),/simulated interruption/);
  assert.equal((await claim.get()).data().limitMinor,240000);assert.equal((await claim.get()).data().allocatedMinor,125000);
  await Promise.all([1,2].map(()=>applyRepair(db,deps,{expectedHash:preview.hash,confirmedTotal:true})));
  const result=await verifyRepair(db);
  const corrections=await db.collection('audit_logs').where('tenantId','==',T).where('action','==','receipt.total_corrected').get();
  assert.equal(corrections.docs.filter(d=>d.data().metadata.reference===reference).length,1);
  assert.equal((await db.doc(`reconciliation_archives/${archiveId}`).get()).data().status,'complete');
  console.log(JSON.stringify({...result,staleHashBlocked:true,providerChangeBlocked:true,interruptedCorrectionResumed:true,concurrentReplaySafe:true,oneAuditedTotalCorrection:true}));
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>db.terminate());
