import { escapeHtml as e } from '../services/print-receipt.js';
import { money } from '../services/receipt-document.js';

const MOVE_ICON = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13l-3-3M20 16H7l3 3"/></svg>';
const REFUND_ICON = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>';
const CHECK_ICON = '<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const CHEVRON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const REFUND_METHODS = [['cash', 'Cash'], ['mpesa', 'M-Pesa'], ['bank_transfer', 'Bank'], ['card', 'Card'], ['airtel_money', 'Airtel Money'], ['none', 'None: a mistake']];
const methodLabel = m => ({ mpesa: 'M-Pesa', cash: 'Cash', card: 'Card', bank_transfer: 'Bank', airtel_money: 'Airtel Money' })[m] || m;
const paymentLabel = p => `${money(p.amountMinor)} · ${methodLabel(p.method)}${p.reference ? ` · ${p.reference}` : ''}`;

/** The Actions button and its menu. A dropdown on desktop; the app's bottom sheet on a phone. */
export function actionsMenuHtml(bill) {
  return `<div class="brc-actions">
    <button type="button" class="brc-actions-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="brc-menu">Actions ${CHEVRON}</button>
    <dialog id="brc-menu" class="brc-menu" aria-labelledby="brc-menu-title">
      <header><h2 id="brc-menu-title">Correct ${e(bill.invoiceNumber)}</h2>
        <button type="button" class="brc-menu-close" aria-label="Close actions"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></header>
      <div class="brc-menu-items" role="menu">
        <button type="button" role="menuitem" class="brc-item" data-brc="move"><span class="brc-tile">${MOVE_ICON}</span><span><strong>Move a payment</strong><small>It belongs to another bill</small></span></button>
        <button type="button" role="menuitem" class="brc-item brc-item-red" data-brc="refund"><span class="brc-tile">${REFUND_ICON}</span><span><strong>Refund this bill</strong><small>Money went back to the customer</small></span></button>
        <p class="brc-menu-note">Owner and Manager only · every correction is audited</p>
      </div>
    </dialog>
  </div>`;
}

/** Wires the menu inside `root`; `onPick('move' | 'refund')` runs after it closes. */
export function wireActionsMenu(root, onPick) {
  const button = root.querySelector('.brc-actions-btn');
  const menu = root.querySelector('.brc-menu');
  if (!button || !menu) return;
  const phone = window.matchMedia('(max-width: 767px)');
  const close = () => { if (menu.open) menu.close(); };
  const outside = (event) => { if (!root.querySelector('.brc-actions').contains(event.target)) close(); };
  menu.addEventListener('close', () => { button.setAttribute('aria-expanded', 'false'); document.removeEventListener('pointerdown', outside); });
  button.addEventListener('click', () => {
    if (menu.open) { close(); return; }
    if (phone.matches) menu.showModal(); else { menu.show(); document.addEventListener('pointerdown', outside); }
    button.setAttribute('aria-expanded', 'true');
    menu.querySelector('.brc-item').focus();
  });
  menu.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); button.focus(); } });
  menu.addEventListener('click', (event) => {
    if (event.target === menu || event.target.closest('.brc-menu-close')) { close(); return; }
    const pick = event.target.closest('[data-brc]')?.dataset.brc;
    if (pick) { close(); onPick(pick); }
  });
}

/**
 * A correction pop-up in the Manager-code sheet style (full-screen on a phone).
 * `submit(values)` calls the server and resolves with the done message, or
 * throws; the error shows inside the sheet and nothing changes.
 */
