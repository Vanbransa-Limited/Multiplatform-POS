import { Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { FUNCTION_REGION } from '../../config/runtime';
import { db } from '../../lib/firebase';
import { deterministicId } from '../../shared/identifiers';
import { asRecord, documentId } from '../../shared/validation';
import { assertLiveManager, correctionToken } from '../sales/corrections';

const MAX_MERGE = 10;

/** True when an open order or customer order still names one of these products. */
export function namesAny(value: unknown, ids: Set<string>): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(v => namesAny(v, ids));
  const row = value as Record<string, unknown>;
  return ids.has(String(row.productId)) || ids.has(String(row.product_id)) || Object.values(row).some(v => namesAny(v, ids));
}

/** Why these products cannot be merged, or null. Pure, so the refusals are testable without Firestore. */
export function mergeRefusal(tenantId: string, keepId: string, keep: DocumentData | undefined, dups: [string, DocumentData | undefined][]): string | null {
  if (!keep || keep.tenantId !== tenantId) return 'The product to keep was not found.';
  if (keep.isActive === false) return 'The product to keep is retired. Keep the one the till sells.';
  if (keep.isService === true) return 'Service charges cannot be merged.';
  for (const [id, dup] of dups) {
    if (id === keepId) return 'A product cannot be merged into itself.';
    if (!dup || dup.tenantId !== tenantId) return 'One of the duplicates was not found.';
    if (dup.isService === true) return 'Service charges cannot be merged.';
    if (dup.mergedIntoProductId) return `${dup.name || id} was already merged.`;
  }
  return null;
}

/**
 * Owner/manager: one item, one product. Every House and Store balance of each
 * duplicate moves onto the product kept (a 'merge' movement on both sides),
 * and the duplicate is retired and marked mergedIntoProductId. Sales history
 * stays on whichever product it was sold as.
 */
export const mergeProducts = onCall({ region: FUNCTION_REGION }, async (request) => {
  const actor = correctionToken(request, 'merge products');
  const input = asRecord(request.data);
  const keepId = documentId(input.keepId, 'keepId');
  const mergeIds = [...new Set((Array.isArray(input.mergeIds) ? input.mergeIds : []).map(id => documentId(id, 'mergeIds')))];
  if (!mergeIds.length || mergeIds.length > MAX_MERGE) throw new HttpsError('invalid-argument', `Choose between 1 and ${MAX_MERGE} duplicates.`);
  const auditRef = db.collection('audit_logs').doc(deterministicId('product-merge', `${actor.tenantId}:${keepId}:${[...mergeIds].sort().join(',')}`));

  return db.runTransaction(async (tx) => {
    await assertLiveManager(tx, actor);
    const done = await tx.get(auditRef);
    if (done.exists) return done.data()?.result;
    const [keepDoc, ...dupDocs] = await tx.getAll(...[keepId, ...mergeIds].map(id => db.collection('products').doc(id)));
    const refusal = mergeRefusal(actor.tenantId, keepId, keepDoc.data(), dupDocs.map((doc, i) => [mergeIds[i], doc.data()]));
    if (refusal) throw new HttpsError('failed-precondition', refusal);

    const ids = new Set(mergeIds);
    const [open, pending] = await Promise.all([
      tx.get(db.collection('open_orders').where('tenantId', '==', actor.tenantId)),
      tx.get(db.collection('customer_orders').where('tenantId', '==', actor.tenantId)),
    ]);
    if (open.docs.some(doc => namesAny(doc.data(), ids))
      || pending.docs.some(doc => !['completed', 'cancelled', 'rejected'].includes(String(doc.data().status)) && namesAny(doc.data(), ids))) {
      throw new HttpsError('failed-precondition', 'A duplicate is on an open order. Finish or cancel that order, then merge.');
    }

    const balances = (await Promise.all(mergeIds.map(id => tx.get(db.collection('stock_balances').where('productId', '==', id)))))
      .flatMap(snap => snap.docs).filter(doc => doc.data().tenantId === actor.tenantId);
    if (balances.some(doc => Number(doc.data().reservedQty || 0) !== 0)) {
      throw new HttpsError('failed-precondition', 'A duplicate has stock held for kitchen prints. Finish those orders, then merge.');
    }
    const moving = balances.filter(doc => Number(doc.data().qty || 0) !== 0);
    const keeperIds = [...new Set(moving.map(doc => `${doc.data().branchId}_${keepId}_${doc.data().location}`))];
    const keepers = keeperIds.length ? await tx.getAll(...keeperIds.map(id => db.collection('stock_balances').doc(id))) : [];
    const keeperQty = new Map(keepers.map(doc => [doc.id, Number(doc.data()?.qty || 0)]));

    const now = Timestamp.now();
    let n = 0;
    const movement = (branchId: string, productId: string, location: string, qty: number, after: number, from: string) => {
      tx.create(db.collection('stock_movements').doc(`${auditRef.id}_${String(n++).padStart(3, '0')}`), {
        tenantId: actor.tenantId, branchId, productId, location, qty, balanceAfterQty: after, type: 'merge',
        referenceType: 'product_merge', referenceId: auditRef.id, mergedFromProductId: from, createdByStaffId: actor.staffId, createdAt: now,
      });
    };
    const moved: { productId: string; branchId: string; location: string; qty: number }[] = [];
    for (const doc of moving) {
      const { branchId, location, productId } = doc.data();
      const qty = Number(doc.data().qty);
      const keeperId = `${branchId}_${keepId}_${location}`;
      const after = (keeperQty.get(keeperId) || 0) + qty;
      keeperQty.set(keeperId, after);
      tx.set(db.collection('stock_balances').doc(keeperId), { id: keeperId, tenantId: actor.tenantId, branchId, productId: keepId, location, qty: after, updatedAt: now }, { merge: true });
      tx.set(doc.ref, { qty: 0, updatedAt: now }, { merge: true });
      movement(branchId, keepId, location, qty, after, productId);
      movement(branchId, productId, location, -qty, 0, productId);
      moved.push({ productId, branchId, location, qty });
    }
    mergeIds.forEach(id => tx.set(db.collection('products').doc(id),
      { isActive: false, showOnMenu: false, retiredAt: now, mergedIntoProductId: keepId, updatedAt: now }, { merge: true }));

    const result = { keepId, merged: mergeIds.length, movedLines: moved.length };
    tx.create(auditRef, {
      tenantId: actor.tenantId, actorStaffId: actor.staffId, action: 'catalogue.products_merged', entityType: 'product', entityId: keepId,
      metadata: { keepName: keepDoc.data()?.name ?? null, merged: dupDocs.map((doc, i) => ({ id: mergeIds[i], name: doc.data()?.name ?? null })), moved },
      result, createdAt: now,
    });
    return result;
  });
});
