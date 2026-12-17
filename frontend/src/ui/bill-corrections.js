import { escapeHtml as e } from '../services/print-receipt.js';
import { money } from '../services/receipt-document.js';

const MOVE_ICON = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13l-3-3M20 16H7l3 3"/></svg>';
const REFUND_ICON = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>';
const CHECK_ICON = '<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const CHEVRON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const REFUND_METHODS = [['cash', 'Cash'], ['mpesa', 'M-Pesa'], ['bank_transfer', 'Bank'], ['card', 'Card'], ['airtel_money', 'Airtel Money'], ['none', 'None: a mistake']];
const methodLabel = m => ({ mpesa: 'M-Pesa', cash: 'Cash', card: 'Card', bank_transfer: 'Bank', airtel_money: 'Airtel Money' })[m] || m;
const paymentLabel = p => `${money(p.amountMinor)} · ${methodLabel(p.method)}${p.reference ? ` · ${p.reference}` : ''}`;

export const ICONS = {
  move: MOVE_ICON,
  refund: REFUND_ICON,
  plus: '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  minus: '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>',
  percent: '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.5"/><circle cx="17" cy="17" r="2.5"/></svg>',
  void: '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M6.5 6.5l11 11"/></svg>',
  tab: '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16"/></svg>',
  doc: '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>',
};

/**
 * One menu entry. `attrs` are the data attributes (or href) the screen's own
 * click handler already listens for; tone is '' (plain), 'gold' or 'red'.
 */
export function menuItem({ icon, title, hint, tone = '', attrs = '', href = '' }) {
  const inner = `<span class="brc-tile">${ICONS[icon] || ''}</span><span><strong>${e(title)}</strong><small>${e(hint)}</small></span>`;
  const cls = `brc-item${tone ? ` brc-item-${tone}` : ''}`;
  return href
    ? `<a role="menuitem" class="${cls}" href="${e(href)}" ${attrs}>${inner}</a>`
    : `<button type="button" role="menuitem" class="${cls}" ${attrs}>${inner}</button>`;
}

/** The Actions button and its menu: a dropdown on desktop, the app's bottom sheet on a phone. */
export function actionsMenuHtml({ id, title, items, note = '', label = 'Actions', small = false }) {
  const menuId = `brc-menu-${String(id).replace(/[^\w-]/g, '_')}`;
  return `<div class="brc-actions${small ? ' brc-actions-small' : ''}">
    <button type="button" class="brc-actions-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="${menuId}">${e(label)} ${CHEVRON}</button>
    <dialog id="${menuId}" class="brc-menu" aria-labelledby="${menuId}-t">
      <header><h2 id="${menuId}-t">${e(title)}</h2>
        <button type="button" class="brc-menu-close" aria-label="Close actions"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></header>
      <div class="brc-menu-items" role="menu">${items.join('')}${note ? `<p class="brc-menu-note">${e(note)}</p>` : ''}</div>
    </dialog>
  </div>`;
}

/** The two corrections on a paid bill, as Bill Resolution shows them. */
export function billCorrectionItems(attr = 'data-brc') {
  return [
    menuItem({ icon: 'move', title: 'Move a payment', hint: 'It belongs to another bill', tone: 'gold', attrs: `${attr}="move"` }),
    menuItem({ icon: 'refund', title: 'Refund this bill', hint: 'Money went back to the customer', tone: 'red', attrs: `${attr}="refund"` }),
  ];
}

/**
 * Opens and closes every Actions menu inside `root`, once per root. A pick
 * closes the menu and then reaches the screen's own click handler unchanged.
 */
export function bindActionMenus(root) {
  if (root.dataset.brcBound) return;
  root.dataset.brcBound = '1';
  const phone = window.matchMedia('(max-width: 767px)');
  let open = null;
  const close = () => { if (open?.open) open.close(); };
  root.addEventListener('click', (event) => {
    const button = event.target.closest('.brc-actions-btn');
    if (button) {
      const menu = button.parentElement.querySelector('.brc-menu');
      const wasOpen = menu.open;
      close();
      if (wasOpen) return;
      open = menu;
      menu.addEventListener('close', () => {
        button.setAttribute('aria-expanded', 'false');
        if (open === menu) open = null;
      }, { once: true });
      // Always in the top layer, so no card's overflow or a later card can cover it.
      // A phone gets a bottom sheet; a desktop a dropdown pinned under the button.
      menu.classList.toggle('brc-sheet', phone.matches);
      menu.classList.toggle('brc-drop', !phone.matches);
      menu.style.top = ''; menu.style.left = '';
      menu.showModal();
      if (!phone.matches) {
        const at = button.getBoundingClientRect();
        const box = menu.getBoundingClientRect();
        const below = at.bottom + 8 + box.height <= window.innerHeight - 8;
        menu.style.top = `${Math.max(8, below ? at.bottom + 8 : at.top - 8 - box.height)}px`;
        const left = menu.closest('.brc-actions-small') ? at.left : at.right - box.width;
        menu.style.left = `${Math.min(Math.max(8, left), window.innerWidth - box.width - 8)}px`;
        // Pinned to the screen, so it would drift off its button on scroll. Only a scroll that moves the
        // button counts: a search box resetting its own text scroll as focus leaves it closed the menu at once.
        const drift = (event) => { if (event.target === document || event.target.contains?.(button)) close(); };
        window.addEventListener('scroll', drift, { capture: true });
        menu.addEventListener('close', () => window.removeEventListener('scroll', drift, { capture: true }), { once: true });
      }
      button.setAttribute('aria-expanded', 'true');
      menu.querySelector('.brc-item')?.focus();
      return;
    }
    const menu = event.target.closest('.brc-menu');
    if (!menu) return;
    if (event.target === menu || event.target.closest('.brc-menu-close')) { menu.close(); return; }
    if (event.target.closest('.brc-item')) menu.close();
  });
  root.addEventListener('keydown', (event) => {
    const menu = event.target.closest?.('.brc-menu');
    if (event.key === 'Escape' && menu?.open) {
      event.preventDefault();
      menu.close();
      menu.parentElement.querySelector('.brc-actions-btn')?.focus();
    }
  });
}

