import test from 'node:test';
import assert from 'node:assert/strict';
import { createReceiptCheck, exhaustedMessage, kes, receiptSummaryHtml, receiptView } from './mpesa-receipt-check.js';
import { withoutStatusSuffix } from './callable-error.js';

// Invented fixture codes and bills mirroring the 4-5 Dec 2026 field reports.
const table5 = { reference: 'TESTEX0700', status: 'exhausted', receivedMinor: 70000, allocatedMinor: 70000, availableMinor: 0,
  verified: false, allocations: [{ bill: 'INV-TEST-004280', amountMinor: 70000 }], moreAllocations: 0 };
const table6 = { ...table5, reference: 'TESTEX0300', receivedMinor: 30000, allocatedMinor: 30000,
  allocations: [{ bill: 'INV-TEST-004296', amountMinor: 30000 }] };
const reusable = { reference: 'TESTB00001', status: 'available', receivedMinor: 2657900, allocatedMinor: 2057900, availableMinor: 600000,
  verified: false, allocations: [{ bill: 'INV-TEST-004223', amountMinor: 2057900 }], moreAllocations: 0 };

function element(value = '') {
  const listeners = {}, classes = new Set();
  return { value, innerHTML: '', listeners,
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: (name) => classes.has(name) },
    addEventListener: (type, fn) => { listeners[type] = fn; } };
}
function setup(lookup, { due = 600000 } = {}) {
  const codeInput = element(), amountInput = element(), amountWrap = element(), panel = element();
  const states = [];
  const check = createReceiptCheck({ lookup, branchId: () => 'branch-1', dueMinor: () => due, invoice: () => 'INV-TEST-004226',
    codeInput, amountInput, amountWrap, panel, onChange: (state) => states.push(state.status), debounceMs: 0 });
  return { check, codeInput, amountInput, amountWrap, panel, states };
}

test('a fully used receipt is recognised, explained with its bill and cannot be submitted (Table 5 and Table 6)', async () => {
  for (const [fixture, text] of [[table5, 'KES 700.00 was allocated to INV-TEST-004280'], [table6, 'KES 300.00 was allocated to INV-TEST-004296']]) {
    const { check, codeInput, amountWrap, panel } = setup(async () => fixture);
    codeInput.value = ` ${fixture.reference.toLowerCase()} `;
    await check.refresh();
    assert.equal(check.state().status, 'exhausted');
    assert.equal(check.canSubmit(), false);
    assert.equal(amountWrap.classList.contains('hidden'), true, 'no amount to retype');
    assert.match(panel.innerHTML, /Fully used/);
    assert.match(panel.innerHTML, new RegExp(text.split(' was')[1].trim()));
    assert.doesNotMatch(panel.innerHTML, /\[400\]/);
    await assert.rejects(check.submission('700'), (error) => {
      assert.equal(error.message, `This M-Pesa receipt has already been fully used. ${text}. There is no remaining balance to apply.`);
      return true;
    });
  }
});

test('a partly used receipt shows its balance and pays by code alone: the original amount is never asked again', async () => {
  const calls = [];
  const { check, codeInput, amountWrap, panel } = setup(async (input) => { calls.push(input); return reusable; });
  codeInput.value = 'testb00001';
  assert.deepEqual(await check.submission(''), { reference: 'TESTB00001' });
  assert.deepEqual(calls, [{ reference: 'TESTB00001', branchId: 'branch-1' }]);
  assert.equal(amountWrap.classList.contains('hidden'), true);
  assert.equal(check.canSubmit(), true);
  for (const text of ['KES 26,579.00', 'KES 20,579.00', 'KES 6,000.00', 'INV-TEST-004223', 'INV-TEST-004226 outstanding', 'Will be applied', 'Partly used']) {
    assert.ok(panel.innerHTML.includes(text), text);
  }
});

test('the amount applied is the smaller of the bill and the receipt balance', () => {
  assert.deepEqual(receiptView(reusable, 1000000), { status: 'available', needsAmount: false, canSubmit: true, applyMinor: 600000, availableMinor: 600000, leftAfterMinor: 0 });
  const view = receiptView(reusable, 400000);
  assert.deepEqual([view.applyMinor, view.leftAfterMinor], [400000, 200000]);
  assert.match(receiptSummaryHtml(reusable, view, { dueMinor: 400000 }), /KES 2,000\.00 stays on the receipt for another bill/);
  assert.equal(receiptView(reusable, 0).canSubmit, false, 'nothing owed, nothing to apply');
});