function openSheet({ red, icon, title, sub, chip, body, confirmLabel, cancelLabel, read, submit, onDone }) {
  const returnFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'mcs-overlay';
  overlay.innerHTML = `
    <form class="mcs-sheet brc-sheet" role="dialog" aria-modal="true" aria-labelledby="brc-title" tabindex="-1" novalidate>
      <div class="mcs-entry">
        <div class="mcs-icon${red ? ' brc-icon-red' : ''}">${icon}</div>
        <h2 id="brc-title">${e(title)}</h2>
        <p class="mcs-sub">${e(sub)}</p>
        <div class="mcs-chip">${e(chip)}</div>
        <div class="brc-body">${body}</div>
        <p class="mcs-msg" role="alert"></p>
        <div class="mcs-foot"><div class="mcs-foot-row">
          <button type="button" class="mcs-keep">${e(cancelLabel)}</button>
          <button type="submit" class="${red ? 'mcs-remove' : 'brc-go'}">${e(confirmLabel)}</button>
        </div></div>
      </div>
      <div class="mcs-done hidden"><div class="mcs-done-icon">${CHECK_ICON}</div><h2 class="brc-done-title"></h2><p class="mcs-sub brc-done-text"></p>
        <button type="button" class="brc-go brc-done-btn">Done</button></div>
    </form>`;
  const form = overlay.querySelector('form');
  const message = overlay.querySelector('.mcs-msg');
  const go = form.querySelector('[type="submit"]');
  let busy = false;
  let finished = false;
  const close = () => { overlay.remove(); returnFocus?.focus?.(); if (finished) onDone?.(); };
  const say = (text) => { message.textContent = text; message.className = `mcs-msg${text ? ' error' : ''}`; };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const values = read(form);
    if (values.error) { say(values.error); return; }
    busy = true; go.disabled = true; say('');
    go.textContent = 'Saving…';
    try {
      const { heading, text } = await submit(values);
      finished = true;
      form.querySelector('.mcs-entry').classList.add('hidden');
      form.querySelector('.mcs-done').classList.remove('hidden');
      form.querySelector('.brc-done-title').textContent = heading;
      form.querySelector('.brc-done-text').textContent = text;
      form.querySelector('.brc-done-btn').focus();
    } catch (error) {
      say(`Nothing changed: ${error?.message || 'the server did not answer. Try again.'}`);
      go.textContent = confirmLabel;
      go.disabled = false;
    } finally { busy = false; }
  });
  form.addEventListener('change', () => { if (!busy) say(''); });
  form.querySelector('.mcs-keep').addEventListener('click', close);
  form.querySelector('.brc-done-btn').addEventListener('click', close);
  overlay.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !busy) close(); });
  document.body.appendChild(overlay);
  form.focus();
  return { form, say };
}

/** Move one live payment from `bill` to another loaded bill, looked up by invoice number. */
export function openMoveSheet({ bill, bills, correct, onDone }) {
  const payments = bill.paid;
  const first = payments[0];
  const choose = payments.length > 1
    ? `<label class="brc-label">Which payment<select class="brc-field" name="payment">${payments.map(p => `<option value="${e(p.id)}">${e(paymentLabel(p))}</option>`).join('')}</select></label>`
    : `<input type="hidden" name="payment" value="${e(first.id)}">`;
  const find = (number) => {
    const wanted = number.trim().toUpperCase();
    return wanted ? bills.find(b => b.invoiceNumber.toUpperCase() === wanted || b.invoiceNumber.toUpperCase().endsWith(`-${wanted}`)) : null;
  };
  const effect = (form) => {
    const payment = payments.find(p => p.id === form.elements.payment.value) || first;
    const number = form.elements.to.value;
    const target = find(number);
    if (!number.trim()) return { html: '' };
    if (!target) return { html: `<p class="brc-warn">No loaded bill is numbered ${e(number.trim())}. Check the number, or Refresh records.</p>` };
    if (target.id === bill.id) return { html: '<p class="brc-warn">That is this bill. Pick the bill the payment belongs to.</p>' };
    if (target.voided) return { html: `<p class="brc-warn">${e(target.invoiceNumber)} is voided.</p>` };
    if (target.outstandingMinor < payment.amountMinor) {
      return { html: `<p class="brc-warn">${e(target.invoiceNumber)} owes only ${e(money(target.outstandingMinor))}, less than this payment.</p>` };
    }
    const rest = target.outstandingMinor - payment.amountMinor;
    return { payment, target, html: `<ul class="brc-effects">
      <li><span>${e(bill.invoiceNumber)}</span><strong class="brc-owes">will owe ${e(money(payment.amountMinor))}</strong></li>
      <li><span>${e(target.invoiceNumber)}${target.tableNumber ? ` · Table ${e(target.tableNumber)}` : ''}</span><strong class="brc-ok">${rest ? `will owe ${e(money(rest))}` : 'will be paid in full'}</strong></li></ul>` };
  };
  const { form, say } = openSheet({
    icon: MOVE_ICON, title: 'Move a payment', sub: `It was recorded on ${bill.invoiceNumber} by mistake.`,
    chip: payments.length > 1 ? `${payments.length} payments on this bill` : paymentLabel(first),
    body: `${choose}
      <label class="brc-label">Which bill is it for?<input class="brc-field" name="to" required autocomplete="off" placeholder="INV-… or the last digits" aria-describedby="brc-effect"></label>
      <div id="brc-effect" aria-live="polite"></div>
      <label class="brc-label">Reason<input class="brc-field" name="reason" required maxlength="200" placeholder="For the audit trail"></label>`,
    confirmLabel: `Move ${money(first.amountMinor)}`, cancelLabel: 'Cancel',
    read: (f) => {
      const { payment, target } = effect(f);
      if (!target) return { error: 'Enter the number of the bill this payment belongs to.' };
      if (!f.elements.reason.value.trim()) return { error: 'Add a reason for the audit trail.' };
      return { payment, target, reason: f.elements.reason.value.trim() };
    },
    submit: async ({ payment, target, reason }) => {
      const result = await correct('movePayment', { paymentId: payment.id, toSaleId: target.id, reason });
      return { heading: 'Payment moved', text: `${target.invoiceNumber} now owes ${money(result?.toOutstandingMinor ?? 0)}. ${bill.invoiceNumber} owes ${money(payment.amountMinor)} again.` };
    },
    onDone,
  });
  const refresh = () => {
    const { payment, html } = effect(form);
    form.querySelector('#brc-effect').innerHTML = html;
    form.querySelector('[type="submit"]').textContent = `Move ${money((payment || payments.find(p => p.id === form.elements.payment.value) || first).amountMinor)}`;
    say('');
  };
  form.addEventListener('input', refresh);
  form.addEventListener('change', refresh);
  form.elements.to.focus();
}

