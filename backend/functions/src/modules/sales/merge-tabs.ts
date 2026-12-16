import { Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { FUNCTION_REGION } from '../../config/runtime';
import { db } from '../../lib/firebase';
import { asRecord, documentId, optionalText } from '../../shared/validation';
import { assertLiveManager, correctionToken } from './corrections';
import { isReleased, owesCredit, refreshTableSession, tableSales, tableSessionRef } from './tab-identity';

/**
 * Owner/manager: a table that ended up with two or more unpaid tabs becomes one.
 * Every unpaid round moves onto the kept tab (its tabId and order reference),
 * so one payment settles the table and the combined invoice lists them all.
 * The rounds themselves, their invoices and payments are untouched.
 */
export const mergeTableTabs = onCall({ region: FUNCTION_REGION }, async (request) => {
  const actor = correctionToken(request, 'merge tabs');
  const input = asRecord(request.data);
  const branchId = documentId(input.branchId, 'branchId');
  const keepTabId = documentId(input.keepTabId, 'keepTabId');
  const tableNumber = optionalText(input.tableNumber, 'tableNumber', 40);
  if (!tableNumber) throw new HttpsError('invalid-argument', 'Say which table.');

  const result = await db.runTransaction(async (tx) => {
    await assertLiveManager(tx, actor);
    const lock = await tx.get(tableSessionRef(actor.tenantId, branchId, tableNumber));
    const all = await tableSales(tx, actor.tenantId, branchId, tableNumber, lock.data());
    const unpaid = [];
    for (const doc of all) {
      const sale = doc.data();
      if (!sale.tabId || String(sale.status).toUpperCase() === 'VOIDED' || isReleased(sale)) continue;
      const ledger = await tx.get(db.collection('payments').where('saleId', '==', doc.id));
      if (!ledger.docs.some((row) => owesCredit(row.data(), actor.tenantId))) continue;
      if (Number(sale.checkoutExpiresAt?.toMillis?.() || 0) > Date.now()) {
        throw new HttpsError('failed-precondition', 'This table is being paid. Finish checkout, then merge.');
      }
      unpaid.push(doc);
    }
    const tabs = new Set(unpaid.map((doc) => String(doc.data().tabId)));
    if (!tabs.has(keepTabId)) throw new HttpsError('failed-precondition', 'That tab has nothing unpaid on this table. Refresh and try again.');
    const customers = new Set(unpaid.map((doc) => doc.data().customerId).filter(Boolean));
    if (customers.size > 1) throw new HttpsError('failed-precondition', 'These tabs belong to different customer accounts, so they cannot be one bill.');
    const keep = unpaid.find((doc) => doc.data().tabId === keepTabId)!.data();
    const orderReference = keep.orderReference || keep.invoiceNumber || null;
    const moving = unpaid.filter((doc) => doc.data().tabId !== keepTabId);
    if (!moving.length) return { tabId: keepTabId, orderReference, moved: 0, roundIds: unpaid.map((doc) => doc.id) };

    const now = Timestamp.now();
    moving.forEach((doc) => tx.update(doc.ref, { tabId: keepTabId, orderReference, mergedFromTabId: doc.data().tabId, updatedAt: now }));
    tx.create(db.collection('audit_logs').doc(), {
      tenantId: actor.tenantId, actorStaffId: actor.staffId, action: 'tab.merged', entityType: 'tab', entityId: keepTabId,
      metadata: { branchId, tableNumber, orderReference, fromTabIds: [...tabs].filter((id) => id !== keepTabId), movedSaleIds: moving.map((doc) => doc.id) },
      createdAt: now,
    });
    return { tabId: keepTabId, orderReference, moved: moving.length, roundIds: unpaid.map((doc) => doc.id) };
  });
  await refreshTableSession(actor.tenantId, branchId, tableNumber);
  return result;
});
