import test from 'node:test';
import assert from 'node:assert/strict';
import { paidStkAmounts, recordedCodeTotals, stkAmountCheck } from './payment-evidence.js';
import { resolveBills, receiptInputFor } from './bill-resolution.js';
import { financialSnapshot, paymentAttemptLabel } from './financial-snapshot.js';
import { renderReceiptDocument } from './receipt-document.js';

// Synthetic records only. A typed M-Pesa code is confirmed by Safaricom's STK
// result only when the provider's amount equals what was recorded for the code.
const T = 'tenant';
const at = '2026-12-09T10:00:00Z';
const from = Date.parse('2026-12-09T00:00:00Z');
const to = Date.parse('2026-12-09T23:59:59Z');
const business = { name: 'Demo Grill & Bar' };
const sale = (id, kes) => ({ id, tenantId: T, invoiceNumber: `INV-${id}`, status: 'completed', totalMinor: kes * 100, soldAt: at });
const typed = (id, saleId, kes, extra = {}) => ({ id, tenantId: T, saleId, method: 'mpesa', reference: 'CODE000001', amountMinor: kes * 100,
  status: 'completed', verified: false, paidAt: at, ...extra });
const stk = (status, kes, extra = {}) => ({ id: `a-${status}-${kes}`, tenantId: T, status, receipt: 'CODE000001', requestedAt: at, completedAt: at,
  ...(kes == null ? {} : { amountMinor: kes * 100 }), ...extra });

/** Both screens and the Receipt Centre, for one set of records. */
function view({ sales, payments, attempts }) {
  const bills = resolveBills({ tenantId: T, sales, payments, attempts, nowMs: Date.parse(at) + 60_000 });
  const report = financialSnapshot({ tenantId: T, from, to, serverSales: sales, serverPayments: payments, attempts, nowMs: Date.parse(at) + 60_000 });
  const row = report.transactions.find(r => r.status === 'SUCCESS' && String(r.reference).toUpperCase() === 'CODE000001');
  let document;
  try { document = renderReceiptDocument(receiptInputFor([bills[0]], bills, { kind: 'receipt', business })); }
  catch (error) { document = `REFUSED: ${error.message}`; }
  return { bill: bills[0], row, label: paymentAttemptLabel(row), report, document };
}
const one = (payment, attempts) => view({ sales: [sale('s1', 500)], payments: [payment], attempts });

test('typed KES 500 with a paid STK result for KES 500 is CONFIRMED everywhere', () => {
  const v = one(typed('p1', 's1', 500), [stk('paid', 500)]);
  assert.equal(v.bill.paid[0].evidence, 'confirmed');
  assert.equal(v.bill.state, 'PAID_VERIFIED');
  assert.equal(v.label, 'CONFIRMED');
  assert.match(v.document, /M-Pesa<div><span class="ok">CONFIRMED/);
  assert.match(v.document, /Total paid<\/td><td class="n">KES 500\.00/);
});

for (const providerKes of [450, 550]) {
  test(`typed KES 500 with a paid STK result for KES ${providerKes}: unverified, manager review, both amounts shown`, () => {
    const v = one(typed('p1', 's1', 500), [stk('paid', providerKes)]);
    const provider = `KES ${providerKes}.00`;
    // Bill Resolution: never confirmed, review with both amounts.
    assert.equal(v.bill.paid[0].evidence, 'recorded');
    assert.equal(v.bill.paid[0].stkCheck, 'mismatch');
    assert.equal(v.bill.state, 'NEEDS_REVIEW');
    const reason = v.bill.reasons.find(r => r.includes('provider-confirmed amount differs'));
    assert.ok(reason, v.bill.reasons.join(' | '));
    assert.ok(reason.includes(provider) && reason.includes('KES 500.00'), reason);
    // Receipt Centre: refused, so KES 500 is never printed as confirmed.
    assert.match(v.document, /^REFUSED: .*needs manager review/);
    // Transactions: same evidence, both amounts, and the recorded amount is not silently replaced.
    assert.equal(v.row.evidence, 'recorded');
    assert.match(v.label, new RegExp(`^RECORDED — UNVERIFIED — AMOUNT MISMATCH: RECORDED KES 500\\.00, M-PESA CONFIRMED ${provider.replace('.', '\\.')} — REVIEW$`));
    assert.equal(v.row.amount, 500);
    assert.equal(v.row.recorded_amount_minor, 50000);
    assert.equal(v.row.provider_amount_minor, providerKes * 100);
    assert.doesNotMatch(v.label, /^CONFIRMED/);
  });
}

test('failed, pending, different-code and amount-less STK results never confirm a typed code', () => {
  const cases = [
    ['failed STK', [stk('failed', 500)]],
    ['pending STK', [stk('pending', 500)]],
    ['ambiguous STK', [stk('ambiguous', 500)]],
    ['different code', [stk('paid', 500, { receipt: 'OTHER00001' })]],
    ['paid with no amount', [stk('paid', null)]],
    ['paid results that disagree', [stk('paid', 500), stk('paid', 450, { id: 'a-second' })]],
  ];
  for (const [what, attempts] of cases) {
    const v = one(typed('p1', 's1', 500), attempts);
    assert.equal(v.bill.paid[0].evidence, 'recorded', `Bill Resolution: ${what}`);
    assert.equal(v.row.evidence, 'recorded', `Transactions: ${what}`);
    assert.doesNotMatch(v.label, /^CONFIRMED/, what);
    assert.ok(!v.bill.reasons.some(r => r.includes('provider-confirmed amount differs')), `no mismatch claimed without a usable amount: ${what}`);
    if (!['pending STK', 'ambiguous STK'].includes(what)) assert.doesNotMatch(v.document, /CONFIRMED</, what);
  }
});