/** Refund the whole bill: voids it and its payments, optionally restocks. */
export function openRefundSheet({ bill, correct, onDone }) {
  const { form } = openSheet({
    red: true, icon: REFUND_ICON, title: 'Refund this bill', sub: 'The bill and its payments are voided.',
    chip: `${bill.invoiceNumber} · ${money(bill.paidMinor)}`,
    body: `<fieldset class="brc-chips"><legend class="brc-label">How did the money go back?</legend>
        ${REFUND_METHODS.map(([value, label]) => `<label class="brc-chip"><input type="radio" name="method" value="${value}"><span>${e(label)}</span></label>`).join('')}</fieldset>
      <label class="brc-label">Reference <small>(optional)</small><input class="brc-field" name="reference" maxlength="60" placeholder="e.g. M-Pesa code"></label>
      <label class="brc-switch-row"><span><strong>Put the items back in stock</strong><small>Only if they were never served</small></span><input type="checkbox" name="restock" role="switch"></label>
      <label class="brc-label">Reason<input class="brc-field" name="reason" required maxlength="200" placeholder="For the audit trail"></label>
      <p class="brc-warn">This cannot be undone here.</p>`,
    confirmLabel: `Refund ${money(bill.paidMinor)}`, cancelLabel: 'Keep bill',
    read: (f) => {
      const method = f.elements.method.value;
      if (!method) return { error: 'Choose how the money went back.' };
      if (!f.elements.reason.value.trim()) return { error: 'Add a reason for the audit trail.' };
      return { method, reference: f.elements.reference.value.trim(), restock: f.elements.restock.checked, reason: f.elements.reason.value.trim() };
    },
    submit: async ({ method, reference, restock, reason }) => {
      const result = await correct('refundSale', { saleId: bill.id, reason, refundMethod: method, refundReference: reference || undefined, restock });
      return { heading: 'Bill refunded', text: `${money(result?.amountMinor ?? bill.paidMinor)} refunded. ${bill.invoiceNumber} is voided${result?.restoredLines ? `; ${result.restoredLines} item line(s) back in stock` : ''}.` };
    },
    onDone,
  });
  form.querySelector('.brc-chip input')?.focus();
}
