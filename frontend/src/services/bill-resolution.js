/**
 * Bill Resolution: read-only diagnostics over records the Finance screen has
 * already loaded (sales, the payment ledger and M-Pesa STK attempts).
 *
 * Nothing here writes, settles, voids, queries M-Pesa or edits a balance. It
 * explains what the ledger says about a bill, and builds Receipt Centre input
 * only from money the ledger has actually married to an invoice.
 */
import { timestamp } from './financial-snapshot.js';
import { money as kes } from './receipt-document.js';
import { EVIDENCE_LABEL, ledgerEvidence, paymentMethodKey, paymentCode, allocationIdentity, paidStkAmounts, recordedCodeTotals, stkAmountCheck } from './payment-evidence.js';

export const BILL_STATES = {
  PAID_VERIFIED: 'PAID — VERIFIED',
  RECORDED_UNVERIFIED: 'RECORDED — UNVERIFIED',
  PENDING_VERIFICATION: 'PENDING VERIFICATION',
  FAILED: 'FAILED',
  PARTIALLY_PAID: 'PARTIALLY PAID',
  UNPAID: 'UNPAID',
  DUPLICATE_BILL: 'DUPLICATE BILL',
  NEEDS_REVIEW: 'NEEDS MANAGER REVIEW',
  VOIDED: 'VOIDED',
};
const METHOD_LABEL = { mpesa: 'M-Pesa', cash: 'Cash', card: 'Card', bank_transfer: 'Bank transfer', airtel: 'Airtel Money' };

/** Older than this, the screen may disagree with the ledger: refresh before issuing a document. */
export const DOCUMENT_MAX_AGE_MS = 10 * 60_000;

