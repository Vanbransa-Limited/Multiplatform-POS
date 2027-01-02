#!/usr/bin/env node
/**
 * One-time admin backfill script for Firestore read-reduction fields & TTLs.
 *
 * Safely migrates existing documents without breaking active clients:
 *   1. sales: backfills `tableKey`, `hasUnpaidBalance`, and normalized `soldAt` Timestamp
 *   2. table_sessions: marks `activeQueryMode: 'indexed'` once sales are backfilled
 *   3. print_jobs, open_order_archive, mpesa_c2b_events (validation),
 *      mpesa_c2b_quarantine, public_order_limits: backfills `expireAt` for Firestore TTL
 *   4. tenant_settings: initializes `catalogueVersion` and `stockVersion` if missing
 *
 * Usage (dry-run by default):
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json node scripts/backfill-firestore-cost-fields.cjs --project <PROJECT_ID>
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json node scripts/backfill-firestore-cost-fields.cjs --project <PROJECT_ID> --apply
 */

const admin = require('firebase-admin');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const projectIdx = args.indexOf('--project');
const PROJECT_ID = projectIdx !== -1 ? args[projectIdx + 1] : process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID;
const tenantIdx = args.indexOf('--tenant');
const ONLY_TENANT = tenantIdx !== -1 ? args[tenantIdx + 1] : null;

const DAY_MS = 24 * 60 * 60 * 1000;

function tableKey(tableNumber) {
  if (!tableNumber) return null;
  const cleaned = String(tableNumber).trim().toLowerCase().replace(/\s+/g, ' ').replace(/^table\s*/, '');
  return cleaned || null;
}

function owesCredit(row) {
  return String(row.method || '').toLowerCase() === 'credit'
    && !row.settledAt
    && String(row.status || '').toLowerCase() !== 'voided'
    && Number(row.amountMinor) > 0;
}

function asTimestamp(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : admin.firestore.Timestamp.fromDate(date);
}

async function commitBatches(db, updates) {
  if (!APPLY || !updates.length) return 0;
  let written = 0;
  for (let i = 0; i < updates.length; i += 400) {
    const batch = db.batch();
    for (const { ref, patch, merge } of updates.slice(i, i + 400)) {
      if (merge) batch.set(ref, patch, { merge: true });
      else batch.update(ref, patch);
    }
    await batch.commit();
    written += Math.min(400, updates.length - i);
  }
  return written;
}

async function backfillSales(db) {
  let query = db.collection('sales');
  if (ONLY_TENANT) query = query.where('tenantId', '==', ONLY_TENANT);
  const snap = await query.get();
  console.log(`[sales] scanned ${snap.size} documents`);

  const updates = [];
  const saleIdsToCheck = [];
  const docsById = new Map();

  for (const doc of snap.docs) {
    const data = doc.data();
    docsById.set(doc.id, { doc, data });
    if (typeof data.hasUnpaidBalance !== 'boolean') {
      saleIdsToCheck.push(doc.id);
    }
  }

  const unpaidSaleIds = new Set();
  for (let i = 0; i < saleIdsToCheck.length; i += 30) {
    const chunk = saleIdsToCheck.slice(i, i + 30);
    const paySnap = await db.collection('payments').where('saleId', 'in', chunk).get();
    for (const payDoc of paySnap.docs) {
      const row = payDoc.data();
      if (owesCredit(row)) unpaidSaleIds.add(String(row.saleId));
    }
  }

  for (const [id, { doc, data }] of docsById) {
    const patch = {};
    const expectedKey = tableKey(data.tableNumber);
    if (data.tableKey !== expectedKey) patch.tableKey = expectedKey;

    if (typeof data.hasUnpaidBalance !== 'boolean') {
      const isVoided = String(data.status || '').toUpperCase() === 'VOIDED';
      patch.hasUnpaidBalance = !isVoided && unpaidSaleIds.has(id);
    }

    if (!data.soldAt && data.createdAt) {
      const ts = asTimestamp(data.createdAt);
      if (ts) patch.soldAt = ts;
    }

    if (Object.keys(patch).length) {
      updates.push({ ref: doc.ref, patch });
    }
  }

  const written = await commitBatches(db, updates);
  console.log(`[sales] ${updates.length} need backfill (${APPLY ? `updated ${written}` : 'dry-run'})`);
}

