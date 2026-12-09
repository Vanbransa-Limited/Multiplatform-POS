/**
 * What the ledger proves about a payment, in one place for every screen and
 * document: Financials, the M-Pesa viewer, Bill Resolution and receipts.
 *
 *   confirmed - a mobile-money provider confirmed it
 *   cash      - counted into the till
 *   recorded  - a member of staff says it arrived; nobody else has confirmed it
 *
 * Display only. Totals, allocations and settlement never read this.
 */

export const EVIDENCE_LABEL = { confirmed: 'CONFIRMED', cash: 'RECEIVED (CASH)', recorded: 'RECORDED — UNVERIFIED' };

// Only a mobile-money provider can confirm a payment. A card slip or bank
// reference typed at the till is the cashier's word, however it is flagged.
const PROVIDER_METHODS = new Set(['mpesa', 'airtel']);
const upper = value => String(value ?? '').trim().toUpperCase();

/** One name per method, from the ledger's free-form ones ("MPESA", "M-Pesa", "bank_transfer"...). */
export function paymentMethodKey(method) {
  const m = upper(method).replace(/[^A-Z]/g, '');
  if (m.includes('MPESA')) return 'mpesa';
  if (m.includes('AIRTEL')) return 'airtel';
  if (m.includes('BANK')) return 'bank_transfer';
  if (m === 'CASH') return 'cash';
  if (m.includes('CARD')) return 'card';
  return m.toLowerCase();
}

/** Evidence from an explicit verified answer. Anything but `true` is the staff's word. */
export function paymentEvidence(method, verified) {
  if (verified !== true) return 'recorded';
  if (method === 'cash') return 'cash';
  return PROVIDER_METHODS.has(method) ? 'confirmed' : 'recorded';
}

/**
 * Evidence for a server ledger row ({ method, verified, providerTransactionId, reference }).
 *
 * M-Pesa needs provider proof: the server's verified flag (written only with
 * proof), the provider transaction id copied from a confirmed intent, or a
 * paid STK result for the same code in `confirmedCodes`. An explicit false is
 * only overturned by that STK result. Cash carries no flag on the server, so
 * only an explicit false makes it the cashier's word. Card, bank and Airtel
 * never become confirmed because a flag is missing.
 */
export function ledgerEvidence(row, confirmedCodes = new Set()) {
  const method = paymentMethodKey(row?.method);
  if (method === 'mpesa') {
    const code = upper(row.providerTransactionId || row.reference);
    const proven = (code && confirmedCodes.has(code))
      || (row.verified !== false && (row.verified === true || Boolean(String(row.providerTransactionId ?? '').trim())));
    return proven ? 'confirmed' : 'recorded';
  }
  if (method === 'cash') return paymentEvidence('cash', row.verified !== false && row.verified !== 0);
  return paymentEvidence(method, row.verified === true);
}

/** Several portions of one payment are only as proven as the weakest of them. */
export function combinedEvidence(a, b) {
  return a === b ? a : 'recorded';
}
