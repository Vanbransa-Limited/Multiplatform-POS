import { Timestamp, type DocumentData, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { FUNCTION_REGION } from '../../config/runtime';
import { db } from '../../lib/firebase';
import { deterministicId } from '../../shared/identifiers';
import { asRecord, documentId, optionalText } from '../../shared/validation';
import { outstandingMinor, readSaleStock, restoreSaleStock } from './settle';
import { refreshTableSessionForSale } from './tab-identity';

/**
 * Owner/manager corrections that used to be one-off scripts: refunding a paid
 * bill, and moving a payment that was recorded on the wrong bill.
 * See docs/refund-and-move-payment.md.
 */
export const CORRECTION_ROLES = new Set(['owner', 'manager']);
const MONEY_METHODS = new Set(['mpesa', 'cash', 'card', 'bank_transfer', 'airtel_money']);
const REFUND_METHODS = new Set([...MONEY_METHODS, 'none']);
const LIVE = new Set(['completed', 'paid', 'success']);

const isLive = (row: DocumentData) => LIVE.has(String(row.status || 'completed').toLowerCase());
const isMoney = (row: DocumentData) => MONEY_METHODS.has(String(row.method)) && isLive(row) && Number(row.amountMinor) > 0;

/** Signed in as an owner or manager; the live staff record is re-checked inside the transaction. */
export function correctionToken(request: CallableRequest, action = 'refund a bill or move a payment') {
  const token = request.auth?.token;
  if (!request.auth?.uid || !token?.tenant_id || !token.staff_id || !CORRECTION_ROLES.has(String(token.staff_role))) {
    throw new HttpsError('permission-denied', `Only an owner or manager can ${action}.`);
  }
  return { tenantId: String(token.tenant_id), staffId: String(token.staff_id), uid: request.auth.uid };
}

/** The token can be an hour old; the staff record is today's truth. Read first, before any other read writes. */
export async function assertLiveManager(tx: Transaction, actor: { tenantId: string; staffId: string; uid: string }) {
  const [tenantDoc, staffDoc] = await tx.getAll(db.collection('tenants').doc(actor.tenantId), db.collection('staff').doc(actor.staffId));
  const staff = staffDoc.data();
  if (!tenantDoc.exists || tenantDoc.data()?.status !== 'active' || staff?.tenantId !== actor.tenantId || staff?.status !== 'active'
    || !CORRECTION_ROLES.has(String(staff?.role)) || (typeof staff?.authUid === 'string' && staff.authUid !== actor.uid)) {
    throw new HttpsError('permission-denied', 'Only an active owner or manager of this business can do this.');
  }
}

/** Why a bill cannot be corrected here, or null. Pure, so the refusals are testable without Firestore. */
export function billRefusal(sale: DocumentData | undefined, tenantId: string, nowMs: number, label = 'This bill'): string | null {
  if (!sale || sale.tenantId !== tenantId) return `${label} was not found.`;
  if (String(sale.status).toUpperCase() === 'VOIDED') return `${label} is already voided.`;
  if (sale.proformaId) return `${label} belongs to a proforma. Correct it in Proforma invoices.`;
  if (sale.etrReceiptId || sale.etr) return `${label} has an eTIMS receipt. It needs a credit note, not a correction here.`;
  if (Number(sale.checkoutExpiresAt?.toMillis?.() || 0) > nowMs) return `A payment is in progress on ${label.toLowerCase()}. Wait for it to finish.`;
  return null;
}

/** A payment the M-Pesa prompt (STK) confirmed for its own bill: moving it is a reviewed reconciliation. */
export const fromStkPrompt = (payment: DocumentData) => Boolean(payment.providerTransactionId)
  || String(payment.receiptAllocationId || '').startsWith('attempt:');

const reasonOf = (value: unknown) => {
  const reason = optionalText(value, 'reason', 200) ?? '';
  if (!reason) throw new HttpsError('invalid-argument', 'Say why, for the audit trail.');
  return reason;
};

async function stkStillOpen(tx: Transaction, tenantId: string, sale: DocumentData) {
  if (!sale.checkoutStkKey) return false;
  const attempt = await tx.get(db.collection('mpesa_payments').doc(deterministicId('mpesa-attempt', `${tenantId}:${sale.checkoutStkKey}`)));
  return attempt.exists && !['failed', 'paid'].includes(String(attempt.data()?.status));
}

/**
 * Reverses a paid bill. The bill and every payment row on it are voided, so it
 * leaves takings exactly as a void does; how the money went back is recorded.
 * An M-Pesa receipt it used stays spent: that money really left.
 */
export const refundSale = onCall({ region: FUNCTION_REGION }, async (request) => {
  const actor = correctionToken(request);
  const input = asRecord(request.data);
  const saleId = documentId(input.saleId, 'saleId');
  const reason = reasonOf(input.reason);
  const method = String(input.refundMethod ?? '');
  if (!REFUND_METHODS.has(method)) throw new HttpsError('invalid-argument', 'Say how the money was given back.');
  const reference = optionalText(input.refundReference, 'refundReference', 60) ?? null;
  const restock = input.restock === true;
  const saleRef = db.collection('sales').doc(saleId);

  const result = await db.runTransaction(async (tx) => {
    await assertLiveManager(tx, actor);
    const saleDoc = await tx.get(saleRef);
    const sale = saleDoc.data();
    // A second press returns what the first did.
    if (sale?.tenantId === actor.tenantId && sale.refund) {
      return { saleId, refunded: true, alreadyRefunded: true, amountMinor: sale.refund.amountMinor, method: sale.refund.method, restoredLines: sale.refund.restoredLines };
    }
    const refusal = billRefusal(sale, actor.tenantId, Date.now());
    if (refusal) throw new HttpsError('failed-precondition', refusal);
    if (await stkStillOpen(tx, actor.tenantId, sale!)) {
      throw new HttpsError('failed-precondition', 'An M-Pesa prompt on this bill is still unresolved. Reconcile it first.');
    }
    const ledger = (await tx.get(db.collection('payments').where('saleId', '==', saleId))).docs
      .filter(doc => doc.data().tenantId === actor.tenantId);
    const paidMinor = ledger.filter(doc => isMoney(doc.data())).reduce((sum, doc) => sum + Number(doc.data().amountMinor), 0);
    if (paidMinor <= 0) throw new HttpsError('failed-precondition', 'Nothing was paid on this bill. Void it instead.');
    const restorations = restock ? await readSaleStock(tx, saleId) : [];

    const now = Timestamp.now();
    if (restock) restoreSaleStock(tx, restorations, { tenantId: actor.tenantId, staffId: actor.staffId, saleId, now });
    for (const doc of ledger) {
      if (String(doc.data().status) === 'voided') continue;
      tx.update(doc.ref, { status: 'voided', voidedAt: now, voidedByStaffId: actor.staffId,
        ...(isMoney(doc.data()) ? { refundedAt: now } : {}) });
    }
    const refund = { amountMinor: paidMinor, method, reference, restocked: restock, restoredLines: restorations.length,
      reason, byStaffId: actor.staffId, at: now };
    tx.update(saleRef, { status: 'VOIDED', voidedAt: now, voidedByStaffId: actor.staffId, voidReason: `Refund: ${reason}`, refund, updatedAt: now });
    tx.create(db.collection('audit_logs').doc(), { tenantId: actor.tenantId, branchId: sale!.branchId ?? null, actorStaffId: actor.staffId,
      action: 'sale.refunded', entityType: 'sale', entityId: saleId,
      metadata: { invoiceNumber: sale!.invoiceNumber ?? null, totalMinor: sale!.totalMinor ?? null, refundedMinor: paidMinor,
        refundMethod: method, refundReference: reference, restocked: restock, reason, paymentIds: ledger.map(doc => doc.id) },
      createdAt: now });
    return { saleId, refunded: true, amountMinor: paidMinor, method, restoredLines: restorations.length };
  });
  await refreshTableSessionForSale(saleId);
  return result;
});

/**
 * Moves a payment recorded on the wrong bill onto the right one. The original
 * row stays at KES 0 marked moved (a till replaying its request is told
 * nothing applies); a new row settles the right bill; the wrong bill owes the
 * amount again. Receipt totals are untouched, so nothing is counted twice.
 */
export const movePayment = onCall({ region: FUNCTION_REGION }, async (request) => {
  const actor = correctionToken(request);
  const input = asRecord(request.data);
  const paymentId = documentId(input.paymentId, 'paymentId');
  const toSaleId = documentId(input.toSaleId, 'toSaleId');
  const reason = reasonOf(input.reason);
  const paymentRef = db.collection('payments').doc(paymentId);
  const movedRef = db.collection('payments').doc(deterministicId('payment-move', `${actor.tenantId}:${paymentId}`));
  const reopenRef = db.collection('payments').doc(deterministicId('payment-move-reopen', `${actor.tenantId}:${paymentId}`));

  const out = await db.runTransaction(async (tx) => {
    await assertLiveManager(tx, actor);
    const paymentDoc = await tx.get(paymentRef);
    const payment = paymentDoc.data();
    if (!payment || payment.tenantId !== actor.tenantId) throw new HttpsError('not-found', 'Payment not found.');
    if (payment.status === 'moved') {
      if (payment.movedToSaleId === toSaleId) return { fromSaleId: String(payment.saleId), toSaleId, paymentId: movedRef.id, alreadyMoved: true };
      throw new HttpsError('failed-precondition', 'This payment was already moved to another bill.');
    }
    if (!isMoney(payment)) throw new HttpsError('failed-precondition', 'Only a completed payment can be moved.');
    if (fromStkPrompt(payment)) {
      throw new HttpsError('failed-precondition', 'This payment came from an M-Pesa prompt sent for this bill. Ask support to reconcile it.');
    }
    const fromSaleId = String(payment.saleId || '');
    if (!fromSaleId || fromSaleId === toSaleId) throw new HttpsError('invalid-argument', 'Choose a different bill to move it to.');
    const amount = Number(payment.amountMinor);

    const [fromDoc, toDoc]: DocumentSnapshot[] = await tx.getAll(db.collection('sales').doc(fromSaleId), db.collection('sales').doc(toSaleId));
    const from = fromDoc.data(), to = toDoc.data();
    const nowMs = Date.now();
    const refusal = billRefusal(from, actor.tenantId, nowMs, 'The bill it is on') || billRefusal(to, actor.tenantId, nowMs, 'The bill to move it to');
    if (refusal) throw new HttpsError('failed-precondition', refusal);
    if (from!.branchId !== to!.branchId) throw new HttpsError('failed-precondition', 'The two bills are in different branches.');
    if (await stkStillOpen(tx, actor.tenantId, to!)) {
      throw new HttpsError('failed-precondition', 'An M-Pesa prompt on the bill to move it to is still unresolved. Reconcile it first.');
    }
    const toLedger = (await tx.get(db.collection('payments').where('saleId', '==', toSaleId))).docs
      .filter(doc => doc.data().tenantId === actor.tenantId && String(doc.data().status) !== 'voided');
    const owed = outstandingMinor(toLedger.map(doc => doc.data()));
    if (owed < amount) {
      throw new HttpsError('failed-precondition', `${to!.invoiceNumber || 'That bill'} owes KES ${(owed / 100).toFixed(2)}, less than this KES ${(amount / 100).toFixed(2)} payment.`);
    }
    // M-Pesa: the receipt's bill list follows the money, unless the code still pays something else on the old bill.
    const reference = String(payment.reference || '').trim().toUpperCase();
    const claimRef = payment.method === 'mpesa' && reference
      ? db.collection('payment_receipt_claims').doc(deterministicId('mpesa-receipt', `${actor.tenantId}:${reference}`)) : null;
    const claimDoc = claimRef ? await tx.get(claimRef) : null;
    const fromLedger = claimDoc?.exists ? (await tx.get(db.collection('payments').where('saleId', '==', fromSaleId))).docs : [];

    const now = Timestamp.now();
    const marks = { movedAt: now, movedByStaffId: actor.staffId, moveReason: reason };
    const { result: oldResult, ...copy } = payment;
    tx.update(paymentRef, { status: 'moved', amountMinor: 0, originalAmountMinor: amount, movedToSaleId: toSaleId,
      movedToPaymentId: movedRef.id, ...marks, updatedAt: now,
      ...(oldResult ? { result: { ...oldResult, settledMinor: 0, movedToSaleId: toSaleId } } : {}) });
    tx.create(movedRef, { ...copy, id: movedRef.id, saleId: toSaleId, amountMinor: amount, status: 'completed',
      movedFromPaymentId: paymentId, movedFromSaleId: fromSaleId, ...marks, createdAt: now });
    // The wrong bill owes the amount again, as a receivable of its own.
    tx.create(reopenRef, { tenantId: actor.tenantId, branchId: from!.branchId ?? null, saleId: fromSaleId, customerId: from!.customerId ?? null,
      method: 'credit', amountMinor: amount, status: 'completed', source: 'payment_moved', movedPaymentId: paymentId, ...marks, createdAt: now });
    // The right bill: settled exactly as settleSale settles a receivable.
    let remaining = amount;
    for (const doc of toLedger) {
      const row = doc.data();
      if (String(row.method) !== 'credit' || row.settledAt || remaining <= 0) continue;
      const rowAmount = Number(row.amountMinor || 0);
      const applied = Math.min(rowAmount, remaining);
      remaining -= applied;
      tx.update(doc.ref, applied < rowAmount
        ? { amountMinor: rowAmount - applied, originalAmountMinor: row.originalAmountMinor || rowAmount, updatedAt: now }
        : { settledAt: now, settledByStaffId: actor.staffId, settledMethod: payment.method, settledReference: reference || null });
    }
    if (claimRef && claimDoc?.exists && claimDoc.data()?.tenantId === actor.tenantId) {
      const stillOnFrom = fromLedger.some(doc => doc.id !== paymentId && isMoney(doc.data())
        && String(doc.data().reference || '').toUpperCase() === reference);
      const targets = new Set<string>(claimDoc.data()?.targets || []);
      if (!stillOnFrom) targets.delete(`sale:${fromSaleId}`);
      targets.add(`sale:${toSaleId}`);
      tx.update(claimRef, { targets: [...targets], updatedAt: now });
    }
    tx.create(db.collection('audit_logs').doc(), { tenantId: actor.tenantId, branchId: from!.branchId ?? null, actorStaffId: actor.staffId,
      action: 'payment.moved', entityType: 'payment', entityId: paymentId,
      metadata: { amountMinor: amount, method: payment.method, reference: reference || null, reason,
        fromSaleId, fromInvoice: from!.invoiceNumber ?? null, toSaleId, toInvoice: to!.invoiceNumber ?? null, newPaymentId: movedRef.id },
      createdAt: now });
    return { fromSaleId, toSaleId, paymentId: movedRef.id, amountMinor: amount, toOutstandingMinor: owed - amount };
  });
  await Promise.all([refreshTableSessionForSale(out.fromSaleId), refreshTableSessionForSale(out.toSaleId)]);
  return out;
});
