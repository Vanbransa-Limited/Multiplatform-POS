import { readWithDeadline } from './read-deadline.js';

/** A stalled history request must release Orders' refresh lock for a retry.
 * Prefers cache-backed getDocs (backed by persistentLocalCache) with fallback
 * to getDocsFromServer for harnesses/mocks that only provide it. */
export const readSaleQuery = (fb, query) => {
  const reader = typeof fb.firestore.getDocs === 'function'
    ? fb.firestore.getDocs
    : fb.firestore.getDocsFromServer;
  return readWithDeadline(() => reader(query));
};

/** Date selection belongs on the server. Queries canonical `soldAt` Timestamps
 * and legacy ISO strings with a hard limit cap, avoiding the 2x read multiplier
 * of also scanning `createdAt` on every refresh.
 */
export async function readSalesSince(fb, tenantId, since, { max = 1000, includeLegacyCreatedAt = false } = {}) {
  const start = new Date(since);
  if (!Number.isFinite(start.getTime())) throw new Error('Choose a valid sales history start date.');
  const end = new Date('9999-12-31T23:59:59.999Z');
  // ISO strings can carry timezone offsets. Include a one-day margin in the
  // lexical query; the loader normalizes dates and applies the precise cutoff.
  const stringStart = new Date(start.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const fields = includeLegacyCreatedAt ? ['soldAt', 'createdAt'] : ['soldAt'];
  const cap = typeof fb.firestore.limit === 'function' ? [fb.firestore.limit(max)] : [];
  const snapshots = await Promise.all(fields.flatMap(field => [
    [start, end], [stringStart, end.toISOString()],
  ].map(([from, to]) => readSaleQuery(fb, fb.firestore.query(
    fb.firestore.collection(fb.dbInstance, 'sales'),
    fb.firestore.where('tenantId', '==', tenantId),
    fb.firestore.where(field, '>=', from),
    fb.firestore.where(field, '<=', to),
    ...cap,
  )))));
  const docs = new Map();
  for (const snapshot of snapshots) for (const doc of snapshot.docs) docs.set(doc.id, doc);
  return { docs: [...docs.values()] };
}

/** Always fetch sale children (`payments` / `sale_lines`) strictly by selected
 * sale IDs in chunks of 30 (Firestore's `in` limit) with bounded concurrency.
 * Never fall back to an unbounded whole-collection scan of the entire tenant.
 */
export async function readSaleChildren(fb, tenantId, collectionName, saleIds) {
  const ids = [...new Set(saleIds.filter(Boolean))];
  if (!ids.length) return { docs: [] };
  const batches = [];
  for (let start = 0; start < ids.length; start += 30) batches.push(ids.slice(start, start + 30));
  const results = new Array(batches.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, batches.length) }, async () => {
    while (next < batches.length) {
      const index = next++;
      const snapshot = await readSaleQuery(fb, fb.firestore.query(
        fb.firestore.collection(fb.dbInstance, collectionName),
        fb.firestore.where('tenantId', '==', tenantId),
        fb.firestore.where('saleId', 'in', batches[index]),
      ));
      results[index] = snapshot.docs;
    }
  }));
  return { docs: results.flat() };
}
