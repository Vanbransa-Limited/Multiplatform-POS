const test = require('node:test');
const assert = require('node:assert/strict');
const catalogue = require('../lib/modules/catalogue');
const { setProductTracking, importStock, decideStockRequest } = require('../lib/modules/stock');
const { STAFF_ROLES } = require('../lib/shared/roles');
const { db } = require('../lib/lib/firebase');

function harness(docs) {
  const original = { collection: db.collection, runTransaction: db.runTransaction, batch: db.batch, getAll: db.getAll };
  let sequence = 0;
  const snapshot = ref => ({ ref, id: ref.id, exists: docs.has(ref.path), data: () => docs.get(ref.path) });
  const read = target => {
    if (target.path) return snapshot(target);
    const rows = [...docs].filter(([path, data]) => path.startsWith(`${target.name}/`) && data[target.field] === target.value)
      .map(([path]) => snapshot({ id: path.split('/')[1], path }));
    return { docs: rows, size: rows.length, empty: !rows.length };
  };
  db.collection = name => ({
    doc: (id = `auto-${++sequence}`) => {
      const ref = { id, path: `${name}/${id}` };
      ref.get = async () => read(ref);
      return ref;
    },
    where: (field, _op, value) => {
      const query = { name, field, value };
      query.get = async () => read(query);
      return query;
    },
    add: async data => { docs.set(`${name}/auto-${++sequence}`, data); },
  });
  const writer = () => {
    const writes = [];
    return {
      get: async target => read(target),
      getAll: async (...refs) => refs.map(read),
      set: (ref, data, options) => writes.push(() => docs.set(ref.path, options?.merge ? { ...docs.get(ref.path), ...data } : data)),
      update: (ref, data) => writes.push(() => docs.set(ref.path, { ...docs.get(ref.path), ...data })),
      create: (ref, data) => writes.push(() => { assert.equal(docs.has(ref.path), false); docs.set(ref.path, data); }),
      delete: ref => writes.push(() => docs.delete(ref.path)),
      commit: async () => { writes.forEach(write => write()); },
    };
  };
  db.batch = writer;
  db.getAll = async (...refs) => refs.map(read);
  db.runTransaction = async fn => { const tx = writer(); const result = await fn(tx); await tx.commit(); return result; };
  return () => Object.assign(db, original);
}

const auth = role => ({ token: { tenant_id: 't1', staff_id: `staff-${role}`, staff_role: role } });
const base = roles => new Map([
  ['tenant_settings/t1', { moduleAccess: { inventory: roles }, storeEnabled: false }],
  ['branches/b1', { tenantId: 't1', status: 'active' }],
  ['products/p1', { tenantId: 't1', name: 'Water', sku: 'WATER', sellPriceMinor: 10000, isActive: true }],
  ['products/foreign', { tenantId: 't2', name: 'Other business' }],
]);
const countData = { mode: 'count', branchId: 'b1', batchId: 'count-1', location: 'HOUSE', reason: 'Approved menu stock count', rows: [{ sku: 'WATER', qty: 0 }] };

for (const role of STAFF_ROLES) {
  test(`${role} can perform Menu Admin edits when granted access`, async () => {
    const docs = base([role]); const restore = harness(docs);
    const run = (fn, data) => fn.run({ auth: auth(role), data });
    try {
      const category = await run(catalogue.upsertCategory, { name: 'Drinks' });
      await run(catalogue.upsertProduct, { id: 'p1', name: 'Water', sku: 'WATER', sellPrice: 250, categoryId: category.id });
      assert.equal(docs.get('products/p1').sellPriceMinor, 25000);
      const created = await run(catalogue.upsertProduct, { name: 'Bread', sku: 'BREAD', sellPrice: 50 });
      assert.equal(docs.get(`products/${created.id}`).sellPriceMinor, 5000);
      await assert.rejects(run(catalogue.upsertProduct, { name: 'bread', sku: 'DUP', sellPrice: 50 }), /already exists/);
      const imported = await run(catalogue.importProducts, { batchId: 'import-1', rows: [{ sku: 'WATER', name: 'Water', sellPrice: 300 }] });
      assert.equal(imported.updated, 1);
      assert.equal(docs.get('products/p1').sellPriceMinor, 30000);
      await run(setProductTracking, { productId: 'p1', trackStock: true, showOnMenu: false });
      assert.equal(docs.get('products/p1').trackStock, true);
      assert.equal(docs.get('products/p1').showOnMenu, false);
      assert.equal((await run(importStock, countData)).imported, 1);
      await run(catalogue.retireMissingProducts, { batchId: 'import-1', dryRun: true });
      await run(catalogue.dedupeProducts, { dryRun: true });
      await run(catalogue.retireSeedProducts, { dryRun: true });
      await run(catalogue.retireProduct, { productId: 'p1' });
      assert.ok(docs.get('products/p1').retiredAt);
      await run(catalogue.deleteProduct, { productId: 'p1', confirmProductId: 'p1' });
      assert.equal(docs.has('products/p1'), false);
      assert.equal(docs.get('deleted_products/p1').deletedByStaffId, `staff-${role}`);
      assert.deepEqual(docs.get('products/foreign'), { tenantId: 't2', name: 'Other business' });
      for (const [path, audit] of docs) if (path.startsWith('audit_logs/')) {
        assert.equal(audit.actorStaffId, `staff-${role}`);
        assert.equal(audit.tenantId, 't1');
      }
    } finally { restore(); }
  });
}

