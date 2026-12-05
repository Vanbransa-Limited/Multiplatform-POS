import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { airtelReference } from './tender.js';
import { manualReceipt } from './manual-receipt.js';

// orders.js is a browser view, so its Airtel wiring is run here the same way
// stk-recovery-wiring.test.mjs runs settleByStk: the real method, stubbed edges.
const orders = (await readFile(new URL('../ui/orders.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const body = orders.slice(orders.indexOf('  async performSettlement('), orders.indexOf('\n  /**', orders.indexOf('  async performSettlement(')))
  .replace('async performSettlement(', 'async function performSettlement(');

function performSettlement({ enabled = true, settleSale, claimSalePayment = async () => ({ dueMinor: 30000 }), mpesaChecks = [] }) {
  return new Function('airtelIsEnabled', 'airtelReference', 'manualReceipt', 'cashIsEnabled', 'claimSalePayment', 'DEVICE_ID', 'settleSale', 'freeSettledTab', `return ${body};`)(
    () => enabled, airtelReference, (...args) => { mpesaChecks.push(args); return manualReceipt(...args); }, () => true,
    claimSalePayment, 'device', settleSale, async () => null);
}

function view(reference, rounds = [{ id: 'r1', sale_uuid: 'uuid-1', synced_at: 'server' }], dues = [30000]) {
  const nodes = new Map();
  const querySelector = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: selector === '#settle-reference' ? reference : '', textContent: '' });
    return nodes.get(selector);
  };
  const recorded = [];
  return { container: { querySelector }, settleMethod: 'airtel_money', settleRequestId: 'checkout-1',
    settleTarget: () => ({ dueMinor: dues.reduce((a, b) => a + b, 0), branchId: 'b1' }), settleRounds: async () => rounds,
    roundOutstandingMinor: async round => dues[rounds.indexOf(round)] ?? 0,
    recordSettlementLocally: async (round, result) => recorded.push([round.id, result.method]),
    settleRoundLocally: async () => { throw new Error('an Airtel ID is never settled on the device alone'); },
    pushSettledRounds: async () => ({ ok: true }), loadPosOrders: async () => {}, renderCustomerBoard() {}, hideModal() {}, openInvoiceModal: async () => {},
    // The M-Pesa receipt check is inert for Airtel; it is exercised in mpesa-receipt-check.test.mjs.
    syncSettleConfirm() {}, receiptCheck: { reset() {}, refresh: async () => {} },
    message: () => nodes.get('#settle-message').textContent, recorded };
}

test('the Airtel card is offered only when the business accepts Airtel, and rechecked on every open', () => {
  const card = orders.split('\n').find(line => line.includes('data-settle-method="airtel_money"'));
  const render = enabled => new Function('airtelIsEnabled', `return \`${card}\`;`)(() => enabled);
  assert.doesNotMatch(render(true), /hidden/);
  assert.match(render(false), /hidden/);
  assert.match(orders, /\[data-settle-method="airtel_money"\]'\)\s*\.forEach\(\(card\) => \{ card\.hidden = !airtelIsEnabled\(\); \}\)/);
  assert.match(orders, /airtel_money: 'Airtel Money transaction ID'/);
});

test('an Airtel payment settles each saved round as airtel_money, without the M-Pesa check', async () => {
  const calls = [], mpesaChecks = [];
  const rounds = [{ id: 'r1', sale_uuid: 'uuid-1', synced_at: 'server' }, { id: 'r2', sale_uuid: 'uuid-2', synced_at: 'server' }];
  const v = view(' tst4irtel91 ', rounds, [20000, 10000]);
  await performSettlement({ mpesaChecks, settleSale: async input => { calls.push(input); return { method: input.method, settledMinor: input.saleUuid === 'uuid-1' ? 20000 : 10000 }; } }).call(v, {});
  assert.equal(mpesaChecks.length, 0);
  assert.deepEqual(calls.map(c => [c.method, c.reference, c.checkoutId, c.requestId]), [
    ['airtel_money', 'TST4IRTEL91', 'checkout-1', 'checkout-1-0'],
    ['airtel_money', 'TST4IRTEL91', 'checkout-1', 'checkout-1-1'],
  ]);
  assert.deepEqual(v.recorded, [['r1', 'airtel_money'], ['r2', 'airtel_money']]);
  assert.match(v.message(), /Bill fully paid/);
});

test('a retried Airtel settlement reuses the same request ids, so the server returns the first one', async () => {
  const ids = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    await performSettlement({ settleSale: async input => { ids.push(input.requestId); if (attempt === 0) throw new Error('network lost'); return { method: 'airtel_money', settledMinor: 30000 }; } })
      .call(view('TST4IRTEL91'), {});
  }
  assert.deepEqual(ids, ['checkout-1-0', 'checkout-1-0']);
});

test('Airtel is refused before any claim or settlement when disabled, malformed, blank or unsaved', async () => {
  const cases = [
    [{ enabled: false }, 'TST4IRTEL91', undefined, /not enabled Airtel Money/],
    [{}, '', undefined, /Airtel Money transaction ID/],
    [{}, 'TST-4IRTEL', undefined, /Airtel Money transaction ID/],
    [{}, 'SHORT1', undefined, /Airtel Money transaction ID/],
    [{}, 'TST4IRTEL91', [{ id: 'r1', sale_uuid: 'uuid-1', synced_at: null }], /Reconnect and save every round/],
  ];
  for (const [options, reference, rounds, error] of cases) {
    let touched = 0;
    const v = view(reference, rounds);
    await performSettlement({ ...options, claimSalePayment: async () => { touched++; return { dueMinor: 30000 }; }, settleSale: async () => { touched++; } }).call(v, {});
    assert.equal(touched, 0, String(error));
    assert.match(v.message(), error);
  }
});

test('the server refusal for a reused Airtel ID is shown to the cashier and nothing is recorded', async () => {
  const v = view('TST4IRTEL91');
  await performSettlement({ settleSale: async () => { throw new Error('This Airtel Money transaction ID has already been recorded for another payment.'); } }).call(v, {});
  assert.match(v.message(), /already been recorded/);
  assert.deepEqual(v.recorded, []);
});

test('Airtel counts as enabled only when the business settings, cached at boot, list it', async () => {
  // payment-settings.js imports './firebase' without an extension, so its real source is loaded with both imports stubbed.
  const source = (await readFile(new URL('./payment-settings.js', import.meta.url), 'utf8'))
    .replace(/^import .*$/gm, '')
    .replace(/^/, 'const { tenantStorage, getFirebase, currentClaims } = globalThis.__paymentSettingsStubs;\n');
  const store = new Map();
  let accepted = ['cash', 'airtel_money'];
  globalThis.__paymentSettingsStubs = {
    tenantStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
    currentClaims: async () => ({ tenant_id: 't1' }),
    getFirebase: async () => ({ dbInstance: {}, firestore: { doc: () => ({}),
      getDoc: async () => ({ exists: () => true, data: () => ({ cashEnabled: true, acceptedPaymentMethods: accepted }) }) } }),
  };
  const settings = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  assert.equal(settings.airtelIsEnabled(), false, 'nothing cached yet');
  store.set('pos_accepted_methods', 'not json');
  assert.equal(settings.airtelIsEnabled(), false);
  await settings.pullPaymentSettings();
  assert.equal(settings.airtelIsEnabled(), true, 'boot pull caches the accepted methods');
  accepted = ['cash', 'mpesa'];
  await settings.pullPaymentSettings();
  assert.equal(settings.airtelIsEnabled(), false, 'turning Airtel off reaches the till on the next pull');
  delete globalThis.__paymentSettingsStubs;
});
