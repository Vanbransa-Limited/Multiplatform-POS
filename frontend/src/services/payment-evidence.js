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

const CREDIT = new Set(['CREDIT', 'PROFORMA']);
const DONE = new Set(['COMPLETED', 'PAID', 'SUCCESS']);

/** The M-Pesa code a ledger row names, upper-cased; '' when it has none. */
export const paymentCode = row => upper(row?.providerTransactionId || row?.reference);

/** A ledger row that counts as money received (not a receivable, not voided, moved or in conflict). */
export const isReceivedMoney = row => !CREDIT.has(upper(row?.method)) && DONE.has(upper(row?.status || 'completed'));

/**
 * Which money a ledger row is a portion of. The server gives each M-Pesa code
 * one allocation for its whole life and stamps it on settlement rows; a
 * checkout row is not stamped, and its allocation is its own sale
 * ("sale:<saleId>", as createSale names it). Rows share money only when they
 * share that identity.
 */
export const allocationIdentity = row => (row.receiptAllocationId ? String(row.receiptAllocationId) : `sale:${row.saleId}`);

/**
 * Safaricom's PAID STK results by code: the amount in cents, or null when the
 * results for a code disagree or carry no whole positive amount.
 */
export function paidStkAmounts(attempts = []) {
  const amounts = new Map();
  for (const attempt of attempts) {
    if (upper(attempt?.status) !== 'PAID' || !attempt.receipt) continue;
    const code = upper(attempt.receipt);
    const amount = Number.isSafeInteger(attempt.amountMinor) && attempt.amountMinor > 0 ? attempt.amountMinor : null;
    amounts.set(code, amounts.has(code) && amounts.get(code) !== amount ? null : amount);
  }
  return amounts;
}

/**
 * What the ledger recorded for each M-Pesa code, per row: the claim's limit
 * when the server stamped one, otherwise the sum of the rows sharing the
 * code's allocation. null when the code is recorded as separate payments
 * (no shared allocation), because then no single recorded total exists.
 */
export function recordedCodeTotals(rows = []) {
  const byCode = new Map();
  for (const row of rows) {
    if (!isReceivedMoney(row) || paymentMethodKey(row.method) !== 'mpesa' || !paymentCode(row)) continue;
    const code = paymentCode(row);
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(row);
  }
  const whole = value => (Number.isSafeInteger(Number(value)) ? Number(value) : null);
  const totals = new Map();
  for (const group of byCode.values()) {
    const shared = new Set(group.map(allocationIdentity)).size === 1;
    const limit = group.map(row => row.receiptLimitMinor).find(value => value != null);
    const total = !shared ? null
      : limit != null ? whole(limit)
        : group.reduce((sum, row) => (sum === null || whole(row.amountMinor) === null ? null : sum + whole(row.amountMinor)), 0);
    for (const row of group) totals.set(row, total);
  }
  return totals;
}

/**
 * Does Safaricom's STK result for a code agree with what was recorded for it?
 *   none     - no paid STK result for the code
 *   unknown  - a paid result without a usable amount, or no single recorded total
 *   match    - the amounts are exactly equal, in cents
 *   mismatch - the provider confirmed a different amount
 */
export function stkAmountCheck(code, recordedTotalMinor, paidAmounts = new Map()) {
  if (!code || !paidAmounts.has(code)) return 'none';
  const provider = paidAmounts.get(code);
  if (provider == null || !Number.isSafeInteger(recordedTotalMinor)) return 'unknown';
  return provider === recordedTotalMinor ? 'match' : 'mismatch';
}

/**
 * Evidence for a server ledger row ({ method, verified, providerTransactionId, reference }).
 *
 * M-Pesa needs provider proof: the server's verified flag (written only with
 * proof), the provider transaction id copied from a confirmed intent, or a
 * paid STK result for the same code whose amount exactly matches what was
 * recorded for it (stkCheck === 'match'). An explicit false is only
 * overturned by that matching result; a different amount never confirms.
 * Cash carries no flag on the server, so only an explicit false makes it the
 * cashier's word. Card, bank and Airtel never become confirmed because a flag
 * is missing.
 */
export function ledgerEvidence(row, stkCheck = 'none') {
  const method = paymentMethodKey(row?.method);
  if (method === 'mpesa') {
    const proven = stkCheck === 'match'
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

/** Device payment rows ({ method, amount in KES }) as cents. */
const deviceMinor = row => Math.round((Number(row.amount) || 0) * 100);
// A payment moved to another bill stays behind at 0 (movePayment): a record, not money.
const deviceMoney = rows => rows.filter(row => isReceivedMoney(row) && deviceMinor(row) > 0);
// The till books credit and proforma sales COMPLETED; an unsettled receivable means nothing was paid.
const recordedOnly = (rows, paid) => paid && !rows.some(row => CREDIT.has(upper(row.method)) && !row.settled_at);

/**
 * The status an invoice prints, from the device's payment rows for its sales
 * ({ method, amount in KES, verified 1 | 0 | null }). Only received rows count
 * as money; a sale marked paid with none on this device is never "confirmed".
 */
export function invoicePaymentStatus(totalMinor, rows = [], { paid = false, voided = false } = {}) {
  const money = deviceMoney(rows);
  const sum = list => list.reduce((total, row) => total + deviceMinor(row), 0);
  // Same rule as the device's Financials view: 1 is proof, 0 the staff's word, null unknown.
  const proof = row => ledgerEvidence({ method: row.method, verified: row.verified === 1 || row.verified === true ? true : row.verified === 0 || row.verified === false ? false : undefined });
  const receivedMinor = sum(money);
  const unverifiedMinor = sum(money.filter(row => proof(row) === 'recorded'));
  const outstandingMinor = Math.max(0, totalMinor - receivedMinor);
  const recorded = recordedOnly(rows, paid);
  const label = voided ? 'VOIDED'
    : !money.length ? (recorded ? EVIDENCE_LABEL.recorded : 'UNPAID')
      : outstandingMinor > 0 ? 'PARTIALLY PAID'
        : unverifiedMinor > 0 ? EVIDENCE_LABEL.recorded : 'PAID & CONFIRMED';
  return { label, receivedMinor, outstandingMinor: money.length ? outstandingMinor : (recorded ? 0 : totalMinor), unverifiedMinor };
}

/**
 * The Payment Mode and Ref an invoice prints beside its status, from the same
 * money rows: a moved-away code is never shown as proof of payment, and no
 * method is invented when this device has not received the rows yet.
 */
export function invoicePaymentDetails(rows = [], { paid = false, voided = false } = {}) {
  const unique = list => [...new Set(list.filter(Boolean))].join(', ');
  const money = deviceMoney(rows);
  const mode = unique(money.map(row => row.method))
    || (voided ? '—' : recordedOnly(rows, paid) ? 'Details not synced to this device'
      : unique(rows.filter(row => CREDIT.has(upper(row.method))).map(row => row.method)) || 'UNPAID');
  return { mode, references: unique(money.map(row => row.reference)) };
}
