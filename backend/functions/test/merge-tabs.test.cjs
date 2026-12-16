const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeTableTabs } = require('../lib/modules/sales/merge-tabs');
const { db } = require('../lib/lib/firebase');

/** In-memory Firestore with chained equality where clauses. */
function harness(docs) {
  const snap = (path) => ({ id: path.split('/')[1], ref: { id: path.split('/')[1], path }, exists: docs.has(path), data: () => docs.get(path) });
  const query = (name, clauses) => ({ __q: [name, clauses], where: (f, op, v) => query(name, [...clauses, [f, v]]) });
  const original = { collection: db.collection, runTransaction: db.runTransaction };
  db.collection = (name) => ({ doc: (id = `auto${docs.size}`) => ({ id, path: `${name}/${id}` }), where: (f, op, v) => query(name, [[f, v]]) });
  const run = async (fn) => {
    const writes = [];
    const read = (t) => { assert.equal(writes.length, 0, 'reads before writes');
      return t.__q ? { docs: [...docs.keys()].filter(p => p.startsWith(`${t.__q[0]}/`) && t.__q[1].every(([f, v]) => docs.get(p)[f] === v)).map(snap) } : snap(t.path); };
    const result = await fn({ get: async (t) => read(t), getAll: async (...r) => r.map(read),
      create: (ref, d) => writes.push([ref.path, d]), set: (ref, d) => writes.push([ref.path, d]),
      update: (ref, d) => writes.push([ref.path, { ...docs.get(ref.path), ...d }]) });
    writes.forEach(([p, d]) => docs.set(p, d));
    return result;
  };
  db.runTransaction = run;
  return () => Object.assign(db, original);
}

const sale = (id, tabId, extra = {}) => [`sales/${id}`, { tenantId: 't1', branchId: 'b1', tableNumber: '4', tabId, status: 'PENDING_PAYMENT', invoiceNumber: `INV-${id}`, orderReference: `ORD-${tabId}`, ...extra }];
const owes = (id, amount) => [`payments/p-${id}`, { tenantId: 't1', saleId: id, method: 'credit', amountMinor: amount, status: 'completed' }];
const world = () => new Map([
  ['tenants/t1', { status: 'active' }],
  ['staff/m1', { tenantId: 't1', status: 'active', role: 'manager', authUid: 'u1' }],
  sale('s1', 'A'), owes('s1', 105000), sale('s2', 'A'), owes('s2', 45000), sale('s3', 'B'), owes('s3', 65000),
  sale('paid', 'C'), ['payments/p-paid', { tenantId: 't1', saleId: 'paid', method: 'credit', amountMinor: 1000, settledAt: 'x' }],
]);
const call = (data, role = 'manager') => ({ auth: { uid: 'u1', token: { tenant_id: 't1', staff_id: 'm1', staff_role: role } }, data });

test('moves every unpaid round on the table onto the kept tab', async () => {
  const docs = world(); const restore = harness(docs);
  try {
    const result = await mergeTableTabs.run(call({ branchId: 'b1', tableNumber: '4', keepTabId: 'A' }));
    assert.equal(result.moved, 1);
    assert.deepEqual(result.roundIds.sort(), ['s1', 's2', 's3']);
    assert.equal(docs.get('sales/s3').tabId, 'A');
    assert.equal(docs.get('sales/s3').orderReference, 'ORD-A');
    assert.equal(docs.get('sales/s3').mergedFromTabId, 'B');
    assert.equal(docs.get('sales/paid').tabId, 'C', 'a paid round is left alone');
    assert.ok([...docs.values()].some(d => d.action === 'tab.merged'));
  } finally { restore(); }
});

test('refuses a tab with nothing unpaid, a checkout in progress, two customers, or a cashier', async () => {
  let docs = world(); let restore = harness(docs);
  try { await assert.rejects(mergeTableTabs.run(call({ branchId: 'b1', tableNumber: '4', keepTabId: 'C' })), /nothing unpaid/); } finally { restore(); }
  docs = world(); docs.get('sales/s3').checkoutExpiresAt = { toMillis: () => Date.now() + 60000 }; restore = harness(docs);
  try { await assert.rejects(mergeTableTabs.run(call({ branchId: 'b1', tableNumber: '4', keepTabId: 'A' })), /being paid/); } finally { restore(); }
  docs = world(); docs.get('sales/s1').customerId = 'c1'; docs.get('sales/s3').customerId = 'c2'; restore = harness(docs);
  try { await assert.rejects(mergeTableTabs.run(call({ branchId: 'b1', tableNumber: '4', keepTabId: 'A' })), /different customer/); } finally { restore(); }
  await assert.rejects(mergeTableTabs.run(call({ branchId: 'b1', tableNumber: '4', keepTabId: 'A' }, 'cashier')), /Only an owner or manager can merge tabs/);
});
