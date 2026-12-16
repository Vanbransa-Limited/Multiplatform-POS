const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeProducts, mergeRefusal, namesAny } = require('../lib/modules/catalogue/merge');
const { db } = require('../lib/lib/firebase');

/** In-memory Firestore with single-field where, as corrections.test.cjs uses. */
function harness(docs) {
  const snap = (path) => ({ id: path.split('/')[1], ref: { id: path.split('/')[1], path }, exists: docs.has(path), data: () => docs.get(path) });
  const original = { collection: db.collection, runTransaction: db.runTransaction };
  db.collection = (name) => ({ doc: (id) => ({ id, path: `${name}/${id}` }), where: (f, op, v) => ({ __w: [name, f, v] }) });
  db.runTransaction = async (fn) => {
    const writes = [];
    const read = (t) => { assert.equal(writes.length, 0, 'reads before writes');
      return t.__w ? { docs: [...docs.keys()].filter(p => p.startsWith(`${t.__w[0]}/`) && docs.get(p)[t.__w[1]] === t.__w[2]).map(snap) } : snap(t.path); };
    const result = await fn({ get: async (t) => read(t), getAll: async (...r) => r.map(read),
      create: (ref, d) => { assert.ok(!docs.has(ref.path), `${ref.path} exists`); writes.push([ref.path, d]); },
      set: (ref, d, o) => writes.push([ref.path, o?.merge ? { ...docs.get(ref.path), ...d } : d]) });
    writes.forEach(([p, d]) => docs.set(p, { ...(docs.get(p) || {}), ...d }));
    return result;
  };
  return () => Object.assign(db, original);
}

const world = () => new Map([
  ['tenants/t1', { status: 'active' }],
  ['staff/m1', { tenantId: 't1', status: 'active', role: 'manager', authUid: 'u1' }],
  ['products/keep', { tenantId: 't1', name: 'Tusker 500ml', isActive: true }],
  ['products/dup', { tenantId: 't1', name: 'TUSKER 500ML CAN', isActive: true }],
  ['stock_balances/b1_dup_HOUSE', { tenantId: 't1', branchId: 'b1', productId: 'dup', location: 'HOUSE', qty: 12 }],
  ['stock_balances/b1_dup_STORE', { tenantId: 't1', branchId: 'b1', productId: 'dup', location: 'STORE', qty: 24 }],
  ['stock_balances/b1_keep_HOUSE', { tenantId: 't1', branchId: 'b1', productId: 'keep', location: 'HOUSE', qty: -5 }],
]);
const call = (data, role = 'manager') => ({ auth: { uid: 'u1', token: { tenant_id: 't1', staff_id: 'm1', staff_role: role } }, data });

test('moves every House and Store balance onto the product kept, and retires the duplicate', async () => {
  const docs = world(); const restore = harness(docs);
  try {
    const result = await mergeProducts.run(call({ keepId: 'keep', mergeIds: ['dup'] }));
    assert.deepEqual(result, { keepId: 'keep', merged: 1, movedLines: 2 });
    assert.equal(docs.get('stock_balances/b1_keep_HOUSE').qty, 7);
    assert.equal(docs.get('stock_balances/b1_keep_STORE').qty, 24);
    assert.equal(docs.get('stock_balances/b1_dup_HOUSE').qty, 0);
    assert.equal(docs.get('stock_balances/b1_dup_STORE').qty, 0);
    assert.equal(docs.get('products/dup').mergedIntoProductId, 'keep');
    assert.equal(docs.get('products/dup').isActive, false);
    const moves = [...docs.keys()].filter(p => p.startsWith('stock_movements/'));
    assert.equal(moves.length, 4);
    // A retry returns the first answer and moves nothing twice.
    assert.deepEqual(await mergeProducts.run(call({ keepId: 'keep', mergeIds: ['dup'] })), result);
    assert.equal(docs.get('stock_balances/b1_keep_HOUSE').qty, 7);
  } finally { restore(); }
});

test('refuses while a duplicate is on an open order or held for the kitchen', async () => {
  const docs = world(); docs.set('open_orders/o1', { tenantId: 't1', lines: [{ productId: 'dup', qty: 1 }] });
  let restore = harness(docs);
  try { await assert.rejects(mergeProducts.run(call({ keepId: 'keep', mergeIds: ['dup'] })), /open order/); } finally { restore(); }
  const held = world(); held.get('stock_balances/b1_dup_HOUSE').reservedQty = 2;
  restore = harness(held);
  try { await assert.rejects(mergeProducts.run(call({ keepId: 'keep', mergeIds: ['dup'] })), /kitchen prints/); } finally { restore(); }
});

test('only an owner or manager can merge', async () => {
  await assert.rejects(mergeProducts.run(call({ keepId: 'keep', mergeIds: ['dup'] }, 'cashier')), /Only an owner or manager can merge products/);
});

test('refusals', () => {
  const keep = { tenantId: 't1', isActive: true };
  assert.match(mergeRefusal('t1', 'k', undefined, []), /not found/);
  assert.match(mergeRefusal('t1', 'k', { ...keep, isActive: false }, []), /retired/);
  assert.match(mergeRefusal('t1', 'k', keep, [['k', keep]]), /itself/);
  assert.match(mergeRefusal('t1', 'k', keep, [['d', { tenantId: 't1', mergedIntoProductId: 'x', name: 'Coke' }]]), /Coke was already merged/);
  assert.equal(mergeRefusal('t1', 'k', keep, [['d', { tenantId: 't1' }]]), null);
  assert.ok(namesAny({ rounds: [{ lines: [{ product_id: 'd' }] }] }, new Set(['d'])));
});