test('a new receipt asks for the amount on the message and sends it once', async () => {
  const { check, codeInput, amountWrap, panel } = setup(async (input) => ({ reference: input.reference, status: 'new' }));
  codeInput.value = 'TESTN00001';
  await check.refresh();
  assert.equal(amountWrap.classList.contains('hidden'), false);
  assert.match(panel.innerHTML, /New receipt/);
  assert.deepEqual(await check.submission('26579'), { reference: 'TESTN00001', receiptAmountMinor: 2657900 });
  await assert.rejects(check.submission(''), /Enter the amount on the M-Pesa receipt/);
});

test('a reply for a code the cashier has since changed is dropped, and nothing stale stays on screen', async () => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const { check, codeInput, panel } = setup(async (input) => (input.reference === 'TESTEX0700' ? slow : { reference: input.reference, status: 'new' }));
  codeInput.value = 'TESTEX0700';
  const first = check.refresh();
  codeInput.value = 'TESTN00002';
  codeInput.listeners.input();
  assert.equal(check.state().status, 'idle', 'the old balance is cleared as soon as the code changes');
  await check.refresh();
  release(table5);
  await first;
  assert.equal(check.state().status, 'new');
  assert.equal(check.state().reference, 'TESTN00002');
  assert.doesNotMatch(panel.innerHTML, /TESTEX0700/);
});

test('a network failure offers a retry and falls back to the typed amount; a server refusal blocks the payment', async () => {
  let fail = true;
  const { check, codeInput, panel, amountWrap } = setup(async () => {
    if (fail) throw new Error('The receipt service could not respond. Check your connection and retry. No payment was applied.');
    return reusable;
  });
  codeInput.value = 'TESTB00001';
  await check.refresh();
  assert.equal(check.state().status, 'unreachable');
  assert.equal(check.canSubmit(), true);
  assert.equal(amountWrap.classList.contains('hidden'), false);
  assert.match(panel.innerHTML, /data-receipt-retry/);
  fail = false;
  panel.listeners.click({ target: { closest: () => true } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(check.state().status, 'available');

  const refused = Object.assign(new Error('That receipt is registered to another branch.'), { code: 'functions/failed-precondition' });
  const other = setup(async () => { throw refused; });
  other.codeInput.value = 'TESTB00001';
  await other.check.refresh();
  assert.equal(other.check.state().status, 'refused');
  assert.equal(other.check.canSubmit(), false);
  await assert.rejects(other.check.submission('26579'), /another branch/);
});

test('an incomplete code shows nothing and reset clears everything', async () => {
  const { check, codeInput, amountInput, panel } = setup(async () => reusable);
  codeInput.value = 'TESTB0';
  await check.refresh();
  assert.equal(check.state().status, 'idle');
  assert.equal(panel.classList.contains('hidden'), true);
  codeInput.value = 'TESTB00001'; amountInput.value = '5';
  await check.refresh();
  check.reset();
  assert.deepEqual([check.state().status, codeInput.value, amountInput.value], ['idle', '', '']);
});

test('a field shared with other tenders stays quiet until M-Pesa is chosen, then shows the amount field', async () => {
  let mpesa = false, looked = 0;
  const codeInput = element('TESTB00001'), amountWrap = element(), panel = element();
  const check = createReceiptCheck({ lookup: async () => { looked++; return reusable; }, branchId: () => 'b1', active: () => mpesa,
    codeInput, amountWrap, panel, debounceMs: 0 });
  codeInput.listeners.input();
  await check.refresh();
  assert.equal(looked, 0, 'a bank reference is never looked up as an M-Pesa code');
  assert.equal(amountWrap.classList.contains('hidden'), true);
  assert.equal(panel.classList.contains('hidden'), true);
  assert.equal(check.canSubmit(), true, 'other tenders are not blocked');
  mpesa = true; codeInput.value = '';
  await check.refresh();
  assert.equal(amountWrap.classList.contains('hidden'), false, 'choosing M-Pesa with no code yet shows the amount field');
  codeInput.value = 'TESTB00001';
  await check.refresh();
  assert.equal(looked, 1);
  assert.equal(check.state().status, 'available');
});

test('cashier messages lose the SDK status suffix and money reads in shillings', () => {
  const error = withoutStatusSuffix(new Error('This reference already has a recorded total of KES 20579.00. Its amount cannot be changed here. [400]'));
  assert.equal(error.message, 'This reference already has a recorded total of KES 20579.00. Its amount cannot be changed here.');
  assert.equal(withoutStatusSuffix(new Error('Table [5] is busy')).message, 'Table [5] is busy');
  assert.equal(kes(2657900), 'KES 26,579.00');
  assert.equal(exhaustedMessage({ allocations: [{ bill: 'INV-A', amountMinor: 100 }, { bill: 'another bill', amountMinor: null }], moreAllocations: 2 }),
    'This M-Pesa receipt has already been fully used. It was used on INV-A (KES 1.00), another bill, 2 more bills. There is no remaining balance to apply.');
});