/**
 * A correction pop-up in the Manager-code sheet style (full-screen on a phone).
 * `submit(values)` calls the server and resolves with the done message, or
 * throws; the error shows inside the sheet and nothing changes.
 */
export function openSheet({ red, icon, title, sub, chip, body, confirmLabel, cancelLabel, read, submit, onDone }) {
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
      const out = await submit(values);
      // null: the flow continues in another sheet (the manager code).
      if (!out) { overlay.remove(); return; }
      const { heading, text } = out;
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
  form.addEventListener('input', () => { if (!busy) say(''); });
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

const VOID_REASONS = ['Duplicate of another bill', 'Rung by mistake', 'Customer left before it was served'];

/** Void an unpaid bill: why, as tap choices; a duplicate also names the other bill. */
export function openVoidSheet({ title, chip, submit, onDone }) {
  const { form } = openSheet({
    red: true, icon: ICONS.void, title: 'Void this bill', sub: 'Nothing was paid. The bill is cancelled and its stock goes back.', chip,
    body: `<fieldset class="brc-opts"><legend class="brc-label">Why?</legend>
        ${VOID_REASONS.map((reason, i) => `<label class="brc-opt brc-opt-red"><input type="radio" name="reason" value="${e(reason)}"><span>${e(reason)}</span></label>
          ${i === 0 ? '<input class="brc-field brc-dup" name="detail" maxlength="80" placeholder="Which bill? e.g. INV-…" aria-label="Which bill it duplicates" hidden>' : ''}`).join('')}
      </fieldset>`,
    confirmLabel: title, cancelLabel: 'Keep bill',
    read: (f) => {
      const reason = f.elements.reason.value;
      if (!reason) return { error: 'Choose why the bill is being voided.' };
      const detail = f.elements.detail.value.trim();
      if (reason === VOID_REASONS[0] && !detail) return { error: 'Say which bill this one duplicates.' };
      return { reason: reason === VOID_REASONS[0] ? `${reason}: ${detail}` : reason };
    },
    submit, onDone,
  });
  form.addEventListener('change', () => { form.querySelector('.brc-dup').hidden = form.elements.reason.value !== VOID_REASONS[0]; });
  form.querySelector('.brc-opt input')?.focus();
}

/**
 * Pick one of `options` ({ value, label, amount, effect }) and confirm.
 * Used for Remove an item and for the Staff 20% round. The effect line and
 * the button name follow the choice, so the pop-up says what will happen.
 */
export function openChoiceSheet({ icon, title, sub, chip, question, options, confirm, note = '', extra = '', submit, onDone }) {
  const { form } = openSheet({
    icon: ICONS[icon], title, sub, chip,
    body: `<fieldset class="brc-opts"><legend class="brc-label">${e(question)}</legend>
        ${options.map((o, i) => `<label class="brc-opt"><input type="radio" name="pick" value="${i}" ${options.length === 1 ? 'checked' : ''}><span>${e(o.label)}</span><span>${e(o.amount || '')}</span></label>`).join('')}
      </fieldset>
      <div class="brc-effects-slot" aria-live="polite"></div>
      ${extra}
      ${note ? `<p class="mcs-sub brc-note">${e(note)}</p>` : ''}`,
    confirmLabel: options.length === 1 ? confirm(options[0]) : title, cancelLabel: 'Cancel',
    read: (f) => {
      const chosen = options[Number(f.elements.pick.value)];
      return chosen && f.elements.pick.value !== '' ? { option: chosen } : { error: `${question} Tap one.` };
    },
    submit: ({ option }) => submit(option, form), onDone,
  });
  const show = () => {
    const chosen = options[Number(form.elements.pick.value)];
    if (!chosen || form.elements.pick.value === '') return;
    form.querySelector('.brc-effects-slot').innerHTML = chosen.effect ? `<ul class="brc-effects"><li><span>${e(chosen.effect[0])}</span><strong>${e(chosen.effect[1])}</strong></li></ul>` : '';
    form.querySelector('[type="submit"]').textContent = confirm(chosen);
  };
  form.addEventListener('change', show);
  show();
  form.querySelector('.brc-opt input')?.focus();
}
