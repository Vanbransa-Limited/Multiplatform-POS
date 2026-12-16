const test = require('node:test');
const assert = require('node:assert/strict');
const { refundSale, movePayment, billRefusal, fromStkPrompt } = require('../lib/modules/sales/corrections');
const { outstandingMinor } = require('../lib/modules/sales/settle');
const { readReceiptUsage } = require('../lib/shared/mpesa-receipt');
const { deterministicId } = require('../lib/shared/identifiers');
const { db } = require('../lib/lib/firebase');

/** In-memory Firestore, the same substitute sale-settlement.test.cjs uses. */
function harness(docs) {
  const snapshot = (ref) => ({ id: ref.id, ref, exists: docs.has(ref.path), data: () => docs.get(ref.path) });
  const original = { collection: db.collection, runTransaction: db.runTransaction };
  db.collection = (name) => ({
    doc: (id = `auto-${docs.size}`) => ({ id, path: `${name}/${id}`, get: async () => snapshot({ id, path: `${name}/${id}` }) }),
    where: (field, op, value) => ({ __where: [name, field, value] }),
  });
  db.runTransaction = async (fn) => {
    const writes = [];
    const read = (target) => {
      assert.equal(writes.length, 0, 'Firestore reads must precede writes');
      return target.__where
        ? { docs: [...docs].filter(([path, data]) => path.startsWith(`${target.__where[0]}/`) && data[target.__where[1]] === target.__where[2])
          .map(([path]) => snapshot({ id: path.split('/')[1], path })) }
        : snapshot(target);
    };
    const valid = (value) => { assert.notEqual(value, undefined, 'undefined write field'); if (value && typeof value === 'object') Object.values(value).forEach(valid); };
    const result = await fn({
      getAll: async (...refs) => refs.map(read),
      get: async (target) => read(target),
      create: (ref, data) => { assert.ok(!docs.has(ref.path), `${ref.path} exists`); valid(data); writes.push([ref.path, data]); },
      set: (ref, data) => { valid(data); writes.push([ref.path, data]); },
      update: (ref, data) => { valid(data); writes.push([ref.path, { ...docs.get(ref.path), ...data }]); },
    });
    writes.forEach(([path, data]) => docs.set(path, data));
    return result;
  };
  return () => Object.assign(db, original);
}

const manager = { uid: 'u1', token: { tenant_id: 't1', staff_id: 'm1', staff_role: 'manager' } };
const rows = (docs, prefix, saleId) => [...docs].filter(([p, d]) => p.startsWith(prefix) && (!saleId || d.saleId === saleId)).map(([, d]) => d);
const owed = (docs, saleId) => outstandingMinor(rows(docs, 'payments/', saleId).filter(r => r.status !== 'voided'));
const paid = (docs, saleId) => rows(docs, 'payments/', saleId)
  .filter(r => r.method !== 'credit' && ['completed', undefined].includes(r.status)).reduce((s, r) => s + r.amountMinor, 0);

function business() {
  return new Map([
    ['tenants/t1', { status: 'active' }],
    ['staff/m1', { tenantId: 't1', status: 'active', role: 'manager', authUid: 'u1' }],
    ['staff/c1', { tenantId: 't1', status: 'active', role: 'cashier' }],
    // A: paid at checkout with a typed M-Pesa code, by mistake. B: the right bill, still owed.
    ['sales/A', { tenantId: 't1', branchId: 'b1', invoiceNumber: 'INV-4252', totalMinor: 80000, status: 'completed' }],
    ['payments/A_credit', { tenantId: 't1', saleId: 'A', method: 'credit', amountMinor: 80000, status: 'completed', settledAt: 'then' }],
    ['payments/A_mpesa', { tenantId: 't1', branchId: 'b1', saleId: 'A', method: 'mpesa', amountMinor: 80000, reference: 'UL3SGB1X22',
      status: 'completed', source: 'sale_settlement', verified: false, paidAt: 'paid-time', result: { settledMinor: 80000 } }],
    ['sales/B', { tenantId: 't1', branchId: 'b1', invoiceNumber: 'INV-4256', totalMinor: 80000, status: 'completed' }],
    ['payments/B_credit', { tenantId: 't1', saleId: 'B', method: 'credit', amountMinor: 80000, status: 'completed' }],
    [`payment_receipt_claims/${deterministicId('mpesa-receipt', 't1:UL3SGB1X22')}`, { tenantId: 't1', branchId: 'b1', reference: 'UL3SGB1X22',
      amountSource: 'staff_recorded_receipt', limitMinor: 80000, allocatedMinor: 80000, targets: ['sale:A'] }],
    ['stock_movements/A_movement_01', { tenantId: 't1', branchId: 'b1', productId: 'soju', location: 'HOUSE', type: 'SALE', qty: -2, referenceId: 'A' }],
    ['stock_balances/b1_soju_HOUSE', { qty: 10 }],
  ]);
}

