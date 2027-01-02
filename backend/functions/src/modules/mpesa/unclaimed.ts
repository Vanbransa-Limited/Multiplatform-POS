import { Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { onCall } from 'firebase-functions/v2/https';
import { FUNCTION_REGION } from '../../config/runtime';
import { db } from '../../lib/firebase';
import { deterministicId } from '../../shared/identifiers';
import { asRecord } from '../../shared/validation';
import { assertLiveManager, correctionToken } from '../sales/corrections';

const LIVE = new Set(['completed', 'paid', 'success']);
const DEFAULT_DAYS = 14;
const MAX_DAYS = 60;

export type UnclaimedRow = { code: string; amountMinor: number; usedMinor: number; leftMinor: number; receivedAt: string; payer: string };

const millis = (value: unknown) => (value && typeof (value as { toMillis?: unknown }).toMillis === 'function'
  ? (value as { toMillis: () => number }).toMillis() : Date.parse(String(value ?? '')) || 0);

/** Only the last three digits: enough to tell two payers apart, not to call them. */
export const maskPayer = (msisdn: unknown) => {
  const digits = String(msisdn ?? '').replace(/\D/g, '');
  return digits.length >= 9 ? `•••${digits.slice(-3)}` : '';
};

/**
 * Money Safaricom confirmed into the till that no bill has used up, newest first.
 * Pure: `used` maps a code to what bills have spent from it (claim or ledger).
 */
export function unclaimedRows(events: DocumentData[], used: Map<string, number>, sinceMs: number): UnclaimedRow[] {
  const rows: UnclaimedRow[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    const code = String(event.providerTransactionId || '').toUpperCase();
    const amountMinor = Number(event.payload?.amountMinor) || 0;
    const at = millis(event.receivedAt);
    if (!code || seen.has(code) || amountMinor <= 0 || at < sinceMs || event.disposition === 'quarantined') continue;
    seen.add(code);
    const usedMinor = Math.min(amountMinor, used.get(code) || 0);
    if (usedMinor >= amountMinor) continue;
    rows.push({ code, amountMinor, usedMinor, leftMinor: amountMinor - usedMinor, receivedAt: new Date(at).toISOString(), payer: maskPayer(event.payload?.msisdn) });
  }
  return rows.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

/**
 * Owner/manager: M-Pesa payments that arrived but are not (fully) on a bill.
 * Read-only. Attaching one to a bill goes through the normal Pay now flow.
 */
export const listUnclaimedMpesa = onCall({ region: FUNCTION_REGION, timeoutSeconds: 30 }, async (request) => {
  const actor = correctionToken(request, 'see unclaimed M-Pesa payments');
  const days = Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(asRecord(request.data ?? {}).days) || DEFAULT_DAYS)));
  const sinceMs = Date.now() - days * 86_400_000;
  const sinceTs = Timestamp.fromMillis(sinceMs);
  return db.runTransaction(async (tx) => {
    await assertLiveManager(tx, actor);
    let eventSnap;
    try {
      eventSnap = await tx.get(db.collection('mpesa_c2b_events')
        .where('tenantId', '==', actor.tenantId)
        .where('phase', '==', 'confirmation')
        .where('receivedAt', '>=', sinceTs)
        .orderBy('receivedAt', 'desc')
        .limit(500));
    } catch {
      // Fallback while composite index (tenantId, phase, receivedAt DESC) is building.
      eventSnap = await tx.get(db.collection('mpesa_c2b_events')
        .where('tenantId', '==', actor.tenantId)
        .where('phase', '==', 'confirmation')
        .limit(500));
    }
    const events = eventSnap.docs.map((doc) => doc.data());
    const codes = [...new Set(events.filter((e) => millis(e.receivedAt) >= sinceMs)
      .map((e) => String(e.providerTransactionId || '').toUpperCase()).filter(Boolean))];
    const used = new Map<string, number>();
    if (codes.length) {
      const claims = await tx.getAll(...codes.map((code) => db.collection('payment_receipt_claims')
        .doc(deterministicId('mpesa-receipt', `${actor.tenantId}:${code}`))));
      claims.forEach((claim, i) => { if (claim.exists) used.set(codes[i], Number(claim.data()?.allocatedMinor) || 0); });
      // Receipts recorded before claims existed are only in the ledger.
      const legacy = codes.filter((code) => !used.has(code));
      for (let i = 0; i < legacy.length; i += 30) {
        const rows = await tx.get(db.collection('payments').where('reference', 'in', legacy.slice(i, i + 30)));
        for (const doc of rows.docs) {
          const row = doc.data();
          if (row.tenantId !== actor.tenantId || String(row.method).toLowerCase() !== 'mpesa' || !LIVE.has(String(row.status || 'completed').toLowerCase())) continue;
          const code = String(row.reference).toUpperCase();
          used.set(code, (used.get(code) || 0) + (Number(row.amountMinor) || 0));
        }
      }
    }
    return { days, rows: unclaimedRows(events, used, sinceMs) };
  }, { readOnly: true });
});
