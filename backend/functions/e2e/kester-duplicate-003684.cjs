'use strict';
const assert=require('node:assert/strict');
if(Number(process.versions.node.split('.')[0])!==22||process.env.GCLOUD_PROJECT!=='demo-tokgut-pos'||!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||''))throw Error('Node 22 and local demo Firestore emulator required');
const {db}=require('../lib/lib/firebase'),{Timestamp}=require('firebase-admin/firestore');
const {voidSale}=require('../lib/modules/sales/settle');
const {prepare,apply,verify,T,B,saleId,uuid,archiveId}=require('../../../scripts/void-kester-duplicate-003684.cjs');
async function main(){
  const batch=db.batch(),whitecap='product-183cee2779e2539a885ef35f68c4d43df2a549e204e50aae',cane='product-e7c7b04be7f10495cb36e5c178c7a7e46717c3d99fa94a6d';
  batch.set(db.doc(`branches/${B}`),{tenantId:T,status:'active'});
  batch.set(db.doc(`sales/${saleId}`),{tenantId:T,branchId:B,invoiceNumber:'INV-BH001-003684',status:'completed',totalMinor:76000,subtotalMinor:95000,discountMinor:19000,
    staffId:'staff-8735cb9d772eecaadcc5744fcb933a0558e9d3ea3b2f1875',idempotencyKey:uuid,soldAt:Timestamp.fromDate(new Date('2026-11-28T15:46:13.499Z')),fiscalStatus:'pending'});
  batch.set(db.doc(`payments/${saleId}-credit`),{tenantId:T,saleId,method:'credit',amountMinor:76000,status:'completed'});
  for(const [id,qty,unitPriceMinor,discountMinor,lineTotalMinor]of [[cane,4,15000,12000,48000],[whitecap,1,35000,7000,28000]])batch.set(db.doc(`sale_lines/${saleId}-${id}`),{tenantId:T,saleId,productId:id,qty,unitPriceMinor,discountMinor,lineTotalMinor});
  batch.set(db.doc(`stock_movements/${saleId}-sale`),{tenantId:T,branchId:B,productId:whitecap,location:'HOUSE',type:'SALE',qty:-1,referenceId:saleId});
  batch.set(db.doc(`stock_balances/${B}_${whitecap}_HOUSE`),{tenantId:T,branchId:B,productId:whitecap,location:'HOUSE',qty:7});
  await batch.commit();const before=await prepare(db);assert.equal(before.result,'dry run; no writes');assert.equal((await db.doc(`reconciliation_archives/${archiveId}`).get()).exists,false);
  await assert.rejects(apply(db,voidSale,{expectedHash:before.hash}),/instruction/);
  await assert.rejects(apply(db,voidSale,{expectedHash:'0'.repeat(64),confirmedDuplicate:true}),/Records changed/);
  const payment=db.doc(`payments/${saleId}-paid`);await payment.set({tenantId:T,saleId,method:'mpesa',amountMinor:76000,status:'completed'});await assert.rejects(prepare(db));await payment.delete();
  const sale=db.doc(`sales/${saleId}`);await sale.update({tenantId:'another-business'});await assert.rejects(prepare(db));await sale.update({tenantId:T});
  await sale.update({checkoutExpiresAt:Timestamp.fromMillis(Date.now()+60000)});await assert.rejects(prepare(db),/Payment in progress/);await sale.update({checkoutExpiresAt:Timestamp.fromMillis(0)});
  const reviewed=await prepare(db);await Promise.all([1,2].map(()=>apply(db,voidSale,{expectedHash:reviewed.hash,confirmedDuplicate:true})));
  const result=await verify(db);assert.equal((await db.doc(`stock_balances/${B}_${whitecap}_HOUSE`).get()).data().qty,8);
  console.log(JSON.stringify({...result,staleHashBlocked:true,alreadyPaidBlocked:true,wrongTenantBlocked:true,liveCheckoutBlocked:true,concurrentReplaySafe:true}));
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>db.terminate());
