import { createHash } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import type { DocumentData } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { FUNCTION_REGION } from '../../config/runtime';
import { db } from '../../lib/firebase';
import { deterministicId } from '../../shared/identifiers';
import { asRecord, documentId, optionalText } from '../../shared/validation';

export const REVIEW_OUTCOMES = new Set(['confirmed_paid', 'confirmed_unpaid', 'duplicate_confirmed', 'not_duplicate',
  'escalate_to_owner', 'customer_informed']);
const REVIEWER_ROLES = new Set(['owner', 'manager']);
const MAX_BILLS = 20;
const MAX_NOTE = 500;

/** Phone and account numbers never reach the audit log: any run of nine or more digits keeps its last three. */
export function maskDigits(text: string): string {
  return text.replace(/\d(?:[\s-]?\d){8,}/g, (run) => `•••${run.replace(/\D/g, '').slice(-3)}`);
}

export interface ReviewInput { requestId: string; saleIds: string[]; outcome: string; note: string }

/** Pure input rules, testable without Firestore. */
export function parseReviewInput(data: unknown): ReviewInput {
  const input = asRecord(data);
  const requestId = documentId(input.requestId, 'requestId');
  if (requestId.length < 16) throw new HttpsError('invalid-argument', 'requestId must be at least 16 characters.');
  if (!Array.isArray(input.saleIds) || input.saleIds.length < 1 || input.saleIds.length > MAX_BILLS) {
    throw new HttpsError('invalid-argument', `Choose between 1 and ${MAX_BILLS} bills.`);
  }
  const saleIds = input.saleIds.map((id) => documentId(id, 'saleIds'));
  if (new Set(saleIds).size !== saleIds.length) throw new HttpsError('invalid-argument', 'A bill is listed twice.');
  const outcome = String(input.outcome ?? '');
  if (!REVIEW_OUTCOMES.has(outcome)) throw new HttpsError('invalid-argument', 'Choose one of the review outcomes.');
  const note = maskDigits(optionalText(input.note, 'note', MAX_NOTE) ?? '');
  return { requestId, saleIds: [...saleIds].sort(), outcome, note };
}

const fingerprint = (input: ReviewInput, staffId: string) =>
  createHash('sha256').update(JSON.stringify([staffId, input.saleIds, input.outcome, input.note])).digest('hex');

/** What the ledger said about each bill at review time, read here and never taken from the client. */
function ledgerSnapshot(sale: DocumentData, saleId: string, payments: DocumentData[]) {
  const done = (p: DocumentData) => ['completed', 'paid', 'success'].includes(String(p.status ?? 'completed').toLowerCase());
  const credit = (p: DocumentData) => ['credit', 'proforma'].includes(String(p.method).toLowerCase());
  return {
    saleId, invoiceNumber: String(sale.invoiceNumber ?? saleId), status: String(sale.status ?? ''),
    totalMinor: Number(sale.totalMinor ?? 0),
    paidMinor: payments.filter((p) => done(p) && !credit(p)).reduce((t, p) => t + Number(p.amountMinor ?? 0), 0),
    outstandingMinor: payments.filter((p) => done(p) && credit(p) && !p.settledAt).reduce((t, p) => t + Number(p.amountMinor ?? 0), 0),
    payments: payments.slice(0, 50).map((p) => ({ method: String(p.method ?? ''), amountMinor: Number(p.amountMinor ?? 0),
      reference: p.providerTransactionId || p.reference || null, status: String(p.status ?? 'completed'),
      // The ledger's own flag as stored (null when absent), never inferred: a card row is not "verified".
      verified: typeof p.verified === 'boolean' ? p.verified : null, settled: Boolean(p.settledAt) })),
  };
}

/**
 * A manager's or owner's note on one or more bills, kept in audit_logs.
 *
 * It annotates; it never decides. The only write is one new audit row: sales,
 * payments, receipt claims, M-Pesa attempts and balances are read, never changed,
 * so "confirmed paid" can never make a bill paid. Corrections stay in the
 * existing owner tools (correctReceiptTotal, settleSale, voidSale).
 */
export const recordBillReview = onCall({ region: FUNCTION_REGION }, async (request) => {
  const token = request.auth?.token;
  if (!request.auth?.uid || !token?.tenant_id || !token.staff_id || !REVIEWER_ROLES.has(String(token.staff_role))) {
    throw new HttpsError('permission-denied', 'Only an owner or manager can record a bill review.');
  }
  const tenantId = String(token.tenant_id), staffId = String(token.staff_id);
  const input = parseReviewInput(request.data);
  const reviewRef = db.collection('audit_logs').doc(deterministicId('bill-review', `${tenantId}:${input.requestId}`));
  const print = fingerprint(input, staffId);

  return db.runTransaction(async (tx) => {
    const [tenantDoc, staffDoc, reviewDoc, ...saleDocs] = await tx.getAll(
      db.collection('tenants').doc(tenantId), db.collection('staff').doc(staffId), reviewRef,
      ...input.saleIds.map((id) => db.collection('sales').doc(id)));
    const staff = staffDoc.data();
    // The token can be up to an hour old; the staff record is today's truth.
    if (!tenantDoc.exists || tenantDoc.data()?.status !== 'active'
      || !staffDoc.exists || staff?.tenantId !== tenantId || staff?.status !== 'active'
      || !REVIEWER_ROLES.has(String(staff?.role))
      || (typeof staff?.authUid === 'string' && staff.authUid !== request.auth!.uid)) {
      throw new HttpsError('permission-denied', 'Only an active owner or manager of this business can record a bill review.');
    }
    if (reviewDoc.exists) {
      const existing = reviewDoc.data()!;
      // A retry of the same review returns it; anything else under that id is refused, never overwritten.
      if (existing.tenantId === tenantId && existing.metadata?.requestFingerprint === print) {
        return { reviewId: reviewRef.id, replayed: true, outcome: input.outcome };
      }
      throw new HttpsError('already-exists', 'That request ID was already used for a different review.');
    }
    // Another business's bill reads exactly like a missing one.
    if (saleDocs.some((doc) => !doc.exists || doc.data()?.tenantId !== tenantId)) {
      throw new HttpsError('not-found', 'One or more bills were not found in this business.');
    }
    const payments = await tx.get(db.collection('payments').where('tenantId', '==', tenantId).where('saleId', 'in', input.saleIds));
    const bySale = new Map<string, DocumentData[]>();
    for (const doc of payments.docs) bySale.set(doc.data().saleId, [...(bySale.get(doc.data().saleId) ?? []), doc.data()]);
    const bills = saleDocs.map((doc) => ledgerSnapshot(doc.data()!, doc.id, bySale.get(doc.id) ?? []));
    const branches = new Set(saleDocs.map((doc) => doc.data()?.branchId ?? null));
    const now = Timestamp.now();
    tx.create(reviewRef, { tenantId, branchId: branches.size === 1 ? [...branches][0] : null,
      actorStaffId: staffId, actorRole: String(staff!.role), action: 'bill.reviewed',
      entityType: 'sale', entityId: input.saleIds[0], entityIds: input.saleIds,
      metadata: { outcome: input.outcome, note: input.note, requestFingerprint: print, bills },
      createdAt: now });
    return { reviewId: reviewRef.id, replayed: false, outcome: input.outcome };
  });
});