test('only an active owner or manager may correct', async () => {
  const docs = business(); const restore = harness(docs);
  try {
    const cashier = { uid: 'u2', token: { tenant_id: 't1', staff_id: 'c1', staff_role: 'cashier' } };
    await assert.rejects(refundSale.run({ auth: cashier, data: { saleId: 'A', reason: 'x', refundMethod: 'cash' } }), /owner or manager/);
    // A manager whose record was demoted since the token was issued is refused.
    docs.set('staff/m1', { ...docs.get('staff/m1'), role: 'cashier' });
    await assert.rejects(movePayment.run({ auth: manager, data: { paymentId: 'A_mpesa', toSaleId: 'B', reason: 'x' } }), /active owner or manager/);
    assert.equal(docs.get('payments/A_mpesa').status, 'completed');
  } finally { restore(); }
});

test('moving a typed M-Pesa payment pays the right bill and re-opens the wrong one, counting the receipt once', async () => {
  const docs = business(); const restore = harness(docs);
  try {
    const out = await movePayment.run({ auth: manager, data: { paymentId: 'A_mpesa', toSaleId: 'B', reason: 'Table 8 paid this' } });
    assert.deepEqual([owed(docs, 'A'), paid(docs, 'A')], [80000, 0]);
    assert.deepEqual([owed(docs, 'B'), paid(docs, 'B')], [0, 80000]);
    const old = docs.get('payments/A_mpesa');
    assert.deepEqual([old.status, old.amountMinor, old.originalAmountMinor, old.movedToSaleId, old.result.settledMinor], ['moved', 0, 80000, 'B', 0]);
    const moved = docs.get(`payments/${out.paymentId}`);
    assert.deepEqual([moved.saleId, moved.reference, moved.paidAt, moved.verified, moved.movedFromSaleId], ['B', 'UL3SGB1X22', 'paid-time', false, 'A']);
    assert.equal(moved.result, undefined, 'a replay of the old request must not return the new row');
    const claim = docs.get(`payment_receipt_claims/${deterministicId('mpesa-receipt', 't1:UL3SGB1X22')}`);
    assert.deepEqual([claim.targets, claim.allocatedMinor], [['sale:B'], 80000]);
    // The receipt's live rows still add up to what it paid: nothing counted twice.
    const usage = await db.runTransaction(tx => readReceiptUsage(tx, 't1', 'UL3SGB1X22'));
    assert.equal(usage.payments.reduce((s, r) => s + r.amountMinor, 0), 80000);
    assert.equal(rows(docs, 'audit_logs/').filter(r => r.action === 'payment.moved').length, 1);
    // A second press is a no-op; moving it elsewhere is refused.
    assert.equal((await movePayment.run({ auth: manager, data: { paymentId: 'A_mpesa', toSaleId: 'B', reason: 'again' } })).alreadyMoved, true);
    await assert.rejects(movePayment.run({ auth: manager, data: { paymentId: 'A_mpesa', toSaleId: 'A', reason: 'x' } }), /already moved/);
  } finally { restore(); }
});

test('a payment is not moved onto a bill that owes less, another branch, a voided bill or from an STK prompt', async () => {
  const cases = [
    [docs => docs.set('payments/B_credit', { ...docs.get('payments/B_credit'), amountMinor: 50000 }), /owes KES 500.00/],
    [docs => docs.set('sales/B', { ...docs.get('sales/B'), branchId: 'b2' }), /different branches/],
    [docs => docs.set('sales/B', { ...docs.get('sales/B'), status: 'VOIDED' }), /already voided/],
    [docs => docs.set('sales/B', { ...docs.get('sales/B'), etrReceiptId: 'etr-1' }), /credit note/],
    [docs => docs.set('payments/A_mpesa', { ...docs.get('payments/A_mpesa'), receiptAllocationId: 'attempt:stk1' }), /M-Pesa prompt/],
  ];
  for (const [patch, error] of cases) {
    const docs = business(); patch(docs); const restore = harness(docs);
    try {
      await assert.rejects(movePayment.run({ auth: manager, data: { paymentId: 'A_mpesa', toSaleId: 'B', reason: 'x' } }), error);
      assert.equal(docs.get('payments/A_mpesa').status, 'completed');
    } finally { restore(); }
  }
});

