const test = require('node:test');
const assert = require('node:assert/strict');
const { parseReviewInput, maskDigits, REVIEW_OUTCOMES } = require('../lib/modules/sales/bill-review');

const ok = { requestId: 'review-0123456789abcdef', saleIds: ['sale-b', 'sale-a'], outcome: 'confirmed_paid', note: 'Checked the statement' };

test('accepts the six approved outcomes and sorts bill ids', () => {
  assert.deepEqual([...REVIEW_OUTCOMES].sort(), ['confirmed_paid', 'confirmed_unpaid', 'customer_informed', 'duplicate_confirmed', 'escalate_to_owner', 'not_duplicate']);
  for (const outcome of REVIEW_OUTCOMES) assert.equal(parseReviewInput({ ...ok, outcome }).outcome, outcome);
  assert.deepEqual(parseReviewInput(ok).saleIds, ['sale-a', 'sale-b']);
});

test('refuses bad outcomes, bill lists, request ids and long notes', () => {
  const bad = (patch, pattern) => assert.throws(() => parseReviewInput({ ...ok, ...patch }), pattern);
  for (const outcome of ['paid', 'mark_paid', '', undefined]) bad({ outcome }, /review outcomes/);
  bad({ saleIds: [] }, /between 1 and 20/);
  bad({ saleIds: Array.from({ length: 21 }, (_, i) => `s${i}`) }, /between 1 and 20/);
  bad({ saleIds: 'sale-a' }, /between 1 and 20/);
  bad({ saleIds: ['sale-a', 'sale-a'] }, /listed twice/);
  bad({ saleIds: ['../payments/x'] }, /letters, numbers/);
  bad({ requestId: 'short' }, /at least 16/);
  bad({ requestId: 'has spaces in it 123' }, /letters, numbers/);
  bad({ note: 'x'.repeat(501) }, /at most 500/);
  assert.doesNotThrow(() => parseReviewInput({ ...ok, note: 'x'.repeat(500), saleIds: Array.from({ length: 20 }, (_, i) => `s${i}`) }));
  assert.throws(() => parseReviewInput(null), /must be an object/);
});

test('masks runs of nine or more digits and leaves codes and amounts alone', () => {
  assert.equal(maskDigits('Customer 0712345678 called'), 'Customer •••678 called');
  assert.equal(maskDigits('+254 712 345 678'), '+•••678');
  assert.equal(maskDigits('0712-345-678'), '•••678');
  assert.equal(maskDigits('Paid KES 7250 via UL7NX5HNH4 on 12345678'), 'Paid KES 7250 via UL7NX5HNH4 on 12345678');
  assert.equal(parseReviewInput({ ...ok, note: 'phone 0700000123' }).note, 'phone •••123');
});
