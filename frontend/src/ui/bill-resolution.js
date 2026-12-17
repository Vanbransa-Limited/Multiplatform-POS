import { escapeHtml as e } from '../services/print-receipt.js';
import { money, buildReceipt, renderReceiptDocument } from '../services/receipt-document.js';
import { actionsMenuHtml, billCorrectionItems, bindActionMenus, openMoveSheet, openRefundSheet, openSheet, ICONS } from './bill-corrections.js';
import { resolveBills, searchBills, billTimeline, receiptInputFor, itemSummary, reviewsByBill, keepRecords, documentProblem, receiptBatches, billsForInvoices, BILL_STATES, REVIEW_OUTCOMES, PAID_STATES, MAX_LINKED_INVOICES as MAX_RECEIPT_BILLS } from '../services/bill-resolution.js';
import { quickFinancialPeriod, tradingRange } from '../services/financial-period.js';
import { createPeriodPicker } from './period-picker.js';

const MAX_REVIEW_BILLS = 20;
const TONE = { PAID_VERIFIED: '#3fb950', RECORDED_UNVERIFIED: '#e8a535', PENDING_VERIFICATION: '#e8a535', PARTIALLY_PAID: '#e8a535',
  UNPAID: '#c7b299', FAILED: '#f85149', DUPLICATE_BILL: '#f85149', NEEDS_REVIEW: '#f85149', VOIDED: '#8b949e' };
