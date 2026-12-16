const test = require('node:test');
const assert = require('node:assert/strict');
const { unclaimedRows, maskPayer, listUnclaimedMpesa } = require('../lib/modules/mpesa/unclaimed');

const at = (iso) => ({ toMillis: () => Date.parse(iso) });
const event = (code, kes, iso, extra = {}) => ({ providerTransactionId: code, receivedAt: at(iso), payload: { amountMinor: kes * 100, msisdn: '254712345678' }, ...extra });
const since = Date.parse('2026-12-01T00:00:00Z');

test('lists money that arrived and is not fully on a bill, newest first', () => {
  const rows = unclaimedRows([
    event('UKAAAAAAA1', 800, '2026-12-10T10:00:00Z'),
    event('UKBBBBBBB2', 2000, '2026-12-12T10:00:00Z'),
    event('UKCCCCCCC3', 500, '2026-12-11T10:00:00Z'),
  ], new Map([['UKAAAAAAA1', 80000], ['UKBBBBBBB2', 150000]]), since);
  assert.deepEqual(rows.map((r) => [r.code, r.leftMinor]), [['UKBBBBBBB2', 50000], ['UKCCCCCCC3', 50000]]);
  assert.equal(rows[0].usedMinor, 150000);
  assert.equal(rows[0].payer, '•••678');
});

test('skips quarantined, old, zero and repeated events', () => {
  const rows = unclaimedRows([
    event('UKQQQQQQQ1', 800, '2026-12-10T10:00:00Z', { disposition: 'quarantined' }),
    event('UKOLDOLDO1', 800, '2026-11-10T10:00:00Z'),
    event('UKZERO0000', 0, '2026-12-10T10:00:00Z'),
    event('UKDUPDUP01', 300, '2026-12-10T10:00:00Z'),
    event('ukdupdup01', 300, '2026-12-10T10:00:01Z'),
  ], new Map(), since);
  assert.deepEqual(rows.map((r) => r.code), ['UKDUPDUP01']);
});

test('a payer is never shown in full', () => {
  assert.equal(maskPayer('254712345678'), '•••678');
  assert.equal(maskPayer('abc'), '');
});

test('only an owner or manager can list unclaimed money', async () => {
  const cashier = { auth: { uid: 'u', token: { tenant_id: 't1', staff_id: 's1', staff_role: 'cashier' } }, data: {} };
  await assert.rejects(listUnclaimedMpesa.run(cashier), /Only an owner or manager can see unclaimed M-Pesa payments/);
});
