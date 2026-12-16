import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarDays, monthRange, moveMonth, selectRangeDay, periodText } from './period-picker.js';

test('the calendar is six Monday-first weeks and months wrap across years', () => {
  const days = calendarDays('2026-12');
  assert.equal(days.length, 42);
  assert.equal(days[0], '2026-11-30');
  assert.equal(days[1], '2026-12-01');
  assert.deepEqual(monthRange('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
  assert.equal(moveMonth('2026-12', 1), '2027-01');
  assert.equal(moveMonth('2026-01', -1), '2025-12');
});

test('two taps make a range in either order; a third starts again', () => {
  let range = selectRangeDay({ from: '', to: '' }, '2026-12-10');
  assert.deepEqual(range, { from: '2026-12-10', to: '' });
  range = selectRangeDay(range, '2026-12-04');
  assert.deepEqual(range, { from: '2026-12-04', to: '2026-12-10' });
  assert.deepEqual(selectRangeDay(range, '2026-12-20'), { from: '2026-12-20', to: '' });
});

test('the button names the period plainly', () => {
  assert.equal(periodText({ from: '', to: '' }), 'All dates');
  assert.match(periodText({ from: '2026-12-16', to: '2026-12-16' }), /16 Dec 2026/);
  assert.match(periodText({ from: '2026-12-30', to: '2027-01-02' }), /30 Dec 2026 – 2 Jan 2027/);
});