const when = iso => (iso ? new Date(iso).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' }) : 'Not recorded');
const clock = t => new Date(t).toLocaleTimeString('en-KE', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' });
const dayKey = t => new Date(t).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi' });
/** 20:41 today, Yesterday, or 12 Dec. */
const short = (iso) => {
  if (!iso) return '—';
  if (dayKey(iso) === dayKey(Date.now())) return clock(iso);
  if (dayKey(iso) === dayKey(Date.now() - 86_400_000)) return 'Yesterday';
  return new Date(iso).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short' });
};
const newRequestId = () => `review-${globalThis.crypto.randomUUID()}`;

/**
 * Bill Resolution, the Receipt Centre and manager reviews.
 *
 * Diagnostics and documents are read-only: they use the records Finance already
 * loaded and print through the device's own dialog (Save as PDF / Share). The
 * one write is a manager review, through recordBillReview, which only adds an
 * audit note. A bill's status always comes from the ledger, never from a review.
 */
export class BillResolutionPanel {
  constructor(container, { records, refresh, staffName, business, loadReviews, submitReview, canCorrect = () => false, correct, loadUnclaimed, loadLines, hours = () => undefined }) {
    Object.assign(this, { container, records, refreshRecords: refresh, staffName, business, loadReviews, submitReview, canCorrect, correct, loadUnclaimed, loadLines, hours });
    this.selected = new Set();
    this.query = '';
    this.range = {};
    this.reviews = new Map();
    this.render();
  }

  render() {
    const unclaimedTab = this.canCorrect() && this.loadUnclaimed;
    this.container.innerHTML = `
      <div class="br-head">
        <h2>Bill Resolution</h2>
        ${unclaimedTab ? `<div class="br-tabs" role="tablist">
          <button type="button" role="tab" class="br-tab on" data-br-tab="find" aria-selected="true">Find a bill</button>
          <button type="button" role="tab" class="br-tab" data-br-tab="unclaimed" aria-selected="false" id="br-unclaimed-btn">Unclaimed M-Pesa <span id="br-unclaimed-count"></span></button>
        </div>` : ''}
        <button type="button" class="br-updated" id="br-refresh" title="Refresh records">Loading… <span aria-hidden="true">↻</span></button>
      </div>
      <div id="br-status" role="status"></div>
      <div id="br-find">
        <form id="br-search" class="br-search" role="search">
          <span aria-hidden="true">🔍</span>
          <input type="search" id="br-query" placeholder="Invoice, M-Pesa code, table or phone" aria-label="Search bills" autocomplete="off" />
        </form>
        <div class="br-filters">
          <span id="br-period-slot"></span>
          <button type="button" class="br-select-paid" id="br-select-paid" hidden></button>
          <span id="br-pick-note" class="br-hint" role="status"></span>
        </div>
        <div id="br-results"></div>
      </div>
      <section id="br-unclaimed" hidden></section>
      <div id="br-bar" class="br-bar" hidden role="region" aria-label="Selected bills">
        <strong id="br-selected"></strong>
        <span id="br-chips" class="br-chips"></span>
        <button type="button" data-br-doc="receipt">Receipt</button>
        <button type="button" data-br-doc="payment_request">Payment request</button>
        <button type="button" id="br-review-open">Add review note</button>
        <button type="button" id="br-clear" aria-label="Clear selection">×</button>
        <span id="br-batch-note" class="br-batch-note"></span>
      </div>
      <section id="br-batches" class="br-batches" hidden aria-label="Receipts for the selected bills"></section>
      <div id="br-detail"></div>
      <dialog id="br-preview" aria-label="Document preview" style="width:min(820px,96vw);height:92vh;padding:0;border-radius:12px;border:1px solid #444;">
        <div style="display:flex;flex-direction:column;height:100%;">
          <div style="display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid #ddd;flex-wrap:wrap;">
            <button type="button" id="br-print" style="font-weight:700;padding:8px 14px;">Print / Save as PDF</button>
            <button type="button" id="br-open" style="padding:8px 14px;">Open as page</button>
            <button type="button" id="br-close" style="padding:8px 14px;">Close</button>
            <input type="text" id="br-group" maxlength="80" placeholder="Event or group, e.g. T's Graduation (optional)" aria-label="Event or group name printed on the receipt" style="flex:1;min-width:200px;padding:8px 10px;">
            <span id="br-doc-note" style="font-size:12px;color:#8a5a00;width:100%;"></span>
            <span style="font-size:12px;color:#555;">Choose “Save as PDF” or Share in the print dialog to send it to the customer.</span>
          </div>
          <iframe id="br-frame" title="Document preview" sandbox="allow-same-origin allow-modals" style="flex:1;border:0;width:100%;background:#fff;"></iframe>
        </div>
      </dialog>`;
    const $ = sel => this.container.querySelector(sel);
    $('#br-search').addEventListener('submit', (event) => { event.preventDefault(); this.search($('#br-query').value); });
    $('#br-query').addEventListener('input', () => this.search($('#br-query').value));
    $('#br-refresh').addEventListener('click', () => this.refreshRecords());
    this.container.querySelectorAll('[data-br-tab]').forEach(tab => tab.addEventListener('click', () => this.showTab(tab.dataset.brTab)));
    if (unclaimedTab) void this.countUnclaimed();
    $('#br-clear').addEventListener('click', () => { this.selected.clear(); $('#br-pick-note').textContent = ''; this.search(this.query); });
    // The shared period picker, cut on this business's trading day like Orders. "All dates" keeps search unbounded.
    this.periodPicker = createPeriodPicker({
      presets: [['all', 'All dates'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'Past week']],
      resolve: (key) => {
        if (key === 'all') return { from: '', to: '' };
        const period = quickFinancialPeriod(key, new Date(), this.hours());
        return { from: period.start, to: period.end };
      },
      value: { preset: 'all' },
      onChange: ({ from, to }) => this.setPeriod(from, to),
    });
    $('#br-period-slot').replaceWith(this.periodPicker.el);
    $('#br-select-paid').addEventListener('click', () => this.selectAllPaid());
    $('#br-chips').addEventListener('click', (event) => {
      const id = event.target.closest('[data-br-unpick]')?.dataset.brUnpick;
      if (id) { this.selected.delete(id); this.search(this.query); }
    });
    // The label only names the document; it is never stored or sent anywhere.
    $('#br-group').addEventListener('input', () => this.renderDocument());
    $('#br-review-open').addEventListener('click', () => this.openReview());
    $('#br-unclaimed').addEventListener('click', (event) => {
      const code = event.target.closest('[data-unclaimed]')?.dataset.unclaimed;
      if (code) this.useUnclaimed(this.unclaimed.find(row => row.code === code));
    });
    $('#br-results').addEventListener('change', (event) => {
      const box = event.target.closest('[data-br-pick]');
      if (!box) return;
      if (box.checked) this.selected.add(box.dataset.brPick); else this.selected.delete(box.dataset.brPick);
      this.renderSelection();
    });
    $('#br-results').addEventListener('click', (event) => {
      if (event.target.closest('[data-br-pick], .br-pick')) return;
      const id = event.target.closest('[data-br-detail]')?.dataset.brDetail;
      if (id) { this.renderDetail(id); $('#br-detail').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    });
    $('#br-results').addEventListener('keydown', (event) => {
      const id = event.key === 'Enter' && !event.target.closest('.br-pick') && event.target.closest('[data-br-detail]')?.dataset.brDetail;
      if (id) this.renderDetail(id);
    });
    bindActionMenus($('#br-detail'));
    $('#br-detail').addEventListener('click', (event) => {
      const kind = event.target.closest('[data-brc]')?.dataset.brc;
      if (kind) this.openCorrection(kind);
    });
    this.container.querySelectorAll('[data-br-doc]').forEach(btn => btn.addEventListener('click', () => {
      // A selection that needs several receipts lists them first; one that fits opens straight away.
      const plan = btn.dataset.brDoc === 'receipt' && this.receiptPlan();
      if (plan && (plan.batches.length > 1 || plan.problems.length)) this.renderBatches(true);
      else void this.preview(btn.dataset.brDoc);
    }));
    $('#br-batches').addEventListener('click', (event) => {
      const n = event.target.closest('[data-br-batch]')?.dataset.brBatch;
      if (n != null) void this.preview('receipt', new Set(this.receiptPlan().batches[Number(n)]?.bills.map(b => b.id) || []));
      if (event.target.closest('[data-br-batches-close]')) $('#br-batches').hidden = true;
    });
    $('#br-status').addEventListener('click', (event) => {
      if (!event.target.closest('[data-br-retry]') || !this.retry) return;
      this.pending = this.retry;
      this.retry = null;
      $('#br-error').textContent = 'Refreshing records…';
      void this.refreshRecords();
    });
    $('#br-close').addEventListener('click', () => $('#br-preview').close());
    $('#br-print').addEventListener('click', () => $('#br-frame').contentWindow?.print());
    // Some tablet browsers print the whole app instead of a frame; a page of its own prints and shares cleanly.
    $('#br-open').addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([$('#br-frame').srcdoc], { type: 'text/html' }));
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });
    this.update();
  }

  /**
   * Called after Finance reloads. A failed or partial refresh never replaces
   * records that loaded completely: the last good copy stays on screen, marked
   * stale, and documents stay blocked until a refresh succeeds.
   */
  update() {
    const incoming = this.records();
    if (incoming !== this.lastIncoming) {
      this.lastIncoming = incoming;
      const { records, refreshFailedAt } = keepRecords(this.loadedRecords, incoming);
      this.refreshFailedAt = refreshFailedAt;
      if (records !== this.loadedRecords) {
        this.loadedRecords = records;
        this.bills = records ? resolveBills(records) : [];
        const ids = new Set(this.bills.map(b => b.id));
        for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
        if (records) void this.refreshReviews();
      }
    }
    this.renderStatus();
    this.search(this.query);
    this.runPending();
  }

  async refreshReviews() {
    try {
      this.reviews = reviewsByBill(await this.loadReviews());
    } catch {
      this.reviews = new Map();
      this.reviewsFailed = true;
    }
    this.search(this.query);
    if (this.detailId) this.renderDetail(this.detailId);
  }

  search(query) {
    this.query = String(query || '');
    const input = this.container.querySelector('#br-query');
    if (input && input.value !== this.query) input.value = this.query;
    // Every match in the period, not only the rows shown: Select all paid works on these.
    this.allMatches = searchBills(this.bills || [], this.query, Infinity, this.range);
    this.results = this.allMatches.slice(0, 50);
    const el = this.container.querySelector('#br-results');
    const filtered = this.query.trim() || this.range.fromMs != null;
    this.renderSelectAll(filtered);
    if (!filtered) { el.innerHTML = '<p class="br-hint">Type an invoice number, M-Pesa code, table or the customer\'s full phone number, or pick a period. Every loaded bill is searched.</p>'; this.renderSelection(); return; }
    // An empty result before the ledger arrives would read as "no such bill".
    if (!this.loadedRecords) { el.innerHTML = '<p class="br-hint">Records are still loading…</p>'; return; }
    const more = this.allMatches.length - this.results.length;
    el.innerHTML = this.results.length ? `${more > 0 ? `<p class="br-hint" data-br-more>Showing the newest 50 of ${this.allMatches.length} matching bills. Narrow the search or the period to see the rest; Select all paid picks every match.</p>` : ''}<div class="br-list" role="table" aria-label="Bills">
        <div class="br-row br-row-head" role="row"><span></span><span>INVOICE</span><span>TABLE</span><span>STAFF · TIME</span><span>TOTAL</span><span>STATUS</span><span></span></div>
        ${this.results.map((b) => `<div class="br-row" role="row" data-br-row="${e(b.id)}" data-br-detail="${e(b.id)}" tabindex="0">
          <label class="br-pick"><input type="checkbox" data-br-pick="${e(b.id)}" aria-label="Select ${e(b.invoiceNumber)}" ${this.selected.has(b.id) ? 'checked' : ''}></label>
          <span class="fin-ref-code">${e(b.invoiceNumber)}</span><span>${e(b.tableNumber ? `Table ${b.tableNumber}` : '—')}</span>
          <span>${e(this.staffName(b.staffId))} · ${e(short(b.soldAt))}</span><span>${e(money(b.totalMinor))}</span>
          <span data-br-state="${e(b.state)}" class="br-pill" style="color:${TONE[b.state]};">${e(BILL_STATES[b.state])}</span><span aria-hidden="true" class="br-chev">›</span>
        </div>`).join('')}
      </div><p class="br-hint">Click a bill to see its timeline and Actions.</p>`
      : `<p data-br-empty class="br-hint">${e(this.emptyMessage())}</p>`;
    this.renderSelection();
  }

  renderStatus() {
    const records = this.loadedRecords;
    const el = this.container.querySelector('#br-status');
    const problem = this.documentProblem();
    const refresh = this.container.querySelector('#br-refresh');
    refresh.innerHTML = `${records ? `Updated ${e(clock(records.loadedAt))}` : 'Loading…'} <span aria-hidden="true">↻</span>`;
    el.innerHTML = `${problem ? `<strong data-br-problem class="br-problem">${e(problem)}</strong>` : ''}<div id="br-error" data-br-error role="alert"></div>`;
  }

  /** Why a document cannot be issued from what is on screen, or '' when it can. */
  documentProblem() {
    return documentProblem(this.loadedRecords, { refreshFailedAt: this.refreshFailedAt, format: t => when(new Date(t).toISOString()) });
  }

  /** An empty result says whether the ledger is empty, the search missed, or the load was partial. */
  emptyMessage() {
    const partial = !this.loadedRecords?.complete || this.refreshFailedAt;
    if (!this.bills.length) {
      return partial ? 'No bills loaded: the last refresh was offline or incomplete. Tap Updated ↻ when the connection is back.' : "There are no bills in this business's records yet.";
    }
    return partial ? 'No bills match in the records that loaded. The last refresh was incomplete, so some bills may be missing.' : 'No bills match. Check the spelling, or tap Updated ↻ to refresh.';
  }

  renderSelection() {
    const n = this.selected.size;
    this.container.querySelector('#br-selected').textContent = `${n} bill${n === 1 ? '' : 's'} selected`;
    this.container.querySelector('#br-bar').hidden = n === 0;
    // Selections outlive a search, so each picked bill stays listed and can be dropped from here.
    const picked = (this.bills || []).filter(b => this.selected.has(b.id));
    this.container.querySelector('#br-chips').innerHTML = picked.map(b => `<span class="br-chip">${e(b.invoiceNumber)}
      <button type="button" data-br-unpick="${e(b.id)}" aria-label="Remove ${e(b.invoiceNumber)}">✕</button></span>`).join('');
    // Said before anything is printed: one receipt per branch, at most MAX bills each.
    const { batches, problems } = this.receiptPlan();
    const branches = new Set(batches.map(b => b.branchId)).size;
    this.container.querySelector('#br-batch-note').textContent = batches.length > 1 || problems.length
      ? `Receipt makes ${batches.length} receipt${batches.length === 1 ? '' : 's'}${branches > 1 ? `, one per branch (${branches} branches)` : ''}, up to ${MAX_RECEIPT_BILLS} bills each.${problems.length ? ` ${problems.length === 1 ? 'One group' : `${problems.length} groups`} cannot be receipted.` : ''}` : '';
    if (!this.container.querySelector('#br-batches').hidden) this.renderBatches();
  }

  /** The receipts the current selection needs (see receiptBatches). */
  receiptPlan() {
    return receiptBatches((this.bills || []).filter(b => this.selected.has(b.id)), this.bills || []);
  }

  /** Lists the receipts for a large or multi-branch selection, each previewed on its own. */
  async renderBatches(open = false) {
    const el = this.container.querySelector('#br-batches');
    const { batches, problems } = this.receiptPlan();
    if (!batches.length && !problems.length) { el.hidden = true; return; }
    if (open) el.hidden = false;
    const names = new Map(await Promise.all([...new Set(batches.map(b => b.branchId))]
      .map(async id => [id, (id && (await this.business(id).catch(() => null))?.branch) || (id ? 'Branch' : 'No branch recorded')])));
    el.innerHTML = `<div class="br-batches-head"><strong>${batches.length} receipt${batches.length === 1 ? '' : 's'} for ${this.selected.size} selected bill${this.selected.size === 1 ? '' : 's'}</strong>
        <button type="button" data-br-batches-close aria-label="Close receipt list">×</button></div>
      <p class="br-hint">One receipt cannot mix branches or hold more than ${MAX_RECEIPT_BILLS} bills. Bills that share a payment always stay on the same receipt.</p>
      ${batches.map((batch, i) => `<div class="br-batch-row"><span><strong>Receipt ${i + 1} of ${batches.length}</strong> · ${e(names.get(batch.branchId))} · ${batch.size} bill${batch.size === 1 ? '' : 's'}
          <small>${e(batch.bills[0].invoiceNumber)}${batch.bills.length > 1 ? ` – ${e(batch.bills[batch.bills.length - 1].invoiceNumber)}` : ''}</small></span>
          <button type="button" data-br-batch="${i}">Preview receipt ${i + 1}</button></div>`).join('')}
      ${problems.map(p => `<p role="alert" class="br-batch-problem">${e(p.invoices.join(', '))} ${e(p.why)}. Choose fewer of these bills, or open them in Bill Resolution one at a time.</p>`).join('')}`;
  }

  /** Picks the shared period: a trading-day window on this business's hours, or none for "All dates". */
  setPeriod(from, to) {
    this.range = {};
    if (from && to) {
      const window = tradingRange(from, to, 'full', this.hours());
      this.range = { fromMs: Number(window.from), toMs: Number(window.to) };
    }
    this.container.querySelector('#br-pick-note').textContent = '';
    this.search(this.query);
  }

  renderSelectAll(filtered) {
    const btn = this.container.querySelector('#br-select-paid');
    const paid = filtered ? (this.allMatches || []).filter(b => PAID_STATES.has(b.state)) : [];
    btn.hidden = !paid.length;
    btn.textContent = `Select all paid (${paid.length})`;
  }

  /**
   * Every paid-in-full match in the current search and period. Bills that are
   * not paid in full are never picked here; the note says what was left out and why.
   */
  selectAllPaid() {
    const left = new Map();
    let added = 0;
    for (const b of this.allMatches || []) {
      if (PAID_STATES.has(b.state)) { if (!this.selected.has(b.id)) added += 1; this.selected.add(b.id); }
      else left.set(BILL_STATES[b.state], (left.get(BILL_STATES[b.state]) || 0) + 1);
    }
    this.container.querySelector('#br-pick-note').textContent = `Added ${added} paid bill${added === 1 ? '' : 's'}.${left.size
      ? ` Left out: ${[...left].map(([label, count]) => `${count} ${label.toLowerCase()}`).join(', ')}.` : ''}`;
    this.search(this.query);
  }

  renderDetail(id) {
    const bill = this.bills.find(b => b.id === id);
    const el = this.container.querySelector('#br-detail');
    this.detailId = bill ? id : null;
    if (!bill) { el.innerHTML = ''; return; }
    const reviews = this.reviews.get(id) || [];
    const card = 'background:#140e08;border:1px solid rgba(180,120,60,0.18);border-radius:16px;padding:18px 22px;';
    const label = 'margin:0 0 10px;font-size:12px;font-weight:700;letter-spacing:0.08em;color:#a89074;';
    el.innerHTML = `<section style="${card}display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin-top:12px;">
        <div style="display:flex;flex-direction:column;gap:4px;">
          <span class="fin-ref-code">${e(bill.invoiceNumber)}</span>
          <h3 style="margin:0;font-family:var(--font-display);font-size:26px;">${e(money(bill.totalMinor))} <span style="font:600 13px var(--font-main);color:#a89074;">paid ${e(money(bill.paidMinor))} · owes ${e(money(bill.outstandingMinor))}</span></h3>
          <span style="font-size:13px;color:#c7b299;">${e(bill.tableNumber ? `Table ${bill.tableNumber}` : 'No table')} · ${e(this.staffName(bill.staffId))} · ${e(when(bill.soldAt))}</span>
          ${bill.reasons.map(r => `<span style="font-size:12px;color:#f0a8a3;">${e(r)}</span>`).join('')}
          ${bill.duplicates.length ? `<span style="font-size:12px;color:#f0a8a3;">Possible duplicate of ${e(bill.duplicates.join(', '))}</span>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <span style="padding:7px 12px;border-radius:999px;border:1px solid currentColor;font-size:12px;font-weight:800;color:${TONE[bill.state]};">${e(BILL_STATES[bill.state])}</span>
          ${this.correctionsHtml(bill)}
        </div>
      </section>
      <div class="br-detail-grid">
        <section style="${card}"><h4 style="${label}">TIMELINE</h4>
          <ol id="br-timeline" style="margin:0;padding-left:20px;line-height:1.7;">${billTimeline(bill).map(ev => `<li><span style="color:#a89074;">${e(when(ev.at))}</span> · ${e(ev.text)}</li>`).join('')}</ol></section>
        <section style="${card}"><h4 style="${label}">MANAGER REVIEWS <span style="font-weight:400;letter-spacing:0;">— notes only; they never change the ledger status</span></h4>
          ${this.reviewsFailed ? '<p style="color:#e8a535;font-size:13px;">Reviews could not be loaded.</p>' : ''}
          <ul id="br-reviews" style="margin:0;padding-left:20px;line-height:1.7;">${reviews.length
            ? reviews.map(r => `<li><span style="color:#a89074;">${e(when(r.at))}</span> · <strong>${e(r.outcome)}</strong> by ${e(this.staffName(r.actorStaffId))}${r.note ? ` — ${e(r.note)}` : ''}</li>`).join('')
            : '<li style="color:#a89074;">No reviews yet.</li>'}</ul></section>
      </div>`;
  }

  /** Opens a correction pop-up for the bill in the timeline. */
  openCorrection(kind) {
    const bill = this.bills.find(b => b.id === this.detailId);
    if (!bill || !this.correctionsHtml(bill).includes('brc-actions')) return;
    const onDone = async () => { await this.refreshRecords(); if (this.detailId) this.renderDetail(this.detailId); };
    const correct = (name, payload) => this.correct(name, payload);
    if (kind === 'move') openMoveSheet({ bill, bills: this.bills, correct, onDone });
    else if (kind === 'refund') openRefundSheet({ bill, correct, onDone });
  }

  /**
   * Another screen (Orders) links here with a bill and, optionally, the
   * correction to open. It waits for a complete load, then opens that bill.
   */
  openWhenLoaded(query, action) {
    this.pending = { query: String(query || ''), action };
    this.search(this.pending.query);
    this.runPending();
  }

  runPending() {
    if (!this.pending || !this.loadedRecords) return;
    const { query, action } = this.pending;
    this.pending = null;
    if (action === 'receipt') {
      // Orders names the bills; the receipt is drawn only from the ledger loaded here.
      // Every bill the link names, or no receipt: a partial one would understate what the customer paid for.
      const { bills, missing, ambiguous } = billsForInvoices(query, this.bills);
      if (missing.length || ambiguous.length || !bills.length) {
        const why = [missing.length && `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in the records loaded here`,
          ambiguous.length && `${ambiguous.join(', ')} matches more than one bill`].filter(Boolean).join('; ') || 'the link named no bills';
        this.retry = { query, action };
        const slot = this.container.querySelector('#br-error');
        slot.innerHTML = `${e(bills.length ? `The receipt was not opened: ${why}. A receipt never leaves out a bill you asked for.` : `The receipt could not be opened: ${why}.`)}
          <button type="button" class="fin-dark-btn" data-br-retry>Refresh and try again</button>`;
        return;
      }
      for (const b of bills) this.selected.add(b.id);
      this.search(bills.length === 1 ? bills[0].invoiceNumber : '');
      void this.preview('receipt');
      return;
    }
    const wanted = query.trim().toUpperCase();
    const bill = this.bills.find(b => String(b.invoiceNumber).toUpperCase() === wanted);
    if (!bill) return;
    this.renderDetail(bill.id);
    if (action) this.openCorrection(action);
  }

  /** Owner/manager corrections; the server enforces the same rules and re-checks the role. */
  correctionsHtml(bill) {
    if (!this.canCorrect() || bill.voided || !bill.paid.length) return '';
    // Corrections name bills by what is on screen; an offline or partial load could name the wrong one.
    if (!this.loadedRecords?.complete || this.refreshFailedAt) {
      return '<span style="color:#e8a535;font-size:13px;">Refresh records while online to correct this bill.</span>';
    }
    return actionsMenuHtml({ id: bill.id, title: `Correct ${bill.invoiceNumber}`, items: billCorrectionItems(), note: 'Owner and Manager only · every correction is audited' });
  }

  showTab(tab) {
    const unclaimed = tab === 'unclaimed';
    this.container.querySelectorAll('[data-br-tab]').forEach(btn => {
      const on = btn.dataset.brTab === tab;
      btn.classList.toggle('on', on); btn.setAttribute('aria-selected', String(on));
    });
    this.container.querySelector('#br-find').hidden = unclaimed;
    this.container.querySelector('#br-detail').hidden = unclaimed;
    this.container.querySelector('#br-unclaimed').hidden = !unclaimed;
    if (unclaimed) void this.renderUnclaimed();
  }

  /** The count on the tab; the list itself loads when the tab opens. */
  async countUnclaimed() {
    try {
      this.unclaimedLoad = this.loadUnclaimed();
      const { rows } = await this.unclaimedLoad;
      const count = this.container.querySelector('#br-unclaimed-count');
      if (count) count.textContent = rows.length ? `(${rows.length})` : '';
    } catch { /* the tab says so when opened */ }
  }

  /** Money Safaricom confirmed that no bill has used up (owner/manager; read-only). */
  async renderUnclaimed() {
    const el = this.container.querySelector('#br-unclaimed');
    el.innerHTML = '<p class="br-hint">Checking M-Pesa…</p>';
    try {
      const { rows, days } = await (this.unclaimedLoad || this.loadUnclaimed());
      this.unclaimedLoad = null;
      this.unclaimed = rows;
      const count = this.container.querySelector('#br-unclaimed-count');
      if (count) count.textContent = rows.length ? `(${rows.length})` : '';
      el.innerHTML = `<p class="br-hint">Paid into the till in the last ${e(days)} days and not (fully) on a bill.</p>
        ${rows.length ? `<div class="br-list">${rows.map(r => `<div class="br-row br-row-unclaimed">
            <span class="fin-ref-code">${e(r.code)}</span><span>${e(short(r.receivedAt))}</span><span>${e(r.payer || '—')}</span>
            <span><strong style="color:#e8a535;">${e(money(r.leftMinor))}</strong>${r.usedMinor ? ` <small style="color:#a89074;">of ${e(money(r.amountMinor))}</small>` : ''}</span>
            <button type="button" class="fin-dark-btn" data-unclaimed="${e(r.code)}">Use on a bill</button></div>`).join('')}</div>`
          : '<p class="br-hint" style="color:#b9d49f;">Nothing unclaimed: every M-Pesa payment is on a bill.</p>'}`;
    } catch (error) {
      this.unclaimedLoad = null;
      el.innerHTML = `<p role="alert" style="color:#f0a8a3;font-size:13px;">Unclaimed M-Pesa could not be loaded: ${e(error.message || 'try again')}</p>`;
    }
  }

  /**
   * Picks the bill an unclaimed payment belongs to, then opens that bill's
   * Pay now in Orders with the code filled in: the normal, checked settle path.
   */
  useUnclaimed(row) {
    if (!row) return;
    const open = (this.bills || []).filter(b => !b.voided && b.outstandingMinor > 0);
    const likely = open.filter(b => b.outstandingMinor === row.leftMinor).slice(0, 3);
    const find = (value) => {
      const wanted = String(value || '').trim().toUpperCase();
      return wanted ? open.find(b => b.invoiceNumber.toUpperCase() === wanted || b.invoiceNumber.toUpperCase().endsWith(`-${wanted}`)) : null;
    };
    const { form, say } = openSheet({
      icon: ICONS.move, title: 'Use on a bill', sub: 'Pick the unpaid bill this payment is for. Pay now opens with the code filled in.',
      chip: `${row.code} · ${money(row.leftMinor)} left`,
      body: `${likely.length ? `<p class="brc-label">Bills owing exactly ${e(money(row.leftMinor))}</p>
          <div class="brc-opts">${likely.map(b => `<button type="button" class="brc-opt" data-likely="${e(b.invoiceNumber)}"><span>${e(b.invoiceNumber)}${b.tableNumber ? ` · Table ${e(b.tableNumber)}` : ''}</span><span>${e(this.staffName(b.staffId))}</span></button>`).join('')}</div>` : ''}
        <label class="brc-label">Bill number<input class="brc-field" name="bill" autocomplete="off" placeholder="INV-… or the last digits"></label>
        <div class="brc-effects-slot" aria-live="polite"></div>`,
      confirmLabel: 'Open Pay now', cancelLabel: 'Cancel',
      read: (f) => {
        const bill = find(f.elements.bill.value);
        return bill ? { bill } : { error: 'Enter an unpaid bill number from the loaded records.' };
      },
      submit: async ({ bill }) => {
        window.location.assign(`/orders?order=${encodeURIComponent(bill.invoiceNumber)}&mpesa=${encodeURIComponent(row.code)}`);
        return null;
      },
    });
    const show = () => {
      const bill = find(form.elements.bill.value);
      form.querySelector('.brc-effects-slot').innerHTML = bill
        ? `<ul class="brc-effects"><li><span>${e(bill.invoiceNumber)} owes</span><strong>${e(money(bill.outstandingMinor))}</strong></li>
           <li><span>${e(row.code)} has</span><strong class="${row.leftMinor >= bill.outstandingMinor ? 'brc-ok' : 'brc-owes'}">${e(money(row.leftMinor))} left</strong></li></ul>`
        : '';
    };
    form.addEventListener('input', show);
    form.addEventListener('click', (event) => {
      const pick = event.target.closest('[data-likely]')?.dataset.likely;
      if (pick) { form.elements.bill.value = pick; show(); say(''); }
    });
    form.elements.bill.focus();
  }

  /** Previews a document for the selected bills, or for one receipt of a split selection (`ids`). */
  async preview(kind, ids = this.selected) {
    this.renderStatus();
    const problem = this.documentProblem();
    const errorSlot = this.container.querySelector('#br-error');
    // The freshness problem is already on screen once; point at it rather than repeat it.
    if (problem) {
      const notice = this.container.querySelector('[data-br-problem]');
      notice?.setAttribute('data-br-blocked', '1');
      if (notice) notice.style.outline = '2px solid #e8a535';
      return;
    }
    if (this.previewing) return;
    this.previewing = true;
    errorSlot.textContent = 'Preparing document…';
    try {
      const chosen = this.bills.filter(b => ids.has(b.id));
      const input = receiptInputFor(chosen, this.bills, { kind, business: null, issuedAt: new Date().toISOString() });
      input.business = await this.business(input.branchId);
      let note = '';
      if (input.saleIds && this.loadLines) {
        const included = this.bills.filter(b => input.saleIds.includes(b.id));
        try {
          const { items, missing } = itemSummary(included, await this.loadLines(input.saleIds), this.loadedRecords.tenantId);
          if (missing.length) note = `Item summary left out: the items for ${missing.join(', ')} could not be read. Payments and totals are unaffected.`;
          else input.items = items;
        } catch {
          note = 'Item summary left out: the item lines could not be read from the server. Payments and totals are unaffected.';
        }
      }
      if (input.kind === 'receipt') {
        const added = this.bills.filter(b => input.saleIds?.includes(b.id) && !ids.has(b.id)).map(b => b.invoiceNumber);
        const built = buildReceipt(input);
        note = [added.length && `Also on this receipt: ${added.join(', ')}. One payment covered ${added.length === 1 ? 'it' : 'them'} and the bills you chose, and a receipt always shows the whole payment.`,
          built.title === 'PAYMENT STATEMENT' && built.totals.outstandingMinor === 0 && 'Titled Payment statement because it lists more than one payment. Nothing is outstanding.',
          note].filter(Boolean).join(' ');
      }
      this.docInput = input;
      const groupField = this.container.querySelector('#br-group');
      groupField.value = '';
      groupField.hidden = input.kind !== 'receipt';
      this.container.querySelector('#br-doc-note').textContent = note;
      this.renderDocument();
      errorSlot.textContent = '';
      this.container.querySelector('#br-preview').showModal();
    } catch (error) {
      errorSlot.textContent = error.message;
    } finally {
      this.previewing = false;
    }
  }

  /** Draws the previewed document with the optional event or group name; amounts never change. */
  renderDocument() {
    if (!this.docInput) return;
    const group = this.docInput.kind === 'receipt' ? this.container.querySelector('#br-group').value : '';
    this.container.querySelector('#br-frame').srcdoc = renderReceiptDocument({ ...this.docInput, group });
  }

  /** A manager's note on the selected bills. It never changes a bill, payment or balance. */
  openReview() {
    const saleIds = [...this.selected].sort();
    if (!saleIds.length || saleIds.length > MAX_REVIEW_BILLS) {
      this.container.querySelector('#br-error').textContent = `Select between 1 and ${MAX_REVIEW_BILLS} bills to review.`;
      return;
    }
    const names = this.bills.filter(b => this.selected.has(b.id)).map(b => b.invoiceNumber);
    openSheet({
      icon: ICONS.doc, title: 'Add review note', sub: 'A note for the record. It does not change any bill, payment or balance.',
      chip: names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', '),
      body: `<label class="brc-label">Outcome<select class="brc-field" name="outcome" required><option value="">Choose…</option>
          ${Object.entries(REVIEW_OUTCOMES).map(([value, label]) => `<option value="${e(value)}">${e(label)}</option>`).join('')}</select></label>
        <label class="brc-label">What you checked <small>Max 500 characters. Phone numbers are hidden automatically.</small>
          <textarea class="brc-field" name="note" maxlength="500" rows="3" style="padding:10px 12px;"></textarea></label>`,
      confirmLabel: 'Record review', cancelLabel: 'Cancel',
      read: (f) => (f.elements.outcome.value ? { outcome: f.elements.outcome.value, note: f.elements.note.value.trim() } : { error: 'Choose an outcome.' }),
      submit: async ({ outcome, note }) => {
        const payload = { saleIds, outcome, note };
        // A retry of the same review reuses its request id, so a dropped connection cannot record it twice.
        const key = JSON.stringify(payload);
        if (this.pendingReview?.key !== key) this.pendingReview = { key, requestId: newRequestId() };
        await this.submitReview({ ...payload, requestId: this.pendingReview.requestId });
        this.pendingReview = null;
        await this.refreshReviews();
        return { heading: 'Review recorded', text: `On ${saleIds.length} bill${saleIds.length === 1 ? '' : 's'}. Ledger status unchanged.` };
      },
    });
  }
}