const upper = value => String(value ?? '').trim().toUpperCase();
const CREDIT = new Set(['CREDIT', 'PROFORMA']);
const DONE = new Set(['COMPLETED', 'PAID', 'SUCCESS']);
const STK_UNCONFIRMED = new Set(['AMBIGUOUS', 'VERIFICATION_PENDING']);
const STK_FAILED = new Set(['FAILED', 'CANCELLED', 'EXPIRED']);
const STK_STALE_MS = 3 * 60_000;
const DUPLICATE_WINDOW_MS = 30 * 60_000;
export const MAX_LINKED_INVOICES = 60;
const int = value => (Number.isSafeInteger(Number(value)) ? Number(value) : 0);
const iso = value => { const t = timestamp(value); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const tableKey = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/^table\s*/, '');
const naturalOrder = (a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

/** The six outcomes recordBillReview accepts. A review is a note; it never changes a bill's state. */
export const REVIEW_OUTCOMES = {
  confirmed_paid: 'Confirmed paid',
  confirmed_unpaid: 'Confirmed unpaid',
  duplicate_confirmed: 'Duplicate confirmed',
  not_duplicate: 'Not a duplicate',
  escalate_to_owner: 'Escalated to owner',
  customer_informed: 'Customer informed',
};

/** Same rule as the server: any run of nine or more digits keeps only its last three. */
export function maskDigits(text) {
  return String(text ?? '').replace(/\d(?:[\s-]?\d){8,}/g, run => `•••${run.replace(/\D/g, '').slice(-3)}`);
}

/** Reviews by bill id, newest first, from audit_logs rows. */
export function reviewsByBill(rows) {
  const map = new Map();
  for (const row of [...rows].sort((a, b) => (timestamp(b.createdAt) || 0) - (timestamp(a.createdAt) || 0))) {
    for (const id of row.entityIds || [row.entityId]) {
      if (!map.has(id)) map.set(id, []);
      map.get(id).push({ id: row.id, at: iso(row.createdAt), actorStaffId: row.actorStaffId, actorRole: row.actorRole,
        outcome: REVIEW_OUTCOMES[row.metadata?.outcome] || 'Unknown outcome', note: maskDigits(row.metadata?.note) });
    }
  }
  return map;
}

/** The Receipt Centre's method names: the shared ledger rule. */
export const receiptMethod = paymentMethodKey;

const reference = paymentCode;
// Kenyan numbers match on their last nine digits (07.., 2547.., +2547..); only the last three are ever shown.
const phoneKey = phone => String(phone || '').replace(/\D/g, '').slice(-9);

/**
 * Sales indexed by every prefix length an STK order reference is cut to, so a
 * prompt finds its bills in one lookup. Same associations as testing every
 * sale's uuid with startsWith, without rescanning the history per prompt.
 */
function prefixMatcher(uuids) {
  const byLength = new Map();
  return (ref) => {
    let index = byLength.get(ref.length);
    if (!index) {
      index = new Map();
      for (const [uuid, id] of uuids) {
        if (uuid.length < ref.length) continue;
        const prefix = uuid.slice(0, ref.length);
        if (!index.has(prefix)) index.set(prefix, []);
        index.get(prefix).push(id);
      }
      byLength.set(ref.length, index);
    }
    return index.get(ref) || [];
  };
}

/**
 * Every bill in the loaded records, diagnosed. `records` is what the loader
 * fetched: { sales, payments, attempts } in their Firestore shape.
 */
export function resolveBills({ tenantId, sales = [], payments = [], attempts = [], nowMs = Date.now() }) {
  const own = row => row && row.tenantId === tenantId;
  const saleList = sales.filter(own);
  const ledger = payments.filter(own);
  const stk = attempts.filter(own);
  const group = (rows, keyOf) => {
    const map = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  };
  const rowsBySale = group(ledger, row => row.saleId);
  const invoiceOf = new Map(saleList.map(s => [s.id, String(s.invoiceNumber || s.id)]));
  const isMoney = row => !CREDIT.has(upper(row.method)) && DONE.has(upper(row.status || 'completed'));
  // Safaricom's paid STK amounts by code, and what the ledger recorded for each code.
  const stkAmounts = paidStkAmounts(stk);
  const codeTotals = recordedCodeTotals(ledger);

  // One M-Pesa code on several rows is one payment only when every row carries
  // the same allocation. Otherwise it is a duplicate record: never summed, and
  // sent to a manager.
  const mpesaByCode = group(ledger.filter(row => isMoney(row) && receiptMethod(row.method) === 'mpesa' && reference(row)), reference);
  const keyOfRow = new Map();
  const ambiguousRows = new Map();
  for (const [code, rows] of mpesaByCode) {
    const identities = new Set(rows.map(allocationIdentity));
    if (identities.size === 1) {
      for (const row of rows) keyOfRow.set(row, `mpesa:${code}|${allocationIdentity(row)}`);
    } else {
      const invoices = [...new Set(rows.map(row => invoiceOf.get(row.saleId) || row.saleId))].sort(naturalOrder);
      for (const row of rows) ambiguousRows.set(row, `M-Pesa code ${code} is recorded as ${rows.length} separate payments (${invoices.join(', ')}) without a shared allocation: possible duplicate record`);
    }
  }
  const paymentKey = row => keyOfRow.get(row) || `payment:${row.id}`;
  // A shared allocation never holds more than the provider received.
  const overAllocated = new Set();
  for (const [key, rows] of group(ledger.filter(row => keyOfRow.has(row)), paymentKey)) {
    const limit = rows.map(row => row.receiptLimitMinor).find(v => v != null);
    if (limit != null && rows.reduce((t, row) => t + int(row.amountMinor), 0) > int(limit)) overAllocated.add(key);
  }

  // Which STK prompts were for which bill: the ids the server stamped, the
  // checkout key, or the till's sale uuid that the prompt's order reference
  // was cut from (truncated to 40 characters, so matched by prefix).
  const byStkKey = new Map(saleList.filter(s => s.checkoutStkKey).map(s => [s.checkoutStkKey, s.id]));
  const salesWithPrefix = prefixMatcher(saleList.map(s => [String(s.idempotencyKey || s.saleUuid || ''), s.id]).filter(([uuid]) => uuid.length >= 20));
  const attemptsBySale = new Map();
  for (const attempt of stk) {
    const ids = new Set([...(attempt.settlementSaleIds || []), ...(attempt.settledSaleIds || []), attempt.settledSaleId].filter(Boolean));
    if (byStkKey.has(attempt.idempotencyKey)) ids.add(byStkKey.get(attempt.idempotencyKey));
    const ref = String(attempt.orderReference || '');
    if (ref.length >= 20) for (const id of salesWithPrefix(ref)) ids.add(id);
    for (const id of ids) {
      if (!attemptsBySale.has(id)) attemptsBySale.set(id, []);
      attemptsBySale.get(id).push(attempt);
    }
  }

  const bills = saleList.map((sale) => {
    const rows = rowsBySale.get(sale.id) || [];
    const totalMinor = int(sale.totalMinor);
    const credit = rows.filter(row => CREDIT.has(upper(row.method)) && DONE.has(upper(row.status || 'completed')));
    const outstandingMinor = credit.filter(row => !row.settledAt).reduce((t, row) => t + int(row.amountMinor), 0);
    const paid = rows.filter(isMoney).map((row) => {
      const method = receiptMethod(row.method);
      // An STK result confirms a code only when its amount equals what was recorded for that code.
      const stkCheck = method === 'mpesa' ? stkAmountCheck(reference(row), codeTotals.get(row), stkAmounts) : 'none';
      const evidence = ledgerEvidence(row, stkCheck);
      return { id: row.id, key: paymentKey(row), reference: reference(row), method, evidence, verified: evidence !== 'recorded',
        amountMinor: int(row.amountMinor), paidAt: iso(row.paidAt || row.createdAt),
        limitMinor: row.receiptLimitMinor == null ? null : int(row.receiptLimitMinor), ambiguous: ambiguousRows.get(row) || '',
        stkCheck, recordedTotalMinor: codeTotals.get(row) ?? null, providerAmountMinor: stkCheck === 'none' ? null : stkAmounts.get(reference(row)) };
    });
    const conflicts = rows.filter(row => upper(row.status) === 'RECEIPT_CONFLICT');
    const prompts = (attemptsBySale.get(sale.id) || []).map(a => {
      const status = upper(a.status);
      const requested = timestamp(a.requestedAt || a.createdAt);
      return { id: a.id, status, amountMinor: int(a.amountMinor), receipt: upper(a.receipt), phoneKey: phoneKey(a.phone), phoneEnd: phoneKey(a.phone).slice(-3),
        requestedAt: iso(a.requestedAt || a.createdAt), completedAt: iso(a.completedAt),
        unconfirmed: STK_UNCONFIRMED.has(status) || (['PENDING', 'INITIATING'].includes(status) && nowMs - requested > STK_STALE_MS) };
    });
    const paidMinor = paid.reduce((t, p) => t + p.amountMinor, 0);
    const reasons = [];
    // Voiding zeroes the open balance on purpose; the sums are not a fault there.
    if (upper(sale.status) !== 'VOIDED') {
      if (conflicts.length) reasons.push(`Receipt code already recorded elsewhere: ${conflicts.map(reference).join(', ')}`);
      for (const text of new Set(paid.map(p => p.ambiguous).filter(Boolean))) reasons.push(text);
      for (const p of paid) if (overAllocated.has(p.key)) reasons.push(`M-Pesa code ${p.reference} is allocated to more than it paid`);
      // Both amounts, never one silently replacing the other.
      for (const p of paid) {
        if (p.stkCheck === 'mismatch') {
          reasons.push(`M-Pesa confirmed ${p.reference} at ${kes(p.providerAmountMinor)}, but ${kes(p.recordedTotalMinor)} is recorded against it: the provider-confirmed amount differs from the recorded amount`);
        }
      }
      if (paidMinor > totalMinor) reasons.push('More money is recorded against this bill than it totals');
      else if (paidMinor + outstandingMinor !== totalMinor) reasons.push('Paid and unpaid amounts do not add up to the bill total');
      const ledgerReceipts = new Set(paid.map(p => p.reference));
      for (const p of prompts) {
        if (p.status === 'PAID' && p.receipt && !ledgerReceipts.has(p.receipt) && outstandingMinor > 0) {
          reasons.push(`M-Pesa confirmed ${p.receipt} for this bill but it is not applied to the balance`);
        }
      }
    }
    return { id: sale.id, invoiceNumber: String(sale.invoiceNumber || sale.id), tableNumber: String(sale.tableNumber || ''),
      branchId: sale.branchId || '', lineIds: Array.isArray(sale.lineIds) ? sale.lineIds.map(String) : [], staffId: String(sale.staffId || ''), soldAt: iso(sale.soldAt || sale.createdAt),
      voided: upper(sale.status) === 'VOIDED', voidedAt: iso(sale.voidedAt), totalMinor, paidMinor, outstandingMinor, paid, credit, conflicts, prompts,
      reasons: [...new Set(reasons)], duplicates: [] };
  });

  // Same table, same server, same total, opened within half an hour: likely
  // one round rung twice. Flagged for a person to decide, never merged.
  const byTable = group(bills.filter(b => !b.voided && tableKey(b.tableNumber)), b => `${b.branchId}|${tableKey(b.tableNumber)}|${b.staffId}|${b.totalMinor}`);
  for (const list of byTable.values()) {
    if (list.length < 2) continue;
    for (const a of list) for (const b of list) {
      if (a !== b && Math.abs(timestamp(a.soldAt) - timestamp(b.soldAt)) <= DUPLICATE_WINDOW_MS) a.duplicates.push(b.invoiceNumber);
    }
  }

  for (const bill of bills) bill.state = stateOf(bill);
  return bills;
}

function stateOf(bill) {
  if (bill.voided) return 'VOIDED';
  if (bill.reasons.length) return 'NEEDS_REVIEW';
  if (bill.outstandingMinor > 0) {
    // Identical rounds are normal at a bar; a twin only harms the customer
    // while it is still open to be charged. Paid bills keep the note only.
    if (bill.duplicates.length) return 'DUPLICATE_BILL';
    if (bill.prompts.some(p => p.unconfirmed)) return 'PENDING_VERIFICATION';
    if (bill.paidMinor > 0) return 'PARTIALLY_PAID';
    if (bill.prompts.length && bill.prompts.every(p => STK_FAILED.has(p.status))) return 'FAILED';
    return 'UNPAID';
  }
  return bill.paid.every(p => p.verified) ? 'PAID_VERIFIED' : 'RECORDED_UNVERIFIED';
}

/** States a receipt reports as paid in full; anything else is a statement, a request or blocked. */
export const PAID_STATES = new Set(['PAID_VERIFIED', 'RECORDED_UNVERIFIED']);

/**
 * Bills matching an invoice number, receipt code, table or phone ending, and
 * opened inside `range` ({ fromMs, toMs }) when one is given. Either narrows on
 * its own. Newest first.
 */
export function searchBills(bills, query, limit = 50, range = {}) {
  const q = String(query || '').trim();
  const { fromMs = null, toMs = null } = range;
  if (!q && fromMs == null && toMs == null) return [];
  const qu = q.toUpperCase();
  const phone = /^\+?[\d\s]{9,}$/.test(q) ? phoneKey(q) : '';
  const table = tableKey(q);
  const inRange = (b) => {
    const t = timestamp(b.soldAt);
    return (fromMs == null || t >= fromMs) && (toMs == null || t <= toMs);
  };
  return bills.filter(b => inRange(b) && (!q || b.invoiceNumber.toUpperCase().includes(qu)
    || b.paid.some(p => p.reference === qu) || b.prompts.some(p => p.receipt === qu)
    || (table && tableKey(b.tableNumber) === table)
    || (phone.length === 9 && b.prompts.some(p => p.phoneKey === phone))))
    .sort((a, b) => (timestamp(b.soldAt) || 0) - (timestamp(a.soldAt) || 0))
    .slice(0, limit);
}

/** What happened to a bill, in order. Undated events go last rather than vanishing. */
export function billTimeline(bill) {
  const events = [{ at: bill.soldAt, text: `Bill ${bill.invoiceNumber} opened${bill.tableNumber ? ` on table ${bill.tableNumber}` : ''} for ${kes(bill.totalMinor)}` }];
  for (const row of bill.credit) {
    events.push({ at: iso(row.createdAt || row.paidAt), text: `Left unpaid on the bill: ${kes(int(row.amountMinor))}${row.originalAmountMinor ? ` (was ${kes(int(row.originalAmountMinor))})` : ''}` });
    if (row.settledAt) events.push({ at: iso(row.settledAt), text: `Unpaid balance cleared by ${receiptMethod(row.settledMethod) || 'payment'}${row.settledReference ? ` ${upper(row.settledReference)}` : ''}` });
  }
  for (const p of bill.paid) events.push({ at: p.paidAt, text: `${p.method} ${kes(p.amountMinor)} recorded${p.reference ? ` (${p.reference})` : ''} — ${EVIDENCE_LABEL[p.evidence]}` });
  for (const row of bill.conflicts) events.push({ at: iso(row.paidAt || row.createdAt), text: `Receipt ${reference(row)} was already used on another bill — not counted` });
  for (const p of bill.prompts) {
    events.push({ at: p.requestedAt, text: `M-Pesa prompt for ${kes(p.amountMinor)} sent${p.phoneEnd ? ` to a number ending ${p.phoneEnd}` : ''}` });
    const outcome = p.status === 'PAID' ? `PAID, receipt ${p.receipt || 'not given'}` : STK_FAILED.has(p.status) ? 'FAILED' : p.unconfirmed ? 'PENDING VERIFICATION' : 'awaiting customer';
    events.push({ at: p.completedAt, text: `M-Pesa result: ${outcome}`, pending: !p.completedAt });
  }
  if (bill.voided) events.push({ at: bill.voidedAt, text: 'Bill voided' });
  return events.filter(e => !e.pending || e.at).sort((a, b) => (timestamp(a.at) || Infinity) - (timestamp(b.at) || Infinity));
}

/**
 * Receipt Centre input for the chosen bills, or an Error saying why not.
 *
 * A receipt lists every payment on the chosen bills and every invoice those
 * payments touched, until nothing more is linked, so each payment reconciles
 * exactly to its allocations. A payment request is only for bills with no
 * money on them: it must never stand in for proof of payment.
 */
export function receiptInputFor(chosen, bills, { kind, business, issuedAt, group = '' }) {
  if (!chosen.length) throw new Error('Choose at least one bill.');
  const blocked = bill => {
    if (bill.state === 'VOIDED') return 'is voided';
    if (bill.state === 'NEEDS_REVIEW') return 'needs manager review';
    if (bill.state === 'DUPLICATE_BILL') return 'may be a duplicate bill and needs review';
    if (bill.state === 'PENDING_VERIFICATION') return 'has an M-Pesa payment still pending verification';
    return '';
  };
  for (const bill of chosen) {
    const why = blocked(bill);
    if (why) throw new Error(`${bill.invoiceNumber} ${why}. Resolve it before issuing a document.`);
  }
  const invoiceOf = bill => ({ invoiceNumber: bill.invoiceNumber, totalMinor: bill.totalMinor,
    description: [bill.tableNumber && `Table ${bill.tableNumber}`, bill.soldAt && new Date(bill.soldAt).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi' })].filter(Boolean).join(' · ') });

  if (kind === 'payment_request') {
    for (const bill of chosen) {
      if (bill.paidMinor > 0 || bill.outstandingMinor !== bill.totalMinor) {
        throw new Error(`${bill.invoiceNumber} already has money recorded. Issue a statement instead of a payment request.`);
      }
    }
    return { kind, business, issuedAt, invoices: chosen.map(invoiceOf), branchId: oneBranch(chosen, 'payment request') };
  }

  const byId = new Map(bills.map(b => [b.id, b]));
  const portionsByKey = new Map();
  for (const bill of bills) for (const p of bill.paid) {
    if (!portionsByKey.has(p.key)) portionsByKey.set(p.key, []);
    portionsByKey.get(p.key).push({ bill, p });
  }
  const included = new Map(chosen.map(b => [b.id, b]));
  const keys = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const bill of [...included.values()]) for (const p of bill.paid) {
      // Belt and braces: an ambiguous record already blocks its bill above.
      if (p.ambiguous) throw new Error(`${bill.invoiceNumber}: ${p.ambiguous}.`);
      if (keys.has(p.key)) continue;
      keys.add(p.key);
      grew = true;
      for (const portion of portionsByKey.get(p.key) || []) {
        if (included.has(portion.bill.id)) continue;
        const why = blocked(portion.bill);
        if (why) throw new Error(`Payment ${p.reference || METHOD_LABEL[p.method] || p.method} also paid ${portion.bill.invoiceNumber}, which ${why}.`);
        included.set(portion.bill.id, byId.get(portion.bill.id));
      }
    }
    if (included.size > MAX_LINKED_INVOICES) throw new Error(`These payments are linked to more than ${MAX_LINKED_INVOICES} bills. Choose fewer.`);
  }
  if (!keys.size) throw new Error('No money is recorded on these bills. Use a payment request instead.');
  const branchId = oneBranch([...included.values()], 'receipt');

  const payments = [...keys].map((key) => {
    const portions = portionsByKey.get(key);
    const first = portions[0].p;
    const allocations = new Map();
    for (const { bill, p } of portions) allocations.set(bill.invoiceNumber, (allocations.get(bill.invoiceNumber) || 0) + p.amountMinor);
    const amountMinor = portions.reduce((t, { p }) => t + p.amountMinor, 0);
    // The provider's total for this code. Money on it that no invoice holds yet
    // (an unspent receipt balance, or a gap) is never printed as paid or hidden.
    const limit = portions.map(({ p }) => p.limitMinor).find(v => v != null);
    if (limit != null && limit !== amountMinor) {
      const rest = limit > amountMinor ? ' The rest may have been refunded or not yet put on a bill: check Unclaimed M-Pesa, or ask a manager.' : '';
      throw new Error(`${first.reference}: the payment is ${kes(limit)} but only ${kes(amountMinor)} is allocated to invoices. A receipt must account for the whole payment.${rest}`);
    }
    const paidAt = portions.map(({ p }) => p.paidAt).filter(Boolean).sort()[0];
    return { reference: first.reference.slice(0, 40), method: first.method, amountMinor, paidAt: paidAt || undefined,
      verified: portions.every(({ p }) => p.verified),
      allocations: [...allocations].map(([invoiceNumber, amount]) => ({ invoiceNumber, amountMinor: amount })) };
  });
  const dates = [...included.values()].map(b => b.soldAt).filter(Boolean).sort();
  return { kind: 'receipt', business, issuedAt, group, invoices: [...included.values()].map(invoiceOf), payments: describePayments(payments),
    period: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : undefined,
    // Not printed: which bills to read item lines for, and whose branch heads the document.
    saleIds: [...included.keys()], branchId };
}

/** One document names one venue in its header: the bills' branch, or an Error when they span several. */
function oneBranch(bills, documentName) {
  const branches = new Set(bills.map(b => b.branchId).filter(Boolean));
  if (branches.size > 1) throw new Error(`These bills belong to different branches. Issue one ${documentName} per branch.`);
  return [...branches][0] || '';
}

/**
 * The receipts a selection needs: one per branch, each within the per-document
 * cap. Bills that share a payment always print together (receiptInputFor adds
 * them), so they are packed as one unit and never split across receipts.
 * `size` counts those linked bills too. A unit that alone spans branches or
 * exceeds the cap cannot be printed and is returned in `problems`; nothing
 * selected is dropped silently.
 */
export function receiptBatches(chosen, bills) {
  const parent = new Map();
  const find = (id) => {
    if (!parent.has(id)) parent.set(id, id);
    while (parent.get(id) !== id) { parent.set(id, parent.get(parent.get(id))); id = parent.get(id); }
    return id;
  };
  const firstBillOfKey = new Map();
  for (const bill of bills) for (const p of bill.paid) {
    if (firstBillOfKey.has(p.key)) parent.set(find(bill.id), find(firstBillOfKey.get(p.key)));
    else firstBillOfKey.set(p.key, bill.id);
  }
  const units = new Map();
  for (const bill of new Map(chosen.map(b => [b.id, b])).values()) {
    const root = find(bill.id);
    if (!units.has(root)) units.set(root, { chosen: [], members: [] });
    units.get(root).chosen.push(bill);
  }
  for (const bill of bills) units.get(find(bill.id))?.members.push(bill);
  const byBranch = new Map();
  const problems = [];
  for (const unit of units.values()) {
    if (!unit.members.length) unit.members = unit.chosen;
    const invoices = unit.chosen.map(b => b.invoiceNumber);
    const branches = new Set(unit.members.map(b => b.branchId).filter(Boolean));
    if (branches.size > 1) { problems.push({ invoices, why: 'shares a payment with bills on another branch' }); continue; }
    if (unit.members.length > MAX_LINKED_INVOICES) { problems.push({ invoices, why: `shares payments with ${unit.members.length} bills, more than one receipt can hold (${MAX_LINKED_INVOICES})` }); continue; }
    const branchId = [...branches][0] || '';
    if (!byBranch.has(branchId)) byBranch.set(branchId, []);
    byBranch.get(branchId).push(unit);
  }
  const first = unit => unit.chosen.map(b => b.soldAt || '').sort()[0];
  const batches = [];
  for (const [branchId, list] of byBranch) {
    let batch = null;
    for (const unit of list.sort((a, b) => first(a).localeCompare(first(b)))) {
      if (!batch || batch.size + unit.members.length > MAX_LINKED_INVOICES) batches.push(batch = { branchId, bills: [], size: 0 });
      batch.bills.push(...unit.chosen);
      batch.size += unit.members.length;
    }
  }
  return { batches, problems };
}

/**
 * The loaded bills an Orders link names ("INV-1,INV-2"), with every number
 * that is not loaded, or matches more than one bill, listed so a receipt is
 * never quietly partial. Repeats in the link count once.
 */
export function billsForInvoices(list, bills) {
  const wanted = [...new Set(String(list || '').split(',').map(ref => ref.trim().toUpperCase()).filter(Boolean))];
  const byNumber = new Map();
  for (const bill of bills) {
    const key = String(bill.invoiceNumber).toUpperCase();
    byNumber.set(key, [...(byNumber.get(key) || []), bill]);
  }
  return {
    bills: wanted.flatMap(n => (byNumber.get(n)?.length === 1 ? byNumber.get(n) : [])),
    missing: wanted.filter(n => !byNumber.has(n)),
    ambiguous: wanted.filter(n => byNumber.get(n)?.length > 1),
  };
}

/**
 * The item summary for the bills on a receipt, from the server's recorded
 * order lines: one row per product, with quantities and line totals summed in
 * integer cents. Returns `missing` (invoice numbers) when any bill's lines did
 * not all load; the caller then leaves the summary out rather than print part of it.
 */
export function itemSummary(bills, lines, tenantId) {
  // One copy of each line, by id, owned by this tenant and one of these sales.
  const bySale = new Map(bills.map(b => [b.id, new Map()]));
  for (const line of lines) if (line?.tenantId === tenantId && bySale.has(line.saleId)) bySale.get(line.saleId).set(String(line.id), line);
  const kept = [];
  const missing = bills.filter((b) => {
    const got = bySale.get(b.id);
    // A sale's lineIds is the authoritative list: a line not on it (removed, or a stray copy) is not on the bill.
    if (!b.lineIds.length) { kept.push(...got.values()); return !got.size; }
    const ids = new Set(b.lineIds);
    kept.push(...[...got.values()].filter(line => ids.has(String(line.id))));
    return ![...ids].every(id => got.has(id));
  }).map(b => b.invoiceNumber);
  const items = new Map();
  for (const line of kept) {
    const name = String(line.productName || line.sku || 'Item').trim().replace(/\s+/g, ' ') || 'Item';
    // By the name printed on the bill: Merge duplicates retires copies but old lines keep their ids,
    // so grouping by product id would list one product twice. Quantities and cents are summed exactly either way.
    const key = name.toLowerCase();
    const item = items.get(key) || { name, qty: 0, amountMinor: 0 };
    item.qty += Number(line.qty) || 0;
    item.amountMinor += int(line.lineTotalMinor);
    items.set(key, item);
  }
  return { items: [...items.values()].filter(i => i.qty > 0).sort((a, b) => naturalOrder(a.name, b.name)), missing };
}

/**
 * Customer-facing references: the provider code or the reference staff typed,
 * otherwise a plain description ("Cash payment"). Repeats are numbered in the
 * order they were paid. Never an internal document id.
 */
function describePayments(payments) {
  const ordered = [...payments].sort((a, b) => String(a.paidAt || '').localeCompare(String(b.paidAt || '')));
  for (const p of ordered) if (!p.reference) p.reference = `${METHOD_LABEL[p.method] || 'Other'} payment`;
  const counts = new Map();
  for (const p of ordered) counts.set(p.reference.toUpperCase(), (counts.get(p.reference.toUpperCase()) || 0) + 1);
  const seen = new Map();
  for (const p of ordered) {
    const key = p.reference.toUpperCase();
    if (counts.get(key) < 2) continue;
    seen.set(key, (seen.get(key) || 0) + 1);
    p.reference = `${p.reference.slice(0, 34)} (${seen.get(key)})`;
  }
  return ordered;
}

/**
 * Which records to show after a refresh. A failed or partial refresh never
 * replaces records that were complete: the last good copy stays, marked stale.
 */
export function keepRecords(shown, incoming) {
  if (!incoming) return { records: shown || null, refreshFailedAt: null };
  if (!incoming.complete && shown?.complete) return { records: shown, refreshFailedAt: incoming.loadedAt };
  return { records: incoming, refreshFailedAt: null };
}

/** Why a document cannot be issued from what is on screen, or '' when it can. */
export function documentProblem(records, { now = Date.now(), refreshFailedAt = null, format = t => new Date(t).toISOString() } = {}) {
  if (!records) return 'Records are still loading.';
  if (refreshFailedAt) return `The last refresh (${format(refreshFailedAt)}) failed. Showing records loaded ${format(records.loadedAt)}; documents are blocked until a refresh succeeds.`;
  if (!records.complete) return 'Offline or incomplete records: diagnostics only. Documents need a full refresh from the server by an owner or manager.';
  if (now - records.loadedAt > DOCUMENT_MAX_AGE_MS) return 'Records are more than 10 minutes old. Refresh records before issuing a document.';
  return '';
}
