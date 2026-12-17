/**
 * Customer-facing payment documents: receipt, consolidated receipt, statement
 * and payment request. One layout, shared by the Receipt Centre (browser print
 * to PDF) and scripts/soft-receipt.mjs (offline PDF).
 *
 * Pure: no Firebase, no DOM, no print jobs. It only checks records it is given
 * and renders them; it never changes a bill, a balance or a table.
 *
 * Input (all money in integer cents, KES x 100):
 *   kind: 'receipt' | 'payment_request'
 *   business: { name, branch?, phone?, kraPin? }
 *   issuedAt?: ISO time; customer?: { name?, phone?, verified: true }
 *   invoices: [{ invoiceNumber, totalMinor, description? }]
 *   payments: [{ reference, method, amountMinor, paidAt?, verified, allocations: [{ invoiceNumber, amountMinor }] }]
 *   items?: [{ name, qty, amountMinor }] (recorded order lines, already aggregated); group?: event or grouping label;
 *   period?: { from, to } ISO times of the first and last invoice
 */
import { escapeHtml as e } from './print-receipt.js';
import { paymentEvidence, EVIDENCE_LABEL } from './payment-evidence.js';

const METHODS = { mpesa: 'M-Pesa', cash: 'Cash', card: 'Card', bank_transfer: 'Bank transfer', airtel: 'Airtel Money' };
// Provider codes (M-Pesa, Airtel) name a payment; other references are descriptions.
const PROVIDER_METHODS = new Set(['mpesa', 'airtel']);
const TZ = 'Africa/Nairobi';
const naturalOrder = (a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

const fail = message => { throw new Error(message); };
const cents = (value, label) => (Number.isSafeInteger(value) && value > 0 ? value : fail(`${label} must be a positive whole number of cents`));
const text = (value, label, max = 80) => {
  const s = typeof value === 'string' ? value.trim() : '';
  return s && s.length <= max ? s : fail(`${label} is required`);
};
const when = (value, label) => {
  if (value === undefined || value === null || value === '') return null;
  return Number.isFinite(Date.parse(value)) ? new Date(value) : fail(`${label} is not a valid date`);
};

/** Checks the records and works out every figure the document prints. Throws on anything inconsistent. */
export function buildReceipt(input) {
  const kind = ['receipt', 'payment_request'].includes(input?.kind) ? input.kind : fail('kind must be receipt or payment_request');
  const business = { ...input.business, name: text(input.business?.name, 'Business name') };
  const invoices = Array.isArray(input.invoices) && input.invoices.length ? input.invoices : fail('At least one invoice is required');
  const byNumber = new Map();
  for (const [i, inv] of invoices.entries()) {
    const invoiceNumber = text(inv?.invoiceNumber, `Invoice ${i + 1} number`, 60);
    if (byNumber.has(invoiceNumber.toUpperCase())) fail(`Duplicate invoice ${invoiceNumber}`);
    byNumber.set(invoiceNumber.toUpperCase(), { invoiceNumber, totalMinor: cents(inv.totalMinor, `${invoiceNumber} total`),
      description: typeof inv.description === 'string' ? inv.description.trim() : '', allocatedMinor: 0 });
  }

  const payments = Array.isArray(input.payments) ? input.payments : [];
  if (kind === 'receipt' && !payments.length) fail('A receipt needs at least one payment');
  if (kind === 'payment_request' && payments.length) fail('A payment request cannot list payments; use a receipt with the outstanding balance');
  const refs = new Set();
  const rows = payments.map((p, i) => {
    const typed = text(p?.reference, `Payment ${i + 1} receipt reference`, 40);
    // Provider codes are upper-case; a description such as "Cash payment" keeps its case.
    const reference = PROVIDER_METHODS.has(p?.method) ? typed.toUpperCase() : typed;
    if (refs.has(reference.toUpperCase())) fail(`Duplicate payment reference ${reference}`);
    refs.add(reference.toUpperCase());
    const method = METHODS[p.method] ? p.method : fail(`${reference}: unknown payment method ${p.method}`);
    if (method === 'mpesa' && !/^[A-Z0-9]{10}$/.test(reference)) fail(`${reference}: an M-Pesa code is 10 letters and digits`);
    const amountMinor = cents(p.amountMinor, `${reference} amount`);
    const allocations = Array.isArray(p.allocations) && p.allocations.length ? p.allocations : fail(`${reference}: no invoice allocations`);
    const seen = new Set();
    let allocatedMinor = 0;
    for (const a of allocations) {
      const inv = byNumber.get(String(a?.invoiceNumber || '').trim().toUpperCase()) || fail(`${reference}: allocation to unknown invoice ${a?.invoiceNumber}`);
      if (seen.has(inv.invoiceNumber)) fail(`${reference}: ${inv.invoiceNumber} allocated twice`);
      seen.add(inv.invoiceNumber);
      const amount = cents(a.amountMinor, `${reference} allocation to ${inv.invoiceNumber}`);
      inv.allocatedMinor += amount;
      allocatedMinor += amount;
    }
    // A receipt shows where every shilling went; money it cannot place is reconciled first, not printed.
    if (allocatedMinor !== amountMinor) fail(`${reference}: allocations total ${money(allocatedMinor)} but the payment is ${money(amountMinor)}`);
    const evidence = paymentEvidence(method, p.verified);
    return { reference, method, methodLabel: METHODS[method], amountMinor,
      paidAt: when(p.paidAt, `${reference} payment time`), evidence, verified: evidence !== 'recorded',
      invoiceNumbers: [...seen].sort(naturalOrder) };
  });

  const lines = [...byNumber.values()].sort((a, b) => naturalOrder(a.invoiceNumber, b.invoiceNumber));
  for (const inv of lines) {
    if (inv.allocatedMinor > inv.totalMinor) fail(`${inv.invoiceNumber}: allocations exceed the invoice total`);
    inv.outstandingMinor = inv.totalMinor - inv.allocatedMinor;
  }
  const sum = (list, key) => list.reduce((t, x) => t + x[key], 0);
  const customer = input.customer?.verified === true ? { name: input.customer.name?.trim() || '', phone: maskPhone(input.customer.phone) } : null;
  // Several fully paid invoices are one consolidated receipt however many payments settled them.
  const title = kind === 'payment_request' ? 'PAYMENT REQUEST — NOT A RECEIPT'
    : sum(lines, 'outstandingMinor') > 0 ? 'PAYMENT STATEMENT'
      : lines.length > 1 ? 'CONSOLIDATED PAYMENT RECEIPT' : rows.length > 1 ? 'PAYMENT STATEMENT' : 'PAYMENT RECEIPT';
  const items = (Array.isArray(input.items) ? input.items : []).map((item, i) => (item && typeof item === 'object' ? item : fail(`Item ${i + 1} is missing`)))
    .map((item, i) => ({ name: text(item.name, `Item ${i + 1} name`, 200),
    qty: Number.isFinite(item.qty) && item.qty > 0 ? item.qty : fail(`Item ${i + 1} quantity must be positive`),
    amountMinor: Number.isSafeInteger(item.amountMinor) && item.amountMinor >= 0 ? item.amountMinor : fail(`Item ${i + 1} amount must be whole cents`) }));
  const byMethod = new Map();
  for (const p of rows) byMethod.set(p.methodLabel, (byMethod.get(p.methodLabel) || 0) + p.amountMinor);
  return { kind, title, business, customer, issuedAt: when(input.issuedAt, 'Issue time') || new Date(),
    number: documentNumber(kind, lines, rows),
    group: typeof input.group === 'string' ? input.group.trim().slice(0, 80) : '',
    period: input.period ? { from: when(input.period.from, 'Period start'), to: when(input.period.to, 'Period end') } : null,
    invoices: lines, payments: rows, items, methods: [...byMethod],
    totals: { invoicedMinor: sum(lines, 'totalMinor'), allocatedMinor: sum(lines, 'allocatedMinor'), outstandingMinor: sum(lines, 'outstandingMinor'),
      confirmedMinor: sum(rows.filter(p => p.evidence === 'confirmed'), 'amountMinor'), cashMinor: sum(rows.filter(p => p.evidence === 'cash'), 'amountMinor'),
      verifiedMinor: sum(rows.filter(p => p.verified), 'amountMinor'), unverifiedMinor: sum(rows.filter(p => !p.verified), 'amountMinor') },
    itemsMinor: sum(items, 'amountMinor') };
}

/** A provider code names the payment; otherwise the first invoice does. Never an internal id or a made-up label. */
function documentNumber(kind, lines, rows) {
  if (kind === 'payment_request') return `PR-${lines[0].invoiceNumber}`;
  const coded = rows.find(p => PROVIDER_METHODS.has(p.method));
  return `SR-${coded ? coded.reference : lines[0].invoiceNumber}${rows.length > 1 ? `+${rows.length - 1}` : ''}`;
}

/** Shows enough of a number for the customer to recognise it on a shared PDF. */
export function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 9 ? `${digits.slice(0, 4)}***${digits.slice(-3)}` : '';
}

