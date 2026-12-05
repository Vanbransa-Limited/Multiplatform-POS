import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { billableCheckoutRounds } from './checkout-rounds.js';
import { saleAsOrder } from './customer-orders.js';
import { toMinor } from './tender.js';
import { manualReceipt } from './manual-receipt.js';
import { kes } from './mpesa-receipt-check.js';
import { recoveryScope } from './stk-recovery.js';
const source=(await readFile(new URL('../ui/till.js',import.meta.url),'utf8')).replace(/\r\n/g,'\n');

test('Till checkout filters the same zero adjustment as Orders while preserving all KES2100 rounds', async()=>{
  const real=[1100,800,200].map((grand_total,i)=>({id:'r'+i,sale_uuid:'u'+i,grand_total,status:'COMPLETED',synced_at:'server'}));
  const marker={id:'marker',grand_total:0,status:'PENDING_PAYMENT'};
  const rows=[...real,marker];
  const payments=rows.map(row=>({sale_id:row.id,method:'CREDIT',amount:row.grand_total}));
  const db={sales:{where:()=>({equals:()=>({toArray:async()=>rows})}),bulkGet:async ids=>rows.filter(row=>ids.includes(row.id))},
    payments:{where:()=>({anyOf:()=>({toArray:async()=>payments}),equals:id=>({toArray:async()=>payments.filter(row=>row.sale_id===id)})})},
    sale_lines:{where:()=>({equals:()=>({toArray:async()=>[{product_id:'prod-staff-discount',unit_price:0,line_total:0,qty:1}]})})}};
  const body=source.slice(source.indexOf('  async roundsBeingSettled()'),source.indexOf('\n  async settlePendingByCode()')).replace('async roundsBeingSettled()','async function roundsBeingSettled()');
  const run=new Function('db','saleAsOrder','billableCheckoutRounds','state',`return ${body}`)(db,saleAsOrder,billableCheckoutRounds,{currentBranch:{id:'b1'}});
  assert.deepEqual(await run.call({activeTabId:'tab'}),['r0','r1','r2']);
});

// Incident 3-4 Dec 2026: Table 5 (KES 700, 2 rounds) and Table 6 (KES 300) stayed owed after
// M-Pesa. Matching by table label also swept in other bills that only share the label.
test('Till pays only this table bill: never a released tab, a held late round or another branch at the same table number', async()=>{
  const sale=(id,tab_id,grand_total,extra={})=>({id,sale_uuid:'u-'+id,tab_id,table_no:'Table 5',branch_id:'b1',grand_total,status:'PENDING_PAYMENT',synced_at:'server',...extra});
  const rows=[
    sale('released-old','tab-old',500,{table_release:{id:'rel',at:'2026-12-02'}}),
    sale('released-sibling','tab-old',250),
    sale('held-late','tab-held',150,{synced_at:null,sync_hold:'table_released'}),
    sale('other-branch','tab-b2',900,{branch_id:'b2'}),
    sale('r1','tab-5',400),sale('r2','tab-5',300),
  ];
  const payments=rows.map(row=>({sale_id:row.id,method:'PROFORMA',amount:row.grand_total}));
  const db={sales:{where:()=>({equals:tab=>({toArray:async()=>rows.filter(row=>row.tab_id===tab)})}),
    filter:fn=>({toArray:async()=>rows.filter(fn)}),bulkGet:async ids=>ids.map(id=>rows.find(row=>row.id===id))},
    payments:{where:()=>({anyOf:ids=>({toArray:async()=>payments.filter(row=>ids.includes(row.sale_id))})})}};
  const body=source.slice(source.indexOf('  async roundsBeingSettled()'),source.indexOf('\n  async settlePendingByCode()')).replace('async roundsBeingSettled()','async function roundsBeingSettled()');
  const run=new Function('db','saleAsOrder','billableCheckoutRounds','state',`return ${body}`)(db,saleAsOrder,billableCheckoutRounds,{currentBranch:{id:'b1'}});
  assert.deepEqual((await run.call({activeTabId:'tab-5',activeTable:'Table 5'})).sort(),['r1','r2']);
  // A recovered tab has no local header id: the label alone must still stop at this bill.
  assert.deepEqual((await run.call({activeTabId:null,activeTable:'5'})).sort(),['r1','r2']);
});

