import { readWithDeadline } from './read-deadline.js';
import { db } from '../db/schema.js';
import { currentClaims, getFirebase } from './firebase.js';
import { financialSnapshot } from './financial-snapshot.js';
import { tradingDayConfig } from './financial-period.js';

const SNAPSHOT_CACHE_TTL_MS = 45_000;
const REVIEW_CACHE_TTL_MS = 60_000;
const snapshotCache = new Map();
let reviewCache = { key: null, at: 0, rows: [] };

/** Drops cached financial snapshots so a manual refresh hits Firestore. */
export function clearFinancialCache() {
  snapshotCache.clear();
  reviewCache = { key: null, at: 0, rows: [] };
}

function asDateBoundary(value, endOfDay = false) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const dt = new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(raw);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function toTimestamp(fb, date) {
  return fb?.firestore?.Timestamp?.fromDate ? fb.firestore.Timestamp.fromDate(date) : date;
}

async function queryWithFallback(fb, primaryFactory, fallbackFactory) {
  const read = fb.firestore.getDocs || fb.firestore.getDocsFromServer;
  try {
    return await readWithDeadline(() => read(primaryFactory()), 30_000);
  } catch (err) {
    const code = String(err?.code || '').toLowerCase();
    if (fallbackFactory && (code.includes('failed-precondition') || /index/i.test(String(err?.message || '')))) {
      return readWithDeadline(() => read(fallbackFactory()), 30_000);
    }
    throw err;
  }
}

async function fetchPaymentsForSaleIds(fb, tenantId, saleIds) {
  if (!saleIds.length) return [];
  const read = fb.firestore.getDocs || fb.firestore.getDocsFromServer;
  const out = [];
  for (let i = 0; i < saleIds.length; i += 30) {
    const batch = saleIds.slice(i, i + 30);
    const snap = await readWithDeadline(() => read(fb.firestore.query(
      fb.firestore.collection(fb.dbInstance, 'payments'),
      fb.firestore.where('tenantId', '==', tenantId),
      fb.firestore.where('saleId', 'in', batch),
    )), 20_000);
    for (const doc of snap.docs) out.push({ ...doc.data(), id: doc.id });
  }
  return out;
}

/** Manager bill reviews: notes kept beside a bill, never part of its ledger status. */
export async function loadBillReviews({ force = false } = {}) {
  const [fb, claims] = await Promise.all([getFirebase(), currentClaims()]);
  if (!fb || !claims?.tenant_id) return [];
  const tenantId = String(claims.tenant_id);
  if (!force && reviewCache.key === tenantId && Date.now() - reviewCache.at < REVIEW_CACHE_TTL_MS) {
    return reviewCache.rows;
  }
  const { query, collection, where, orderBy, limit } = fb.firestore;
  const snapshot = await queryWithFallback(
    fb,
    () => query(
      collection(fb.dbInstance, 'audit_logs'),
      where('tenantId', '==', tenantId),
      where('action', '==', 'bill.reviewed'),
      ...(orderBy ? [orderBy('createdAt', 'desc')] : []),
      ...(limit ? [limit(300)] : []),
    ),
    () => query(
      collection(fb.dbInstance, 'audit_logs'),
      where('tenantId', '==', tenantId),
      where('action', '==', 'bill.reviewed'),
      ...(limit ? [limit(300)] : []),
    ),
  );
  const rows = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
  reviewCache = { key: tenantId, at: Date.now(), rows };
  return rows;
}

