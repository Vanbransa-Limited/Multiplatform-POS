'use strict';
// User confirmed UKSRM2XZII was KES 2,400 for the KES 1,250 and 1,150 orders.
// Read-only unless --apply includes the reviewed hash and confirmation flag.
const assert=require('node:assert/strict'),path=require('node:path'),{createHash}=require('node:crypto');
const backend=require('node:module').createRequire(path.resolve(__dirname,'../backend/functions/package.json'));
const {Timestamp}=backend('firebase-admin/firestore');
const {deterministicId}=require('../backend/functions/lib/shared/identifiers');
const tenantId='tenant-01',branchId='branch-nai-01',reference='UKSRM2XZII',archiveId='esther-2400-20261129';
const target='sale-eb56e2649d7057f9512c922800d24400f4a7a1f01525aba6';
const originals=['sale-c625b37ea63b1fe21c4b8f80b8bfe335ded5d5f957ade9ba','sale-89320eb218efcba2b3dbdd0af4738968b3e7c309bce18d41'];
const claimPath=`payment_receipt_claims/${deterministicId('mpesa-receipt',`${tenantId}:${reference}`)}`;
const authorization='User confirmed in this conversation on 29 November 2026 that KES 2,400 covered both Esther orders, KES 1,250 and KES 1,150, using the receipt ending II.';
const stable=v=>v?.toMillis?{timestampMs:v.toMillis()}:Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
async function prepareRepair(db,{apply=false,expectedHash}={}){
  return db.runTransaction(async tx=>{
    const archiveRef=db.doc(`reconciliation_archives/${archiveId}`),archive=await tx.get(archiveRef);
    if(archive.exists){assert.equal(archive.data().authorization,authorization);assert.equal(archive.data().tenantId,tenantId);return{result:'previously authorized',hash:archive.data().sourceFingerprint,archiveId};}
    const [claim,branch,event,intent,...sales]=await tx.getAll(db.doc(claimPath),db.doc(`branches/${branchId}`),
      db.doc(`mpesa_c2b_events/${deterministicId('c2b',`confirmation:${reference}`)}`),db.doc(`payment_intents/${deterministicId('intent',`${tenantId}:${reference}`)}`),
      ...[...originals,target].map(id=>db.doc(`sales/${id}`)));
    assert.equal(branch.data()?.tenantId,tenantId);assert.equal(branch.data().status,'active');
    assert.ok(!event.exists&&!intent.exists,'Provider proof appeared; review before a manual correction');
    assert.equal(claim.data()?.tenantId,tenantId);assert.equal(claim.data().branchId,branchId);assert.equal(claim.data().reference,reference);
    assert.equal(claim.data().amountSource,'staff_recorded_receipt');assert.equal(claim.data().limitMinor,125000);assert.equal(claim.data().allocatedMinor,125000);assert.equal(claim.data().verified,false);
    assert.deepEqual([...claim.data().targets].sort(),originals.map(id=>`sale:${id}`).sort());
    const records=[claim,branch],expected=[['INV-BH001-003643',100000],['INV-BH001-003648',25000],['INV-BH001-003647',115000]];
    for(const [i,sale]of sales.entries()){
      const d=sale.data();assert.equal(d?.tenantId,tenantId);assert.equal(d.branchId,branchId);assert.equal(d.invoiceNumber,expected[i][0]);assert.equal(d.totalMinor,expected[i][1]);assert.equal(d.status,'completed');
      assert.equal(d.staffId,'staff-c4ee24d00e03e817fea33a2d0c4b94f53331443283997bee');
      assert.equal(d.soldAt.toDate().toISOString().slice(0,10),'2026-11-28');assert.ok(!d.proformaId);assert.ok(Number(d.checkoutExpiresAt?.toMillis?.()||0)<Date.now());
      const ledger=await tx.get(db.collection('payments').where('saleId','==',sale.id));
      assert.ok(ledger.docs.every(p=>p.data().tenantId===tenantId));
      if(i<2){assert.equal(ledger.size,2);assert.ok(ledger.docs.some(p=>p.data().method==='credit'&&p.data().settledAt&&p.data().settledReference===reference));
        assert.ok(ledger.docs.some(p=>p.data().method==='mpesa'&&p.data().reference===reference&&p.data().amountMinor===expected[i][1]&&p.data().status==='completed'&&p.data().verified===false));}
      else{assert.equal(ledger.size,1);assert.equal(ledger.docs[0].data().method,'credit');assert.equal(ledger.docs[0].data().amountMinor,115000);assert.equal(ledger.docs[0].data().status,'completed');assert.ok(!ledger.docs[0].data().settledAt);}
      records.push(sale,...ledger.docs);
    }
    const used=await tx.get(db.collection('payments').where('tenantId','==',tenantId).where('reference','==',reference));
    assert.equal(used.size,2);assert.equal(used.docs.reduce((n,d)=>n+d.data().amountMinor,0),125000);
    const rows=records.map(d=>({path:d.ref.path,data:d.data()})).sort((a,b)=>a.path.localeCompare(b.path)),fingerprint=hash(rows);
    if(apply){assert.equal(expectedHash,fingerprint,'Records changed after preview; review again');const now=Timestamp.now();
      tx.create(archiveRef,{tenantId,branchId,reference,authorization,sourceFingerprint:fingerprint,records:rows,status:'authorized',createdAt:now});
      tx.create(db.doc(`audit_logs/${archiveId}`),{tenantId,branchId,actorStaffId:`reconciliation:${archiveId}`,action:'receipt.reconciliation_authorized',entityType:'reconciliation',entityId:archiveId,
        metadata:{reference,fromMinor:125000,toMinor:240000,additionalSettlementMinor:115000,invoiceNumber:'INV-BH001-003647',authorization},createdAt:now});}
    return{result:apply?'authorized':'dry run; no writes',hash:fingerprint,archiveId,reference,recordedKES:1250,correctedKES:2400,additionalAllocationKES:1150,invoice:'INV-BH001-003647',authorization};
  });
}
async function verifyRepair(db){
  const archive=(await db.doc(`reconciliation_archives/${archiveId}`).get()).data();assert.ok(archive);
  for(const row of archive.records.filter(r=>r.path.startsWith('sales/')||(r.path.startsWith('payments/')&&r.data.saleId!==target))){
    assert.equal(hash((await db.doc(row.path).get()).data()),hash(row.data),`Historical record changed: ${row.path}`);}
  const claim=(await db.doc(claimPath).get()).data();assert.equal(claim.limitMinor,240000);assert.equal(claim.allocatedMinor,240000);assert.equal(claim.verified,false);
  assert.deepEqual([...claim.targets].sort(),[...originals,target].map(id=>`sale:${id}`).sort());
  const receipt=await db.collection('payments').where('tenantId','==',tenantId).where('reference','==',reference).get();
  assert.equal(receipt.size,3);assert.equal(receipt.docs.reduce((n,d)=>n+d.data().amountMinor,0),240000);
  const added=receipt.docs.find(d=>d.data().saleId===target)?.data();assert.equal(added?.amountMinor,115000);assert.equal(added.verified,false);assert.equal(added.status,'completed');
  const original=archive.records.find(r=>r.path.startsWith('payments/')&&r.data.method==='mpesa').data;
  assert.equal(added.paidAt.toMillis(),original.paidAt.toMillis(),'Original receipt date must remain');
  const ledger=await db.collection('payments').where('saleId','==',target).get();assert.ok(ledger.docs.find(d=>d.data().method==='credit')?.data().settledAt);
  return{verified:true,reference,receiptKES:2400,preservedAllocationKES:1250,addedAllocationKES:1150,invoice:'INV-BH001-003647',outstandingKES:0,
    providerVerified:false,originalReceiptDateRetained:true,archiveId};
}
async function applyRepair(db,{correctReceiptTotal,settleSale},{expectedHash,confirmedTotal=false}={}){
  assert.equal(confirmedTotal,true,'User confirmation of KES 2,400 required');assert.match(expectedHash||'',/^[a-f0-9]{64}$/);
  await prepareRepair(db,{apply:true,expectedHash});
  const auth={uid:'user-authorized-maintenance',token:{tenant_id:tenantId,staff_id:`reconciliation:${archiveId}`,staff_role:'owner'}};
  const claim=(await db.doc(claimPath).get()).data();
  if(claim.limitMinor===125000){
    try{await correctReceiptTotal.run({auth,data:{reference,totalMinor:240000,reason:'User confirmed KES 2,400 covered both Esther orders. Preserve KES 1,250 already allocated; remaining KES 1,150 pays INV-BH001-003647.'}});}
    catch(e){const current=(await db.doc(claimPath).get()).data();if(current.limitMinor!==240000||current.correctedByStaffId!==auth.token.staff_id)throw e;}
  }else assert.equal(claim.limitMinor,240000,'Unexpected receipt total; review before continuing');
  const sale=(await db.doc(`sales/${target}`).get()).data();
  const result=await settleSale.run({auth,data:{saleUuid:sale.idempotencyKey,requestId:archiveId,method:'mpesa',reference,amountMinor:115000}});
  assert.equal(result.outstandingMinor,0);assert.equal(result.verified,false);
  const verified=await verifyRepair(db);await db.doc(`reconciliation_archives/${archiveId}`).update({status:'complete',completedAt:Timestamp.now(),result:verified});return verified;
}
async function main(){
  const args=process.argv.slice(2),value=k=>args.includes(k)?args[args.indexOf(k)+1]:null;
  assert.equal(Number(process.versions.node.split('.')[0]),22);assert.equal(value('--project'),'vanbransa-pos');assert.ok(!process.env.FIRESTORE_EMULATOR_HOST);
  const {initializeApp,applicationDefault}=backend('firebase-admin/app');const app=initializeApp({projectId:'vanbransa-pos',credential:applicationDefault()});const {db}=require('../backend/functions/lib/lib/firebase');
  try{console.log(JSON.stringify(args.includes('--verify')?await verifyRepair(db):args.includes('--apply')?await applyRepair(db,{
    correctReceiptTotal:require('../backend/functions/lib/modules/sales/correct-receipt').correctReceiptTotal,settleSale:require('../backend/functions/lib/modules/sales/settle').settleSale},
    {expectedHash:value('--expected-hash'),confirmedTotal:args.includes('--confirmed-total-2400')}):await prepareRepair(db),null,2));}finally{await app.delete();}
}
module.exports={prepareRepair,applyRepair,verifyRepair,tenantId,branchId,reference,archiveId,target,originals,claimPath};
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