export function money(minor) {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}KES ${Math.trunc(abs / 100).toLocaleString('en-KE')}.${String(abs % 100).padStart(2, '0')}`;
}

const day = date => date.toLocaleDateString('en-KE', { timeZone: TZ, dateStyle: 'medium' });
const stamp = date => (date ? date.toLocaleString('en-KE', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' }) + ' EAT' : 'Not recorded');

export function renderReceiptDocument(input) {
  const r = buildReceipt(input);
  const request = r.kind === 'payment_request';
  const status = p => `<span class="${p.evidence === 'recorded' ? 'warn' : 'ok'}">${e(EVIDENCE_LABEL[p.evidence])}</span>`;
  const banner = request
    ? `<div class="banner warn">PAYMENT REQUEST — NOT A RECEIPT. No payment has been received against this document.</div>`
    : r.totals.unverifiedMinor > 0
      ? `<div class="banner warn">RECORDED — UNVERIFIED. ${money(r.totals.unverifiedMinor)} was recorded by staff and has not been confirmed by the payment provider.</div>`
      : '';
  const owed = r.totals.outstandingMinor > 0 && !request
    ? `<div class="banner due">Balance outstanding: ${money(r.totals.outstandingMinor)}</div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${e(r.title)} ${e(r.number)}</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "Segoe UI", Arial, sans-serif; color: #1a1a1a; font-size: 14px; margin: 0; }
  .doc { max-width: 720px; margin: 0 auto; }
  header { border-bottom: 3px solid #1a1a1a; padding-bottom: 12px; margin-bottom: 14px; }
  h1 { font-size: 26px; margin: 0; } h2 { font-size: 19px; margin: 14px 0 4px; letter-spacing: .5px; }
  .muted { color: #555; } .meta { display: flex; flex-wrap: wrap; gap: 4px 24px; margin: 6px 0 12px; }
  .banner { padding: 10px 12px; border-radius: 6px; font-weight: 700; margin: 10px 0; }
  .banner.warn { background: #fff3cd; border: 2px solid #b58100; } .banner.due { background: #fde2e1; border: 2px solid #b3261e; }
  table { width: 100%; border-collapse: collapse; margin: 6px 0 14px; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #ddd; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; color: #555; } td.n, th.n { text-align: right; white-space: nowrap; }
  .ok { color: #11663a; font-weight: 700; } .warn { color: #8a5a00; font-weight: 700; }
  tr { break-inside: avoid; } thead { display: table-header-group; }
  .totals td { border: 0; padding: 4px 6px; } .totals .grand td { font-size: 18px; font-weight: 800; border-top: 2px solid #1a1a1a; }
  footer { margin-top: 18px; font-size: 12px; color: #555; border-top: 1px solid #ddd; padding-top: 8px; }
</style></head><body><div class="doc">
<header>
  <h1>${e(r.business.name)}</h1>
  ${r.business.branch ? `<div>${e(r.business.branch)}</div>` : ''}
  ${r.business.kraPin ? `<div class="muted">PIN: ${e(r.business.kraPin)}</div>` : ''}
  ${r.business.phone ? `<div class="muted">Tel: ${e(r.business.phone)}</div>` : ''}
  <h2>${e(r.title)}</h2>
  <div class="meta"><span><b>No:</b> ${e(r.number)}</span><span><b>Issued:</b> ${e(stamp(r.issuedAt))}</span>
  ${r.customer?.name ? `<span><b>Customer:</b> ${e(r.customer.name)}</span>` : ''}${r.customer?.phone ? `<span><b>Phone:</b> ${e(r.customer.phone)}</span>` : ''}
  ${r.group ? `<span><b>For:</b> ${e(r.group)}</span>` : ''}${r.period?.from && r.period?.to ? `<span><b>Period:</b> ${e(day(r.period.from))}${day(r.period.from) === day(r.period.to) ? '' : ` – ${e(day(r.period.to))}`}</span>` : ''}
  <span><b>Orders:</b> ${r.invoices.length}</span></div>
</header>
${banner}${owed}
<table><thead><tr><th>Invoice</th><th class="n">Invoice amount</th>${request ? '' : '<th class="n">Paid</th>'}<th class="n">Outstanding</th></tr></thead><tbody>
${r.invoices.map(i => `<tr><td>${e(i.invoiceNumber)}${i.description ? `<div class="muted">${e(i.description)}</div>` : ''}</td><td class="n">${money(i.totalMinor)}</td>${request ? '' : `<td class="n">${money(i.allocatedMinor)}</td>`}<td class="n">${money(i.outstandingMinor)}</td></tr>`).join('')}
</tbody></table>
${r.items.length ? `<table><thead><tr><th>Item</th><th class="n">Total quantity</th><th class="n">Total amount</th></tr></thead><tbody>
${r.items.map(i => `<tr><td>${e(i.name)}</td><td class="n">${e(i.qty.toLocaleString('en-KE'))}</td><td class="n">${money(i.amountMinor)}</td></tr>`).join('')}
<tr><td><b>Items total</b>${r.itemsMinor !== r.totals.invoicedMinor ? `<div class="muted">Bill-level charges or discounts make the invoiced total ${money(r.totals.invoicedMinor)}.</div>` : ''}</td><td></td><td class="n"><b>${money(r.itemsMinor)}</b></td></tr>
</tbody></table>` : ''}
${request ? '' : `<table><thead><tr><th>Payment reference</th><th>Method / status</th><th>Paid at</th><th class="n">Amount</th></tr></thead><tbody>
${r.payments.map(p => `<tr><td><b>${e(p.reference)}</b><div class="muted">${e(p.invoiceNumbers.join(', '))}</div></td><td>${e(p.methodLabel)}<div>${status(p)}</div></td><td>${e(stamp(p.paidAt))}</td><td class="n">${money(p.amountMinor)}</td></tr>`).join('')}
</tbody></table>`}
<table class="totals"><tbody>
<tr><td>Total invoiced (${r.invoices.length} invoice${r.invoices.length === 1 ? '' : 's'})</td><td class="n">${money(r.totals.invoicedMinor)}</td></tr>
${request ? `<tr class="grand"><td>Amount due</td><td class="n">${money(r.totals.outstandingMinor)}</td></tr>` : `
${r.totals.confirmedMinor ? `<tr><td>Received — confirmed by provider</td><td class="n">${money(r.totals.confirmedMinor)}</td></tr>` : ''}
${r.totals.cashMinor ? `<tr><td>Received — cash</td><td class="n">${money(r.totals.cashMinor)}</td></tr>` : ''}
${r.totals.unverifiedMinor ? `<tr><td>Recorded — unverified</td><td class="n">${money(r.totals.unverifiedMinor)}</td></tr>` : ''}
${r.methods.length > 1 ? r.methods.map(([label, minor]) => `<tr><td class="muted">By ${e(label)}</td><td class="n muted">${money(minor)}</td></tr>`).join('') : ''}
<tr class="grand"><td>${r.totals.unverifiedMinor ? 'Total recorded' : 'Total paid'}</td><td class="n">${money(r.totals.verifiedMinor + r.totals.unverifiedMinor)}</td></tr>
${r.totals.outstandingMinor ? `<tr><td><b>Balance outstanding</b></td><td class="n"><b>${money(r.totals.outstandingMinor)}</b></td></tr>` : ''}`}
</tbody></table>
<footer>Soft copy issued from the business's payment records. ${r.title === 'CONSOLIDATED PAYMENT RECEIPT' ? 'A consolidated receipt for the orders listed, not an individual fiscal invoice. ' : ''}${request ? 'This is a request for payment, not proof of payment.' : 'This is not a KRA ETR tax invoice.'} Amounts in Kenya Shillings.</footer>
</div></body></html>`;
}