/** Use the signed-in tenant, exactly as the M-Pesa viewer does. Reads never create sale records. */
export async function loadFinancialSnapshot(from, to, session = 'full', { force = false } = {}) {
  const [fb, claims] = await Promise.all([getFirebase(), currentClaims()]);
  if (!fb || !claims?.tenant_id) {
    const tenants = await db.tenants.toArray();
    const tenantId = tenants[0]?.id || 'tenant-01';
    const allLocalSales = await db.sales.toArray();
    const allLocalPayments = await db.payments.toArray();
    const serverSales = allLocalSales.map((s) => ({
      id: s.id,
      tenantId: s.tenant_id || tenantId,
      idempotencyKey: s.sale_uuid || s.id,
      saleUuid: s.sale_uuid || s.id,
      invoiceNumber: s.invoice_no || s.id,
      staffId: s.staff_id || s.created_by || '',
      shiftId: s.shift_id || '',
      tableNumber: s.table_no || '',
      tabId: s.tab_id || '',
      soldAt: s.sold_at,
      status: s.status === 'VOIDED' ? 'voided' : 'completed',
      subtotalMinor: Math.round((Number(s.subtotal ?? s.grand_total) || 0) * 100),
      discountMinor: Math.round((Number(s.discount) || 0) * 100),
      totalMinor: Math.round((Number(s.grand_total) || 0) * 100),
      taxMinor: Math.round((Number(s.tax_total) || 0) * 100),
    }));
    const serverPayments = allLocalPayments.map((p) => ({
      id: p.id,
      tenantId,
      saleId: p.sale_id,
      method: p.method,
      amountMinor: Math.round((Number(p.amount) || 0) * 100),
      reference: p.reference || p.provider_txn_id || '',
      paidAt: p.received_at,
      settledAt: p.settled_at || null,
      status: 'completed',
      // Only explicit answers travel: 1 is proof the device or server recorded,
      // 0 is the staff's word, anything else is unknown. provider_txn_id is not
      // passed on, because the device also fills it with typed references.
      verified: p.verified === 1 || p.verified === true ? true : p.verified === 0 || p.verified === false ? false : undefined,
    }));
    const { dayStartHour, nightStartHour } = tradingDayConfig(null);
    const report = financialSnapshot({
      tenantId, from, to, localSales: [], localPayments: [],
      serverSales, serverPayments, attempts: [], customerOrders: [], heldOrders: [], proformas: [],
      staffScope: null, session, dayStartHour, nightStartHour,
    });
    report.session = session;
    report.dayStartHour = dayStartHour;
    report.nightStartHour = nightStartHour;
    report.dataSource = 'Local device ledger (offline / standalone mode). Whole organization.';
    // Bill Resolution reads these; offline rows are never complete enough to issue documents from.
    report.records = { tenantId, sales: serverSales, payments: serverPayments, attempts: [], complete: false, loadedAt: Date.now() };
    return report;
  }
  const tenantId = String(claims.tenant_id);
  const manages = ['owner', 'manager'].includes(String(claims.staff_role));
  const staffScope = manages ? null : String(claims.staff_id || '');
  const cacheKey = `${tenantId}:${staffScope || '*'}:${from || ''}:${to || ''}`;
  const cached = !force ? snapshotCache.get(cacheKey) : null;

  let records;
  let failed;
  let settings;

  if (cached && Date.now() - cached.at < SNAPSHOT_CACHE_TTL_MS) {
    records = cached.records;
    failed = cached.failed;
    settings = cached.settings;
  } else {
    // Pad the requested [from, to] window by 24h on each side so trading-day
    // boundaries (e.g. 06:00-06:00) and timezone offsets are never clipped.
    const fromDate = asDateBoundary(from, false);
    const toDate = asDateBoundary(to, true);
    const padMs = 24 * 60 * 60 * 1000;
    const startTs = fromDate ? toTimestamp(fb, new Date(fromDate.getTime() - padMs)) : null;
    const endTs = toDate ? toTimestamp(fb, new Date(toDate.getTime() + padMs)) : null;
    const { query, collection, where, orderBy, limit } = fb.firestore;
    const col = (name) => collection(fb.dbInstance, name);
    const lim = (n) => (limit ? [limit(n)] : []);
    const ord = (field) => (orderBy ? [orderBy(field, 'desc')] : []);
    const rangeOn = (field) => [
      ...(startTs ? [where(field, '>=', startTs)] : []),
      ...(endTs ? [where(field, '<=', endTs)] : []),
    ];

    const names = ['sales', 'payments', 'mpesa_payments', 'customer_orders', 'open_orders', 'proformas'];
    const queries = [
      // 0: sales within window
      () => queryWithFallback(
        fb,
        () => query(col('sales'), where('tenantId', '==', tenantId), ...rangeOn('soldAt'), ...ord('soldAt'), ...lim(1500)),
        () => query(col('sales'), where('tenantId', '==', tenantId), ...lim(1500)),
      ),
      // 1: payments within window
      () => queryWithFallback(
        fb,
        () => query(col('payments'), where('tenantId', '==', tenantId), ...rangeOn('paidAt'), ...ord('paidAt'), ...lim(2500)),
        () => query(col('payments'), where('tenantId', '==', tenantId), ...lim(2500)),
      ),
      // 2: mpesa_payments within window
      () => {
        const scope = !manages ? [where('staffId', '==', staffScope)] : [];
        return queryWithFallback(
          fb,
          () => query(col('mpesa_payments'), where('tenantId', '==', tenantId), ...scope, ...rangeOn('requestedAt'), ...ord('requestedAt'), ...lim(1000)),
          () => query(col('mpesa_payments'), where('tenantId', '==', tenantId), ...scope, ...lim(1000)),
        );
      },
      // 3: customer_orders within window
      () => queryWithFallback(
        fb,
        () => query(col('customer_orders'), where('tenantId', '==', tenantId), ...rangeOn('createdAt'), ...ord('createdAt'), ...lim(500)),
        () => query(col('customer_orders'), where('tenantId', '==', tenantId), ...lim(500)),
      ),
      // 4: open_orders (always small live set)
      () => queryWithFallback(
        fb,
        () => query(col('open_orders'), where('tenantId', '==', tenantId), ...lim(200)),
      ),
      // 5: proformas (bounded)
      () => queryWithFallback(
        fb,
        () => query(col('proformas'), where('tenantId', '==', tenantId), ...lim(300)),
      ),
    ];

    // Also include carried-over unpaid sales from before the window so Receivables
    // and Bill Resolution stay complete without scanning historical paid sales.
    const unpaidCarryoverPromise = startTs
      ? queryWithFallback(
        fb,
        () => query(col('sales'), where('tenantId', '==', tenantId), where('hasUnpaidBalance', '==', true), ...ord('soldAt'), ...lim(250)),
        null,
      ).catch(() => null)
      : Promise.resolve(null);

    const settingsPromise = readWithDeadline(() => fb.firestore.getDoc(
      fb.firestore.doc(fb.dbInstance, 'tenant_settings', tenantId),
    ), 10_000).then(doc => doc?.data() ?? null).catch(() => null);

    const [results, unpaidSnap, loadedSettings] = await Promise.all([
      Promise.allSettled(queries.map(run => run())),
      unpaidCarryoverPromise,
      settingsPromise,
    ]);

    records = results.map(result => result.status === 'fulfilled'
      ? result.value.docs.map(doc => ({ ...doc.data(), id: doc.id })) : []);
    failed = names.filter((_, i) => results[i].status === 'rejected');
    settings = loadedSettings;

    // Merge any carried-over unpaid sales and load their payment rows in 30-ID batches.
    if (unpaidSnap && unpaidSnap.docs?.length) {
      const byId = new Map(records[0].map(s => [s.id, s]));
      const extraSaleIds = [];
      for (const doc of unpaidSnap.docs) {
        if (!byId.has(doc.id)) {
          byId.set(doc.id, { ...doc.data(), id: doc.id });
          extraSaleIds.push(doc.id);
        }
      }
      if (extraSaleIds.length) {
        records[0] = [...byId.values()];
        const extraPayments = await fetchPaymentsForSaleIds(fb, tenantId, extraSaleIds).catch(() => []);
        if (extraPayments.length) {
          const payById = new Map(records[1].map(p => [p.id, p]));
          for (const p of extraPayments) payById.set(p.id, p);
          records[1] = [...payById.values()];
        }
      }
    }

    if (!failed.length) {
      if (snapshotCache.size > 10) snapshotCache.clear();
      snapshotCache.set(cacheKey, { at: Date.now(), records, failed, settings });
    }
  }

  // Local records only describe work still held here; synced history comes
  // from the server above. Do not load years of device payments for this.
  const localSales = await db.sales.where('sync_pending').equals(1).toArray();
  const localPayments = localSales.length
    ? await db.payments.where('sale_id').anyOf(localSales.map(sale => sale.id)).toArray()
    : [];
  const { dayStartHour, nightStartHour } = tradingDayConfig(settings);
  const report = financialSnapshot({ tenantId, from, to, localSales, localPayments,
    serverSales: records[0], serverPayments: records[1], attempts: records[2],
    customerOrders: records[3], heldOrders: records[4], proformas: records[5],
    staffScope, session, dayStartHour, nightStartHour });
  report.session = session;
  report.dayStartHour = dayStartHour;
  report.nightStartHour = nightStartHour;
  // The same rows, not cut to the period, for Bill Resolution: no second read.
  report.records = { tenantId, sales: records[0], payments: records[1], attempts: records[2],
    // A non-manager only reads their own STK prompts, so their view of a bill is partial.
    complete: manages && !['sales', 'payments', 'mpesa_payments'].some(name => failed.includes(name)), loadedAt: Date.now() };
  const labels = { sales: 'sales', payments: 'payment ledger', mpesa_payments: 'M-Pesa confirmations', customer_orders: 'customer orders', open_orders: 'orders held on tills', proformas: 'proforma invoices' };
  const scope = manages
    ? ` Whole organization (${String(claims.staff_role).replace('_', ' ')}): every staff member's records included.`
    : ' Limited to payments and orders recorded against your staff account.';
  report.dataSource = failed.length
    ? 'Incomplete report: could not refresh ' + failed.map(name => labels[name]).join(', ') + '. ONLY this device\'s offline records are shown for those - server history is missing.' + scope
    : 'Sales, payment ledger, customer orders and M-Pesa confirmations refreshed from server.' + scope;
  return report;
}
