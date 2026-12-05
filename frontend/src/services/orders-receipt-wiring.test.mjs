import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { airtelReference } from './tender.js';
import { kes } from './mpesa-receipt-check.js';

// orders.js is a browser view: its real performSettlement runs here with stubbed edges,
// as airtel-settlement.test.mjs does. Codes and bills are invented fixtures.
const orders = (await readFile(new URL('../ui/orders.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const body = orders.slice(orders.indexOf('  async performSettlement('), orders.indexOf('\n  /**', orders.indexOf('  async performSettlement(')))
  .replace('async performSettlement(', 'async function performSettlement(');

function settleByCode({ submission, settleResults = [] }) {
  const claims = [], settles = [], notices = [], resets = [];
  const nodes = new Map();
  const querySelector = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, { value: selector === '#settle-reference' ? 'testb00001' : '', textContent: '' });
    return nodes.get(selector);
  };
  const rounds = [{ id: 'r1', sale_uuid: 'uuid-1', synced_at: 'server' }];
  const view = { container: { querySelector }, settleMethod: 'mpesa', settleRequestId: 'checkout-1',
    settleTarget: () => ({ dueMinor: 1000000, branchId: 'b1', ref: 'INV-TEST-004226' }), settleRounds: async () => rounds,
    roundOutstandingMinor: async () => 1000000, recordSettlementLocally: async () => {}, settleRoundLocally: async () => { throw new Error('M-Pesa is never settled on the device alone'); },
    pushSettledRounds: async () => ({ ok: true }), loadPosOrders: async () => {}, renderCustomerBoard() {}, hideModal() {}, openInvoiceModal: async () => {},
    syncSettleConfirm() {}, receiptCheck: { submission, reset: () => resets.push(1), refresh: async () => {} } };
  const run = new Function('airtelIsEnabled', 'airtelReference', 'cashIsEnabled', 'claimSalePayment', 'DEVICE_ID', 'settleSale', 'freeSettledTab', 'kes', 'showNotification', `return ${body};`)(
    () => false, airtelReference, () => true,
    async (input) => { claims.push(input); return { dueMinor: 1000000 }; }, 'device',
    async (input) => { settles.push(input); return settleResults.shift(); }, async () => null, kes, (text) => notices.push(text));
  return { run: () => run.call(view, {}), claims, settles, notices, resets, message: () => nodes.get('#settle-message').textContent };
}

test('Orders reuses a known receipt by code alone: no receipt amount is sent and the remainder is reported', async () => {
  const t = settleByCode({ submission: async () => ({ reference: 'TESTB00001' }),
    settleResults: [{ method: 'mpesa', settledMinor: 600000, outstandingMinor: 400000, availableMinor: 0, reference: 'TESTB00001' }] });
  await t.run();
  assert.equal(t.claims.length, 1);
  assert.equal(t.settles[0].reference, 'TESTB00001');
  assert.equal('receiptAmountMinor' in t.settles[0], false);
  assert.equal(t.settles[0].requestId, 'checkout-1-TESTB00001-uuid-1', 'retries keep the same request id');
  assert.match(t.message(), /Applied KES 6000\.00\. KES 4000\.00 still due/);
  assert.equal(t.resets.length, 1, 'the paid code is cleared from the dialog');
});

test('Orders says what stays on a receipt that paid the whole bill', async () => {
  const t = settleByCode({ submission: async () => ({ reference: 'TESTB00001' }),
    settleResults: [{ method: 'mpesa', settledMinor: 1000000, outstandingMinor: 0, availableMinor: 200000, reference: 'TESTB00001' }] });
  await t.run();
  assert.match(t.message(), /Bill fully paid\. KES 2,000\.00 stays on TESTB00001 for another bill\./);
  assert.deepEqual(t.notices, ['KES 2,000.00 stays on TESTB00001 for another bill.']);
});

test('Orders stops a used-up receipt before reserving the bill, with a plain message', async () => {
  const t = settleByCode({ submission: async () => { throw new Error('This M-Pesa receipt has already been fully used. KES 300.00 was allocated to INV-TEST-004296. There is no remaining balance to apply.'); } });
  await t.run();
  assert.equal(t.claims.length, 0);
  assert.equal(t.settles.length, 0);
  assert.match(t.message(), /^This M-Pesa receipt has already been fully used\. KES 300\.00 was allocated to INV-TEST-004296\./);
});

test('a new receipt still sends the amount on its message exactly once', async () => {
  const t = settleByCode({ submission: async () => ({ reference: 'TESTN00001', receiptAmountMinor: 2657900 }),
    settleResults: [{ method: 'mpesa', settledMinor: 1000000, outstandingMinor: 0, availableMinor: 1657900, reference: 'TESTN00001' }] });
  await t.run();
  assert.equal(t.settles[0].receiptAmountMinor, 2657900);
});