test('Till code payment reserves the bill at the amount this till shows, so a wider bill is refused before money moves', async()=>{
  const start=source.indexOf('  async settlePendingByCode()');
  const body=source.slice(start,source.indexOf('\n  async settlePendingOrder()',start)).replace('async settlePendingByCode()','async function settlePendingByCode()');
  const nodes=new Map([['pay-mpesa-code',{value:'TESTA00001'}],['pay-mpesa-amount',{value:'700'}],['checkout-due-amount',{}]]);
  const rounds={r1:{id:'r1',sale_uuid:'u1'},r2:{id:'r2',sale_uuid:'u2'}};
  const due={r1:400,r2:300};
  const claims=[];
  const db={payments:{where:()=>({equals:id=>({toArray:async()=>[{method:'PROFORMA',amount:due[id]}]})})}};
  const run=new Function('manualReceipt','document','firebaseConfigured','showNotification','state','claimSalePayment','DEVICE_ID','db','isReceivable','toMinor','settleSale','recordReceiptSettlement',`return ${body}`)(
    manualReceipt,{getElementById:id=>nodes.get(id)},true,()=>{},{syncManager:{publishSale:async id=>rounds[id]}},
    async input=>{claims.push(input);throw Error('The amount due changed. Refresh orders before taking payment.');},'device',db,
    method=>method==='PROFORMA',toMinor,async()=>{throw Error('settleSale must not run');},async()=>{});
  let refreshed=0;
  const receiptCheck={submission:async()=>manualReceipt('TESTA00001','700'),reset(){},refresh:async()=>{refreshed++;}};
  await assert.rejects(run.call({roundsBeingSettled:async()=>['r1','r2'],totals:{total:700},releaseHeldLease(){},receiptCheck}),/amount due changed/);
  assert.equal(claims[0].expectedMinor,70000);
  assert.equal(refreshed,1,'a refused payment re-reads the receipt so the panel shows what it holds now');
});

test('Till STK carries the reserved saved-bill UUIDs, original total and no new service surcharge', async()=>{
  const start=source.indexOf('  async runMpesaAttempt(');
  const body=source.slice(start,source.indexOf('\n  async triggerPaystack',start+1)).replace('async runMpesaAttempt(','async function runMpesaAttempt(');
  const calls=[];
  const nodes=new Map(); const document={getElementById:id=>{if(!nodes.has(id))nodes.set(id,{value:'0712345678'});return nodes.get(id);}};
  const state={currentBranch:{id:'branch'},syncManager:{publishSale:async id=>({sale_uuid:'uuid-'+id,synced_at:'server'})}};
  const run=new Function('state','firebaseConfigured','document','toMinor','claimSalePayment','DEVICE_ID','showNotification','recoveryScope',`return ${body}`)
    (state,true,document,toMinor,async payload=>calls.push({type:'claim',...payload}),'device',()=>{},recoveryScope);
  const view={activeTabId:'tab',totals:{total:2100,vipSurcharge:225},selectedCustomer:{id:'guest'},mpesaCapability:{available:true},
    beginMpesaAttempt:()=>({idempotencyKey:'stable-stk-key',requestAmountMinor:210000,cashAmountMinor:0}),mpesaOffline:()=>false,
    roundsBeingSettled:async()=>['r0','r1','r2'],showMpesaStatus(){},applyMpesaCapabilityToUi(){},
    mpesa:{initiateStkPush:async payload=>{calls.push({type:'prompt',...payload});return{success:false,status:'ambiguous'};}},
    compactCartLines(){throw Error('Saved bill must not be repriced');}};
  await run.call(view,'mpesa');
  assert.equal(calls.length,2);
  assert.equal(calls[0].expectedMinor,210000);
  assert.deepEqual(calls[1].settlementSaleUuids,['uuid-r0','uuid-r1','uuid-r2']);
  assert.equal(calls[1].checkoutId,calls[0].checkoutId);
  assert.equal(calls[1].amountKes,2100);
  assert.equal(calls[1].serviceChargeMinor,0);
  assert.deepEqual(calls[1].lines,[]);
});

