import { escapeHtml as e } from '../services/print-receipt.js';
import { money, renderReceiptDocument } from '../services/receipt-document.js';
import { actionsMenuHtml, billCorrectionItems, bindActionMenus, openMoveSheet, openRefundSheet } from './bill-corrections.js';
import { resolveBills, searchBills, billTimeline, receiptInputFor, reviewsByBill, keepRecords, documentProblem, BILL_STATES, REVIEW_OUTCOMES } from '../services/bill-resolution.js';

const MAX_REVIEW_BILLS = 20;
const TONE = { PAID_VERIFIED: '#3fb950', RECORDED_UNVERIFIED: '#e8a535', PENDING_VERIFICATION: '#e8a535', PARTIALLY_PAID: '#e8a535',
  UNPAID: '#c7b299', FAILED: '#f85149', DUPLICATE_BILL: '#f85149', NEEDS_REVIEW: '#f85149', VOIDED: '#8b949e' };
const when = iso => (iso ? new Date(iso).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' }) : 'Not recorded');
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
  constructor(container, { records, refresh, staffName, business, loadReviews, submitReview, canCorrect = () => false, correct }) {
    Object.assign(this, { container, records, refreshRecords: refresh, staffName, business, loadReviews, submitReview, canCorrect, correct });
    this.selected = new Set();
    this.query = '';
    this.reviews = new Map();
    this.render();
  }

  render() {
    this.container.innerHTML = `
      <div class="fin-surface-header"><div class="fin-surface-title">
        <h2>Bill Resolution &amp; Receipts</h2>
        <p>Search by invoice number, M-Pesa code, table or the customer's full phone number. Searches every loaded bill, not just the period above. Only <strong>Actions</strong> on an open bill (owner or manager) changes a bill or payment.</p>
      </div></div>
      <div id="br-status" role="status" style="margin:6px 0 10px;font-size:13px;"></div>
      <form id="br-search" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
        <div class="fin-search-box" style="flex:1;min-width:220px;"><span>🔍</span>
          <input type="search" id="br-query" placeholder="INV-…, M-Pesa code, table, or phone" aria-label="Search bills" /></div>
        <button type="submit" class="fin-dark-btn">Search</button>
        <button type="button" class="fin-dark-btn" id="br-refresh">Refresh records</button>
      </form>
      <div id="br-results" style="overflow-x:auto;"></div>
      <div id="br-actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:12px 0;">
        <span id="br-selected" style="color:#c7b299;font-size:13px;">No bills selected</span>
        <button type="button" class="fin-dark-btn" data-br-doc="receipt">Preview receipt / statement</button>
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
    $('#br-refresh').addEventListener('click', () => this.refreshRecords());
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
    bindActionMenus($('#br-detail'));
    $('#br-detail').addEventListener('click', (event) => {
      const kind = event.target.closest('[data-brc]')?.dataset.brc;
      if (kind) this.openCorrection(kind);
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
    this.results = searchBills(this.bills || [], this.query);
    const el = this.container.querySelector('#br-results');
    if (!this.query.trim()) { el.innerHTML = ''; this.renderSelection(); return; }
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
      + '</tbody></table>';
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

  preview(kind) {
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
    try {
      const chosen = this.bills.filter(b => this.selected.has(b.id));
      const input = receiptInputFor(chosen, this.bills, { kind, business: this.business(), issuedAt: new Date().toISOString() });
      this.container.querySelector('#br-frame').srcdoc = renderReceiptDocument(input);
      this.container.querySelector('#br-preview').showModal();
    } catch (error) {
      errorSlot.textContent = error.message;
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