test('revoked Menu Admin access blocks every catalogue callable even with a stale client', async () => {
  const docs = base([]); const restore = harness(docs);
  const before = new Map(docs);
  try {
    for (const role of [...STAFF_ROLES].filter(role => role !== 'owner')) {
      for (const name of ['upsertProduct', 'upsertCategory', 'importProducts', 'retireProduct', 'deleteProduct', 'retireMissingProducts', 'dedupeProducts', 'retireSeedProducts']) {
        await assert.rejects(catalogue[name].run({ auth: auth(role), data: {} }), { code: 'permission-denied', message: 'Ask the owner for Menu Admin access.' }, `${role}: ${name}`);
      }
    }
    assert.deepEqual(docs, before);
  } finally { restore(); }
});

test('missing staff identity and foreign-business grants cannot authorise a menu write', async () => {
  const docs = base([]);
  docs.set('tenant_settings/t2', { moduleAccess: { inventory: ['cashier'] } });
  const restore = harness(docs);
  try {
    for (const token of [{}, { ...auth('cashier').token, staff_id: '' }, { ...auth('cashier').token, staff_role: 'unknown' }]) {
      await assert.rejects(catalogue.upsertCategory.run({ auth: { token }, data: { name: 'X' } }), { code: 'permission-denied' });
    }
    await assert.rejects(catalogue.upsertCategory.run({ data: { name: 'X' } }), { code: 'unauthenticated' });
    await assert.rejects(catalogue.upsertCategory.run({ auth: auth('cashier'), data: { name: 'X' } }), /Menu Admin access/);
    docs.set('tenant_settings/t1', { moduleAccess: { inventory: ['cashier'] } });
    await assert.rejects(catalogue.upsertProduct.run({ auth: auth('cashier'), data: { id: 'foreign', name: 'X' } }), /another business/);
    await assert.rejects(catalogue.retireProduct.run({ auth: auth('cashier'), data: { productId: 'foreign' } }), /not found/);
    await assert.rejects(catalogue.deleteProduct.run({ auth: auth('cashier'), data: { productId: 'foreign', confirmProductId: 'foreign' } }), /not found/);
  } finally { restore(); }
});

test('Menu Admin count approval retains branch, reservation and delivery safeguards', async () => {
  const docs = base(['cashier']); const restore = harness(docs);
  const run = data => importStock.run({ auth: auth('cashier'), data: { ...countData, ...data } });
  try {
    docs.set('branches/b1', { tenantId: 't2', status: 'active' });
    await assert.rejects(run({}), /active branch/);
    docs.set('branches/b1', { tenantId: 't1', status: 'inactive' });
    await assert.rejects(run({}), /active branch/);
    docs.set('branches/b1', { tenantId: 't1', status: 'active' });
    docs.set('stock_balances/b1_p1_HOUSE', { tenantId: 't1', productId: 'p1', qty: 2, reservedQty: 1 });
    const result = await run({});
    assert.equal(result.imported, 0);
    assert.match(result.rejected[0].message, /reserved/);
    await assert.rejects(run({ mode: 'receive' }), /stock management staff/);
    await assert.rejects(decideStockRequest.run({ auth: auth('cashier'), data: {} }), /approve stock requests/);
    docs.set('tenant_settings/t1', { moduleAccess: { inventory: [] } });
    await assert.rejects(run({}), /Menu Admin access/);
    await assert.rejects(setProductTracking.run({ auth: auth('cashier'), data: { productId: 'p1', showOnMenu: true } }), /Menu Admin access/);
  } finally { restore(); }
});