test('without STK evidence the existing rules are unchanged', () => {
  const evidence = extra => one(typed('p1', 's1', 500, extra), []);
  assert.equal(evidence({ verified: true }).bill.paid[0].evidence, 'confirmed');
  assert.equal(evidence({ verified: undefined, providerTransactionId: 'CODE000001' }).bill.paid[0].evidence, 'confirmed');
  assert.equal(evidence({ verified: undefined }).bill.paid[0].evidence, 'recorded');
  assert.equal(evidence({}).bill.paid[0].evidence, 'recorded', 'explicit false');
  for (const extra of [{ verified: true }, { verified: undefined, providerTransactionId: 'CODE000001' }, { verified: undefined }, {}]) {
    const v = evidence(extra);
    assert.equal(v.row.evidence, v.bill.paid[0].evidence, JSON.stringify(extra));
  }
});

test('a server-verified payment keeps its evidence, but a different STK amount still goes to review', () => {
  const v = one(typed('p1', 's1', 500, { verified: true }), [stk('paid', 450)]);
  assert.equal(v.bill.paid[0].evidence, 'confirmed', 'the existing server proof is not weakened');
  assert.equal(v.bill.state, 'NEEDS_REVIEW');
  assert.match(v.document, /^REFUSED: .*needs manager review/);
  assert.match(v.label, /AMOUNT MISMATCH: RECORDED KES 500\.00, M-PESA CONFIRMED KES 450\.00/);
});

test('a shared allocation is checked against its recorded receipt total, not one portion', () => {
  const sales = [sale('s1', 600), sale('s2', 400)];
  const portions = [typed('p1', 's1', 600, { receiptAllocationId: 'alloc-1', receiptLimitMinor: 100000 }),
    typed('p2', 's2', 400, { receiptAllocationId: 'alloc-1', receiptLimitMinor: 100000 })];
  const match = view({ sales, payments: portions, attempts: [stk('paid', 1000)] });
  assert.equal(match.bill.paid[0].evidence, 'confirmed');
  assert.equal(match.bill.state, 'PAID_VERIFIED');
  assert.equal(match.label, 'CONFIRMED');
  assert.match(match.document, /Total paid<\/td><td class="n">KES 1,000\.00/);
  const differ = view({ sales, payments: portions, attempts: [stk('paid', 900)] });
  assert.equal(differ.bill.paid[0].evidence, 'recorded');
  assert.equal(differ.bill.state, 'NEEDS_REVIEW');
  assert.ok(differ.bill.reasons.some(r => r.includes('KES 900.00') && r.includes('KES 1,000.00')));
});

test('a duplicated code is still flagged and never confirmed by an STK result', () => {
  const sales = [sale('s1', 500), sale('s2', 500)];
  const v = view({ sales, payments: [typed('p1', 's1', 500), typed('p2', 's2', 500)], attempts: [stk('paid', 500)] });
  assert.equal(v.bill.paid[0].evidence, 'recorded');
  assert.equal(v.bill.state, 'NEEDS_REVIEW');
  assert.ok(v.bill.reasons.some(r => /recorded as 2 separate payments/.test(r)));
  assert.match(v.document, /^REFUSED/);
});

test('helpers: provider amounts, recorded totals and the comparison stay in whole cents', () => {
  const amounts = paidStkAmounts([stk('paid', 500), stk('failed', 300, { receipt: 'FAILED0001' }), stk('paid', null, { receipt: 'NOAMOUNT01' }),
    stk('paid', 500, { id: 'dup' }), stk('paid', null, { receipt: 'FRACTION01', amountMinor: 450.5 })]);
  assert.equal(amounts.get('CODE000001'), 50000);
  assert.equal(amounts.has('FAILED0001'), false);
  assert.equal(amounts.get('NOAMOUNT01'), null);
  assert.equal(amounts.get('FRACTION01'), null, 'a non-integer amount is not an amount');
  const rows = [typed('p1', 's1', 500), { ...typed('p2', 's2', 300), reference: 'SPLIT00001', receiptAllocationId: 'x', receiptLimitMinor: 80000 },
    { ...typed('p3', 's3', 500), reference: 'SPLIT00001', receiptAllocationId: 'x', receiptLimitMinor: 80000 }, { ...typed('p4', 's4', 100), method: 'cash' }];
  const totals = recordedCodeTotals(rows);
  assert.equal(totals.get(rows[0]), 50000);
  assert.equal(totals.get(rows[1]), 80000, 'the claim limit, not the sum of portions');
  assert.equal(totals.has(rows[3]), false, 'cash has no M-Pesa code total');
  assert.equal(stkAmountCheck('CODE000001', 50000, amounts), 'match');
  assert.equal(stkAmountCheck('CODE000001', 49999, amounts), 'mismatch', 'one cent is a difference');
  assert.equal(stkAmountCheck('NOAMOUNT01', 50000, amounts), 'unknown');
  assert.equal(stkAmountCheck('CODE000001', null, amounts), 'unknown');
  assert.equal(stkAmountCheck('UNKNOWN001', 50000, amounts), 'none');
  assert.equal(stkAmountCheck('', 50000, amounts), 'none');
});
