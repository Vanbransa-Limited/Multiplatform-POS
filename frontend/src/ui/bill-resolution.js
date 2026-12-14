import { escapeHtml as e } from '../services/print-receipt.js';
import { money, renderReceiptDocument } from '../services/receipt-document.js';
import { resolveBills, searchBills, billTimeline, receiptInputFor, itemSummary, reviewsByBill, keepRecords, documentProblem, BILL_STATES, REVIEW_OUTCOMES, PAID_STATES } from '../services/bill-resolution.js';

const MAX_REVIEW_BILLS = 20;
const TONE = { PAID_VERIFIED: '#3fb950', RECORDED_UNVERIFIED: '#e8a535', PENDING_VERIFICATION: '#e8a535', PARTIALLY_PAID: '#e8a535',
  UNPAID: '#c7b299', FAILED: '#f85149', DUPLICATE_BILL: '#f85149', NEEDS_REVIEW: '#f85149', VOIDED: '#8b949e' };
const when = iso => (iso ? new Date(iso).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' }) : 'Not recorded');
const newRequestId = () => `review-${globalThis.crypto.randomUUID()}`;
// A picked calendar day in Nairobi time, as epoch ms; null when blank.
const dayEdge = (value, end) => (value ? Date.parse(`${value}T${end ? '23:59:59.999' : '00:00:00'}+03:00`) : null);

/**
 * Bill Resolution, the Receipt Centre and manager reviews.
 *
 * Diagnostics and documents are read-only: they use the records Finance already
 * loaded and print through the device's own dialog (Save as PDF / Share). The
 * one write is a manager review, through recordBillReview, which only adds an
 * audit note. A bill's status always comes from the ledger, never from a review.
 */
export class BillResolutionPanel {
  constructor(container, { records, refresh, staffName, business, loadReviews, submitReview, loadLines, query = '' }) {
    Object.assign(this, { container, records, refreshRecords: refresh, staffName, business, loadReviews, submitReview, loadLines });
    this.selected = new Set();
    this.query = query;
    // An invoice opened from Orders is selected as soon as the ledger has it.
    this.autoSelect = query;
    this.reviews = new Map();
    this.render();
  }

  render() {
    this.container.innerHTML = `
      <div class="fin-surface-header"><div class="fin-surface-title">
        <h2>Bill Resolution &amp; Receipts</h2>
        <p>Search by invoice number, M-Pesa code, table or the customer's full phone number, and/or pick the dates the bills were opened. Searches every loaded bill, not just the period above. Selections are kept across searches, so an event's bills can be gathered from several tables or days. Nothing here changes a bill, a payment or a table.</p>
      </div></div>
      <div id="br-status" role="status" style="margin:6px 0 10px;font-size:13px;"></div>
      <form id="br-search" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;align-items:center;">
        <div class="fin-search-box" style="flex:1;min-width:220px;"><span>🔍</span>
          <input type="search" id="br-query" placeholder="INV-…, M-Pesa code, table, or phone" aria-label="Search bills" /></div>
        <label style="font-size:13px;">From <input type="date" id="br-from" aria-label="Opened from"></label>
        <label style="font-size:13px;">To <input type="date" id="br-to" aria-label="Opened to"></label>
        <button type="submit" class="fin-dark-btn">Search</button>
        <button type="button" class="fin-dark-btn" id="br-refresh">Refresh records</button>
      </form>
      <div id="br-results" style="overflow-x:auto;"></div>
      <div id="br-actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:12px 0;">
        <button type="button" class="fin-dark-btn" id="br-select-paid">Select all paid results</button>
        <button type="button" class="fin-dark-btn" id="br-clear">Clear selection</button>
        <span id="br-selected" style="color:#c7b299;font-size:13px;">No bills selected</span>
      </div>
      <div id="br-selected-list" style="font-size:12px;color:#c7b299;margin:-4px 0 10px;line-height:1.8;"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:0 0 12px;">
        <input type="text" id="br-group" maxlength="80" placeholder="Event or group, e.g. T's Graduation (optional)" aria-label="Event or group name for the receipt" style="flex:1;min-width:220px;font:inherit;font-size:13px;background:#140d07;color:#f5ece0;border:1px solid rgba(200,130,42,0.3);border-radius:8px;padding:8px;">
        <button type="button" class="fin-dark-btn" data-br-doc="receipt">Preview receipt / consolidated receipt</button>
        <button type="button" class="fin-dark-btn" data-br-doc="payment_request">Preview payment request</button>
      </div>
      <form id="br-review" style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start;margin:0 0 12px;padding:10px;border:1px dashed rgba(200,130,42,0.35);border-radius:10px;">
        <strong style="width:100%;font-size:13px;">Manager review of the selected bills <span style="font-weight:400;color:#a89074;">— a note for the record. It does not change any bill, payment or balance.</span></strong>
        <label style="font-size:13px;">Outcome
          <select id="br-outcome" required style="margin-left:6px;"><option value="">Choose…</option>
            ${Object.entries(REVIEW_OUTCOMES).map(([value, label]) => `<option value="${e(value)}">${e(label)}</option>`).join('')}</select></label>
        <textarea id="br-note" maxlength="500" rows="2" placeholder="What you checked (max 500 characters). Phone numbers are hidden automatically." aria-label="Review note" style="flex:1;min-width:240px;font:inherit;font-size:13px;background:#140d07;color:#f5ece0;border:1px solid rgba(200,130,42,0.3);border-radius:8px;padding:8px;"></textarea>
        <button type="submit" class="fin-dark-btn" id="br-review-submit">Record review</button>
        <div id="br-review-status" role="status" style="width:100%;font-size:13px;"></div>
      </form>
      <div id="br-detail"></div>
      <dialog id="br-preview" aria-label="Document preview" style="width:min(820px,96vw);height:92vh;padding:0;border-radius:12px;border:1px solid #444;">
        <div style="display:flex;flex-direction:column;height:100%;">
          <div style="display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid #ddd;flex-wrap:wrap;">
            <button type="button" id="br-print" style="font-weight:700;padding:8px 14px;">Print / Save as PDF</button>
            <button type="button" id="br-open" style="padding:8px 14px;">Open as page</button>
            <button type="button" id="br-close" style="padding:8px 14px;">Close</button>
            <span style="font-size:12px;color:#555;">Choose “Save as PDF” or Share in the print dialog to send it to the customer.</span>
          </div>
          <iframe id="br-frame" title="Document preview" sandbox="allow-same-origin allow-modals" style="flex:1;border:0;width:100%;background:#fff;"></iframe>
        </div>
      </dialog>`;
    const $ = sel => this.container.querySelector(sel);
    $('#br-search').addEventListener('submit', (event) => { event.preventDefault(); this.search($('#br-query').value); });
    for (const id of ['#br-from', '#br-to']) $(id).addEventListener('change', () => this.search($('#br-query').value));
    $('#br-refresh').addEventListener('click', () => this.refreshRecords());
    // Every match, not just the 50 rows on screen; bills that are not paid in full are left for a person to choose.
    $('#br-select-paid').addEventListener('click', () => {
      for (const b of this.allMatches || []) if (PAID_STATES.has(b.state)) this.selected.add(b.id);
      this.search(this.query);
    });
    $('#br-clear').addEventListener('click', () => { this.selected.clear(); this.search(this.query); });
    $('#br-selected-list').addEventListener('click', (event) => {
      const id = event.target.closest('[data-br-unpick]')?.dataset.brUnpick;
      if (id) { this.selected.delete(id); this.search(this.query); }
    });
    $('#br-results').addEventListener('change', (event) => {
      const box = event.target.closest('[data-br-pick]');
      if (!box) return;
      if (box.checked) this.selected.add(box.dataset.brPick); else this.selected.delete(box.dataset.brPick);
      this.renderSelection();
    });
    $('#br-results').addEventListener('click', (event) => {
      const id = event.target.closest('[data-br-detail]')?.dataset.brDetail;
      if (id) this.renderDetail(id);
    });
    this.container.querySelectorAll('[data-br-doc]').forEach(btn => btn.addEventListener('click', () => this.preview(btn.dataset.brDoc)));
    $('#br-review').addEventListener('submit', (event) => { event.preventDefault(); void this.recordReview(); });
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
    const range = { fromMs: dayEdge(this.container.querySelector('#br-from')?.value, false), toMs: dayEdge(this.container.querySelector('#br-to')?.value, true) };
    this.allMatches = searchBills(this.bills || [], this.query, Infinity, range);
    this.results = this.allMatches.slice(0, 50);
    if (this.autoSelect && this.loadedRecords) {
      const exact = this.bills.find(b => b.invoiceNumber.toUpperCase() === this.autoSelect.trim().toUpperCase());
      if (exact) this.selected.add(exact.id);
      this.autoSelect = '';
    }
    const el = this.container.querySelector('#br-results');
    if (!this.query.trim() && range.fromMs == null && range.toMs == null) { el.innerHTML = ''; this.renderSelection(); return; }
    // An empty result before the ledger arrives would read as "no such bill".
    if (!this.loadedRecords) { el.innerHTML = '<p style="color:#a89074;">Records are still loading…</p>'; return; }
    el.innerHTML = '<table class="fin-clean-table"><thead><tr><th></th><th>INVOICE</th><th>TABLE</th><th>OPENED</th><th>STAFF</th><th>TOTAL</th><th>PAID</th><th>OUTSTANDING</th><th>LEDGER STATUS</th><th>MANAGER REVIEW</th><th></th></tr></thead><tbody>'
      + this.results.map((b) => {
        const latest = this.reviews.get(b.id)?.[0];
        return `<tr data-br-row="${e(b.id)}">
        <td><input type="checkbox" data-br-pick="${e(b.id)}" aria-label="Select ${e(b.invoiceNumber)}" ${this.selected.has(b.id) ? 'checked' : ''} style="width:18px;height:18px;accent-color:#e8a535;"></td>
        <td class="fin-ref-code">${e(b.invoiceNumber)}</td><td>${e(b.tableNumber || '—')}</td><td>${e(when(b.soldAt))}</td>
        <td>${e(this.staffName(b.staffId))}</td><td>${e(money(b.totalMinor))}</td><td>${e(money(b.paidMinor))}</td><td>${e(money(b.outstandingMinor))}</td>
        <td data-br-state="${e(b.state)}"><strong style="color:${TONE[b.state]};">${e(BILL_STATES[b.state])}</strong>
          ${b.reasons.map(r => `<div style="font-size:12px;color:#f0a8a3;">${e(r)}</div>`).join('')}
          ${b.duplicates.length ? `<div style="font-size:12px;color:#f0a8a3;">Possible duplicate of ${e(b.duplicates.join(', '))}</div>` : ''}</td>
        <td style="font-size:12px;color:#c7b299;">${latest ? `Note: ${e(latest.outcome)}<div>${e(when(latest.at))}</div>` : '—'}</td>
        <td><button type="button" class="fin-dark-btn" data-br-detail="${e(b.id)}">Timeline</button></td></tr>`;
      }).join('')
      + (this.results.length ? '' : `<tr><td colspan="11" data-br-empty style="text-align:center;color:#a89074;padding:20px;">${e(this.emptyMessage())}</td></tr>`)
      + '</tbody></table>'
      + (this.allMatches.length > this.results.length ? `<p style="font-size:12px;color:#a89074;">Showing the newest ${this.results.length} of ${this.allMatches.length} matches. “Select all paid results” includes every match; narrow the search or dates to see the rest.</p>` : '');
    this.renderSelection();
  }

  renderStatus() {
    const records = this.loadedRecords;
    const el = this.container.querySelector('#br-status');
    const problem = this.documentProblem();
    el.innerHTML = records
      ? `<span style="color:#c7b299;">Records loaded ${e(when(new Date(records.loadedAt).toISOString()))}.</span>${problem ? ` <strong data-br-problem style="color:#e8a535;">${e(problem)}</strong>` : ''}<div id="br-error" data-br-error role="alert" style="color:#f0a8a3;margin-top:6px;"></div>`
      : '<span style="color:#c7b299;">Loading records…</span><div id="br-error" data-br-error role="alert"></div>';
  }

  /** Why a document cannot be issued from what is on screen, or '' when it can. */
  documentProblem() {
    return documentProblem(this.loadedRecords, { refreshFailedAt: this.refreshFailedAt, format: t => when(new Date(t).toISOString()) });
  }

  /** An empty result says whether the ledger is empty, the search missed, or the load was partial. */
  emptyMessage() {
    const partial = !this.loadedRecords?.complete || this.refreshFailedAt;
    if (!this.bills.length) {
      return partial ? 'No bills loaded: the last refresh was offline or incomplete. Refresh records when the connection is back.' : "There are no bills in this business's records yet.";
    }
    return partial ? 'No bills match in the records that loaded. The last refresh was incomplete, so some bills may be missing.' : 'No bills match. Check the spelling, or Refresh records.';
  }

  renderSelection() {
    const n = this.selected.size;
    this.container.querySelector('#br-selected').textContent = n ? `${n} bill${n === 1 ? '' : 's'} selected` : 'No bills selected';
    // The chosen bills stay in view across searches, so they can be checked before a document is made.
    const chosen = (this.bills || []).filter(b => this.selected.has(b.id));
    this.container.querySelector('#br-selected-list').innerHTML = chosen.map(b => `<span style="display:inline-block;margin-right:10px;white-space:nowrap;">
      ${e(b.invoiceNumber)} · ${e(money(b.totalMinor))} · <span style="color:${TONE[b.state]};">${e(BILL_STATES[b.state])}</span>
      <button type="button" data-br-unpick="${e(b.id)}" aria-label="Remove ${e(b.invoiceNumber)}" style="background:none;border:0;color:#f0a8a3;cursor:pointer;">✕</button></span>`).join('');
  }

  renderDetail(id) {
    const bill = this.bills.find(b => b.id === id);
    const el = this.container.querySelector('#br-detail');
    this.detailId = bill ? id : null;
    if (!bill) { el.innerHTML = ''; return; }
    const reviews = this.reviews.get(id) || [];
    el.innerHTML = `<h3 style="margin:8px 0;">${e(bill.invoiceNumber)} — ledger status: ${e(BILL_STATES[bill.state])}</h3>
      <ol id="br-timeline" style="margin:0;padding-left:20px;line-height:1.7;">${billTimeline(bill).map(ev => `<li><span style="color:#a89074;">${e(when(ev.at))}</span> · ${e(ev.text)}</li>`).join('')}</ol>
      <h4 style="margin:14px 0 4px;">Manager reviews <span style="font-weight:400;color:#a89074;font-size:12px;">— notes only. The ledger status above is not changed by a review.</span></h4>
      ${this.reviewsFailed ? '<p style="color:#e8a535;font-size:13px;">Reviews could not be loaded.</p>' : ''}
      <ul id="br-reviews" style="margin:0;padding-left:20px;line-height:1.7;">${reviews.length
        ? reviews.map(r => `<li><span style="color:#a89074;">${e(when(r.at))}</span> · <strong>${e(r.outcome)}</strong> by ${e(this.staffName(r.actorStaffId))}${r.note ? ` — ${e(r.note)}` : ''}</li>`).join('')
        : '<li style="color:#a89074;">No reviews yet.</li>'}</ul>`;
  }

  async preview(kind) {
    if (this.previewing) return;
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
    this.previewing = true;
    errorSlot.textContent = 'Preparing document…';
    try {
      const chosen = this.bills.filter(b => this.selected.has(b.id));
      const group = this.container.querySelector('#br-group').value;
      const input = receiptInputFor(chosen, this.bills, { kind, business: null, issuedAt: new Date().toISOString(), group });
      // The header names the branch the bills were rung on, not this device's.
      input.business = await this.business(input.branchId);
      let note = '';
      if (input.saleIds) {
        const included = this.bills.filter(b => input.saleIds.includes(b.id));
        try {
          const { items, missing } = itemSummary(included, await this.loadLines(input.saleIds), this.loadedRecords.tenantId);
          if (missing.length) note = `Item summary left out: the items for ${missing.join(', ')} could not be read. Payments and totals are unaffected.`;
          else input.items = items;
        } catch {
          note = 'Item summary left out: the item lines could not be read from the server. Payments and totals are unaffected.';
        }
      }
      this.container.querySelector('#br-frame').srcdoc = renderReceiptDocument(input);
      errorSlot.textContent = note;
      this.container.querySelector('#br-preview').showModal();
    } catch (error) {
      errorSlot.textContent = error.message;
    } finally {
      this.previewing = false;
    }
  }

  async recordReview() {
    const $ = sel => this.container.querySelector(sel);
    const status = $('#br-review-status');
    const saleIds = [...this.selected].sort();
    const payload = { saleIds, outcome: $('#br-outcome').value, note: $('#br-note').value.trim() };
    if (!saleIds.length || saleIds.length > MAX_REVIEW_BILLS) { status.textContent = `Select between 1 and ${MAX_REVIEW_BILLS} bills to review.`; return; }
    if (!payload.outcome) { status.textContent = 'Choose an outcome.'; return; }
    // A retry of the same review reuses its request id, so a dropped connection cannot record it twice.
    const key = JSON.stringify(payload);
    if (this.pendingReview?.key !== key) this.pendingReview = { key, requestId: newRequestId() };
    $('#br-review-submit').disabled = true;
    status.textContent = 'Recording…';
    try {
      await this.submitReview({ ...payload, requestId: this.pendingReview.requestId });
      this.pendingReview = null;
      $('#br-note').value = '';
      $('#br-outcome').value = '';
      await this.refreshReviews();
      status.textContent = `Review recorded for ${saleIds.length} bill${saleIds.length === 1 ? '' : 's'}. Ledger status unchanged.`;
    } catch (error) {
      status.textContent = `Review not recorded: ${error.message}`;
    } finally {
      $('#br-review-submit').disabled = false;
    }
  }
}
