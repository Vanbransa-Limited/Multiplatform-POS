/**
 * One M-Pesa receipt check for Till and Orders.
 *
 * A receipt is a balance, not a one-off payment: the first use records the total
 * on the customer's message, and later bills spend what is left by code alone.
 * The server stays the authority. This only previews its read-only lookup so the
 * cashier is asked for an amount when a receipt is new, sees what an existing one
 * has left, and cannot submit a receipt that is already fully used.
 */
import { manualReceipt } from './manual-receipt.js';

export const RECEIPT_CODE = /^[A-Z0-9]{10}$/;
export const normalizeReceiptCode = (value) => String(value ?? '').trim().toUpperCase();
export const kes = (minor) => `KES ${(Number(minor || 0) / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Lookup failures that a retry can fix; anything else is the server refusing the code. */
const transient = (error) => !String(error?.code || '').startsWith('functions/')
  || ['functions/deadline-exceeded', 'functions/unavailable', 'functions/internal'].includes(error.code);

/** "This receipt has already been fully used. KES 700.00 was allocated to INV-…. There is no remaining balance to apply." */
export function exhaustedMessage(result) {
  const rows = result.allocations || [], more = Number(result.moreAllocations || 0);
  let where = '';
  if (rows.length === 1 && rows[0].amountMinor && !more) where = ` ${kes(rows[0].amountMinor)} was allocated to ${rows[0].bill}.`;
  else if (rows.length) {
    const parts = rows.map((row) => (row.amountMinor ? `${row.bill} (${kes(row.amountMinor)})` : row.bill));
    if (more > 0) parts.push(`${more} more bill${more === 1 ? '' : 's'}`);
    where = ` It was used on ${parts.join(', ')}.`;
  }
  return `This M-Pesa receipt has already been fully used.${where} There is no remaining balance to apply.`;
}

/** What the screen should do with a lookup result and the bill currently being paid. */
export function receiptView(result, dueMinor) {
  if (result?.status === 'new') return { status: 'new', needsAmount: true, canSubmit: true };
  const availableMinor = Math.max(0, Number(result?.availableMinor || 0));
  if (result?.status === 'exhausted' || availableMinor <= 0) {
    return { status: 'exhausted', needsAmount: false, canSubmit: false, message: exhaustedMessage(result || {}) };
  }
  const applyMinor = Math.min(Math.max(0, Number(dueMinor || 0)), availableMinor);
  return { status: 'available', needsAmount: false, canSubmit: applyMinor > 0, applyMinor, availableMinor,
    leftAfterMinor: availableMinor - applyMinor };
}

export function receiptSummaryHtml(result, view, { dueMinor, invoice } = {}) {
  const row = (label, value, strong = false) => `<div class="receipt-row"><span>${esc(label)}</span>${strong ? `<strong>${esc(value)}</strong>` : `<span>${esc(value)}</span>`}</div>`;
  const history = (result.allocations || []).map((line) => `<li>${esc(line.bill)}${line.amountMinor ? `: ${esc(kes(line.amountMinor))}` : ''}</li>`).join('')
    + (result.moreAllocations > 0 ? `<li>${esc(`${result.moreAllocations} more bill${result.moreAllocations === 1 ? '' : 's'}`)}</li>` : '');
  const status = { available: 'Partly used', exhausted: 'Fully used' }[view.status] || 'Recorded';
  return `<div class="receipt-summary receipt-summary--${esc(view.status)}">
    <div class="receipt-summary-head"><span>M-Pesa receipt ${esc(result.reference)}</span><span class="receipt-status">${esc(status)}</span></div>
    ${row(result.verified ? 'Received' : 'Original receipt', kes(result.receivedMinor))}
    ${row('Already used', kes(result.allocatedMinor))}
    ${row('Available', kes(view.status === 'exhausted' ? 0 : view.availableMinor), true)}
    ${history ? `<div class="receipt-history"><span>Used on</span><ul>${history}</ul></div>` : ''}
    ${view.status === 'available'
    ? `${row(invoice ? `${invoice} outstanding` : 'This bill outstanding', kes(dueMinor))}${row('Will be applied', kes(view.applyMinor), true)}${view.leftAfterMinor > 0 ? `<p class="receipt-note">${esc(kes(view.leftAfterMinor))} stays on the receipt for another bill.</p>` : ''}`
    : `<p class="receipt-note">${esc(view.message)}</p>`}
  </div>`;
}

/**
 * Binds the check to a code field. Elements are plain DOM nodes; `lookup` is the
 * read-only server preview. Results for a code the cashier has since changed are dropped.
 */
export function createReceiptCheck({ lookup, branchId, dueMinor = () => 0, invoice = () => '', active = () => true, codeInput, amountWrap, amountInput, panel, onChange, debounceMs = 350 }) {
  let state = { status: 'idle' }, seq = 0, timer = null, pending = null;
  const set = (next) => { state = next; render(); onChange?.(state); };

  function render() {
    // A field shared with other tenders (a bank reference) is not an M-Pesa code.
    if (amountWrap) amountWrap.classList.toggle('hidden', !active() || !['idle', 'new', 'unreachable'].includes(state.status));
    if (!panel) return;
    panel.classList.toggle('hidden', !active() || state.status === 'idle');
    if (state.status === 'checking') panel.innerHTML = '<p class="receipt-note">Checking this M-Pesa code…</p>';
    else if (state.status === 'new') panel.innerHTML = '<p class="receipt-note">New receipt. Enter the amount shown on the customer’s M-Pesa message.</p>';
    else if (state.status === 'unreachable') panel.innerHTML = `<p class="receipt-note">${esc(state.message)}</p><button type="button" class="receipt-retry" data-receipt-retry>Check again</button>`;
    else if (state.status === 'refused') panel.innerHTML = `<p class="receipt-note receipt-note--error">${esc(state.message)}</p>`;
    else if (state.result) panel.innerHTML = receiptSummaryHtml(state.result, receiptView(state.result, dueMinor()), { dueMinor: dueMinor(), invoice: invoice() });
  }

  function check() {
    clearTimeout(timer);
    const reference = normalizeReceiptCode(codeInput.value);
    if (!active() || !RECEIPT_CODE.test(reference)) {
      seq++; pending = null;
      // Always redraw: switching to M-Pesa with no code yet must reveal the amount field.
      if (state.status !== 'idle') set({ status: 'idle' }); else render();
      return Promise.resolve(state);
    }
    const mine = ++seq;
    set({ status: 'checking', reference });
    pending = Promise.resolve().then(() => lookup({ reference, branchId: branchId() })).then((result) => {
      if (mine !== seq) return state;
      const view = receiptView(result, dueMinor());
      set({ status: view.status, reference, result });
      return state;
    }, (error) => {
      if (mine !== seq) return state;
      set(transient(error)
        ? { status: 'unreachable', reference, message: `${error?.message || 'The receipt could not be checked.'} You can also enter the amount on the message and record the payment; the server checks it again.` }
        : { status: 'refused', reference, message: error?.message || 'This M-Pesa code cannot be used here.' });
      return state;
    });
    return pending;
  }

  codeInput.addEventListener('input', () => {
    clearTimeout(timer);
    if (!active()) return;
    // Never leave a previous code's balance on screen while the new one is typed.
    if (state.status !== 'idle' && normalizeReceiptCode(codeInput.value) !== state.reference) { seq++; set({ status: 'idle' }); }
    timer = setTimeout(() => { void check(); }, debounceMs);
  });
  panel?.addEventListener('click', (event) => { if (event.target.closest?.('[data-receipt-retry]')) void check(); });
  render();

  return {
    state: () => state,
    canSubmit: () => !active() || !['checking', 'refused', 'exhausted'].includes(state.status)
      && !(state.status === 'available' && !receiptView(state.result, dueMinor()).canSubmit),
    refresh: () => check(),
    render,
    reset() { clearTimeout(timer); seq++; pending = null; codeInput.value = ''; if (amountInput) amountInput.value = ''; set({ status: 'idle' }); },
    /** What to send for this code, after the check has settled. Throws a cashier-facing message when it cannot be used. */
    async submission(amountText = amountInput?.value) {
      const reference = normalizeReceiptCode(codeInput.value);
      if (state.reference !== reference || state.status === 'idle') await check();
      else if (state.status === 'checking' && pending) await pending;
      if (state.status === 'exhausted') throw new Error(receiptView(state.result, dueMinor()).message);
      if (state.status === 'refused') throw new Error(state.message);
      // The server already holds this receipt's total; typing it again could only disagree.
      if (state.status === 'available') return { reference };
      return manualReceipt(reference, amountText);
    },
  };
}