async function enableIndexedTableSessions(db) {
  let query = db.collection('table_sessions');
  if (ONLY_TENANT) query = query.where('tenantId', '==', ONLY_TENANT);
  const snap = await query.get();
  const updates = [];
  for (const doc of snap.docs) {
    if (doc.data().activeQueryMode !== 'indexed') {
      updates.push({ ref: doc.ref, patch: { activeQueryMode: 'indexed' } });
    }
  }
  const written = await commitBatches(db, updates);
  console.log(`[table_sessions] ${updates.length}/${snap.size} marked activeQueryMode='indexed' (${APPLY ? `updated ${written}` : 'dry-run'})`);
}

async function backfillTtl(db, collectionName, ttlDays, dateField, filterFn = () => true) {
  let query = db.collection(collectionName);
  if (ONLY_TENANT && !['public_order_limits', 'mpesa_c2b_quarantine'].includes(collectionName)) {
    query = query.where('tenantId', '==', ONLY_TENANT);
  }
  const snap = await query.get();
  const nowMs = Date.now();
  const updates = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    if (data.expireAt || !filterFn(data)) continue;
    const baseTs = asTimestamp(data[dateField]) || admin.firestore.Timestamp.fromMillis(nowMs);
    const expireAt = admin.firestore.Timestamp.fromMillis(baseTs.toMillis() + ttlDays * DAY_MS);
    updates.push({ ref: doc.ref, patch: { expireAt } });
  }
  const written = await commitBatches(db, updates);
  console.log(`[${collectionName}] ${updates.length}/${snap.size} missing expireAt (${APPLY ? `updated ${written}` : 'dry-run'})`);
}

async function initVersionCounters(db) {
  let query = db.collection('tenant_settings');
  if (ONLY_TENANT) {
    const doc = await query.doc(ONLY_TENANT).get();
    if (!doc.exists) return;
    const patch = {};
    if (typeof doc.data().catalogueVersion !== 'number') patch.catalogueVersion = 1;
    if (typeof doc.data().stockVersion !== 'number') patch.stockVersion = 1;
    if (Object.keys(patch).length && APPLY) await doc.ref.set(patch, { merge: true });
    console.log(`[tenant_settings] initialized version counters for ${ONLY_TENANT}`);
    return;
  }
  const snap = await query.get();
  const updates = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    const patch = {};
    if (typeof data.catalogueVersion !== 'number') patch.catalogueVersion = 1;
    if (typeof data.stockVersion !== 'number') patch.stockVersion = 1;
    if (Object.keys(patch).length) updates.push({ ref: doc.ref, patch, merge: true });
  }
  const written = await commitBatches(db, updates);
  console.log(`[tenant_settings] ${updates.length}/${snap.size} initialized version counters (${APPLY ? `updated ${written}` : 'dry-run'})`);
}

async function main() {
  if (!admin.apps.length) {
    admin.initializeApp(PROJECT_ID ? { projectId: PROJECT_ID } : undefined);
  }
  const db = admin.firestore();
  console.log(`Firestore Cost-Reduction Backfill — mode: ${APPLY ? 'APPLY' : 'DRY-RUN'}${PROJECT_ID ? ` project: ${PROJECT_ID}` : ''}${ONLY_TENANT ? ` tenant: ${ONLY_TENANT}` : ''}`);

  await backfillSales(db);
  await enableIndexedTableSessions(db);
  await backfillTtl(db, 'print_jobs', 7, 'createdAt');
  await backfillTtl(db, 'print_stations', 30, 'lastSeenAt');
  await backfillTtl(db, 'open_order_archive', 30, 'archivedAt');
  await backfillTtl(db, 'mpesa_c2b_events', 30, 'receivedAt', (d) => d.phase === 'validation');
  await backfillTtl(db, 'mpesa_c2b_quarantine', 90, 'createdAt');
  await backfillTtl(db, 'public_order_limits', 1, 'windowStart');
  await initVersionCounters(db);

  console.log('\nNext step — enable Firestore TTL policies once (run once per collection):');
  const projectFlag = PROJECT_ID ? ` --project=${PROJECT_ID}` : '';
  for (const col of ['print_jobs', 'print_stations', 'open_order_archive', 'mpesa_c2b_events', 'mpesa_c2b_quarantine', 'public_order_limits']) {
    console.log(`  gcloud firestore fields ttls update expireAt --collection-group=${col} --enable-ttl${projectFlag}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