/** Runs the Till's real settlePendingByCode with a stubbed receipt check and server. */
function tillByCode({ submission, settleResult, claimCalls = [] }) {
  const start = source.indexOf('  async settlePendingByCode()');
  const body = source.slice(start, source.indexOf('\n  async settlePendingOrder()', start)).replace('async settlePendingByCode()', 'async function settlePendingByCode()');
  const nodes = new Map([['pay-mpesa-code', { value: 'UKL0B2RHOX' }], ['pay-mpesa-amount', { value: '400' }], ['checkout-due-amount', {}]]);
  const calls = [], notices = [];
  const round = { id: 'round', sale_uuid: 'saved-uuid' };
  const state = { syncManager: { publishSale: async () => round } };
  const db = { payments: { where: () => ({ equals: () => ({ toArray: async () => [{ method: 'CREDIT', amount: 1000 }] }) }) } };
  const run = new Function('kes', 'document', 'firebaseConfigured', 'showNotification', 'state', 'claimSalePayment', 'DEVICE_ID', 'db', 'isReceivable', 'toMinor', 'settleSale', 'recordReceiptSettlement', `return ${body}`)(
    kes, { getElementById: id => nodes.get(id) }, true, text => notices.push(text), state,
    async (input) => { claimCalls.push(input); return { dueMinor: 100000 }; }, 'device', db, method => method === 'CREDIT', toMinor,
    async input => { calls.push(input); return settleResult; }, async () => {});
  const receiptCheck = { submission, reset() { nodes.get('pay-mpesa-code').value = ''; nodes.get('pay-mpesa-amount').value = ''; }, refresh: async () => {} };
  const view = { roundsBeingSettled: async () => ['round'], settlementRequestId: 'checkout', totals: { total: 1000 }, releaseHeldLease() {}, receiptCheck };
  return { run: () => run.call(view), calls, notices, nodes, view };
}

test('Till records a new receipt with its amount and keeps the unpaid remainder on the bill', async () => {
  const t = tillByCode({ submission: async () => manualReceipt('UKL0B2RHOX', '400'), settleResult: { settledMinor: 40000, outstandingMinor: 60000, availableMinor: 0 } });
  assert.equal(await t.run(), false);
  assert.equal(t.calls[0].receiptAmountMinor, 40000);
  assert.equal(t.calls[0].amountMinor, undefined, 'The server decides the usable balance');
  assert.equal(t.view.totals.total, 600);
  assert.match(t.notices[0], /600.00 still due/);
  assert.equal(t.nodes.get('pay-mpesa-amount').value, '');
});

test('Till reuses a known receipt by code alone and says what stays on it', async () => {
  const t = tillByCode({ submission: async () => ({ reference: 'TESTB00001' }), settleResult: { settledMinor: 40000, outstandingMinor: 60000, availableMinor: 200000 } });
  assert.equal(await t.run(), false);
  assert.equal(t.calls[0].reference, 'TESTB00001');
  assert.equal('receiptAmountMinor' in t.calls[0], false, 'the recorded total is never retyped or sent');
  assert.match(t.notices[0], /600.00 still due/);
});

test('Till stops a used-up receipt before reserving the bill or calling the server', async () => {
  const claims = [];
  const t = tillByCode({ claimCalls: claims, submission: async () => { throw new Error('This M-Pesa receipt has already been fully used. KES 700.00 was allocated to INV-TEST-004280. There is no remaining balance to apply.'); } });
  assert.equal(await t.run(), false);
  assert.equal(claims.length, 0);
  assert.equal(t.calls.length, 0);
  assert.match(t.notices[0], /already been fully used.*INV-TEST-004280/);
  assert.doesNotMatch(t.notices[0], /\[400\]/);
});