test('a partly owed bill keeps the rest owed after a smaller payment is moved onto it', async () => {
  const docs = business();
  docs.set('payments/A_mpesa', { ...docs.get('payments/A_mpesa'), method: 'cash', reference: null, amountMinor: 30000 });
  const restore = harness(docs);
  try {
    await movePayment.run({ auth: manager, data: { paymentId: 'A_mpesa', toSaleId: 'B', reason: 'cash was for B' } });
    assert.equal(owed(docs, 'B'), 50000);
    assert.equal(docs.get('payments/B_credit').originalAmountMinor, 80000);
    assert.equal(owed(docs, 'A'), 30000);
  } finally { restore(); }
});

test('a refund voids the bill and its payments, records how the money went back, and restocks only when asked', async () => {
  for (const restock of [false, true]) {
    const docs = business(); const restore = harness(docs);
    try {
      const out = await refundSale.run({ auth: manager, data: { saleId: 'A', reason: 'Rung twice', refundMethod: 'cash', restock } });
      assert.deepEqual([out.amountMinor, out.restoredLines], [80000, restock ? 1 : 0]);
      const sale = docs.get('sales/A');
      assert.deepEqual([sale.status, sale.refund.method, sale.refund.amountMinor, sale.refund.restocked], ['VOIDED', 'cash', 80000, restock]);
      assert.ok(rows(docs, 'payments/', 'A').every(r => r.status === 'voided'));
      assert.ok(docs.get('payments/A_mpesa').refundedAt);
      assert.equal(docs.get('stock_balances/b1_soju_HOUSE').qty, restock ? 12 : 10);
      // The receipt stays spent: the money left.
      assert.equal(docs.get(`payment_receipt_claims/${deterministicId('mpesa-receipt', 't1:UL3SGB1X22')}`).allocatedMinor, 80000);
      const again = await refundSale.run({ auth: manager, data: { saleId: 'A', reason: 'Rung twice', refundMethod: 'cash', restock } });
      assert.equal(again.alreadyRefunded, true);
      assert.equal(docs.get('stock_balances/b1_soju_HOUSE').qty, restock ? 12 : 10, 'a second press never restocks twice');
    } finally { restore(); }
  }
});

test('a refund needs a reason and a paid bill, and leaves proformas and eTIMS receipts alone', async () => {
  const docs = business(); const restore = harness(docs);
  try {
    await assert.rejects(refundSale.run({ auth: manager, data: { saleId: 'A', reason: '', refundMethod: 'cash' } }), /Say why/);
    await assert.rejects(refundSale.run({ auth: manager, data: { saleId: 'A', reason: 'x', refundMethod: 'cheque' } }), /how the money/);
    await assert.rejects(refundSale.run({ auth: manager, data: { saleId: 'B', reason: 'x', refundMethod: 'cash' } }), /Void it instead/);
    docs.set('sales/A', { ...docs.get('sales/A'), proformaId: 'p1' });
    await assert.rejects(refundSale.run({ auth: manager, data: { saleId: 'A', reason: 'x', refundMethod: 'cash' } }), /proforma/);
  } finally { restore(); }
});

test('refusal rules', () => {
  const now = 1000;
  assert.equal(billRefusal({ tenantId: 't1' }, 't1', now), null);
  assert.match(billRefusal({ tenantId: 't2' }, 't1', now), /not found/);
  assert.match(billRefusal({ tenantId: 't1', checkoutExpiresAt: { toMillis: () => 2000 } }, 't1', now), /in progress/);
  assert.equal(fromStkPrompt({ providerTransactionId: 'X' }), true);
  assert.equal(fromStkPrompt({ receiptAllocationId: 'manual:1' }), false);
});
