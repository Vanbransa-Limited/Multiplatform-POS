/**
 * One button holds the period: presets, a whole month or a custom range on the
 * left, a month calendar on the right (one step at a time on phones).
 *
 * Ported from Mamazone's admin Finance PeriodPicker. Days are YYYY-MM-DD
 * strings and months YYYY-MM, so no time zone can move a day.
 */
import { escapeHtml as e } from '../services/print-receipt.js';

/* Calendar helpers. */
const utcDay = (day, offset = 0) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10); };
export const moveDay = (day, offset) => utcDay(day, offset);
export function moveMonth(month, offset) { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 7); }
export const monthRange = (month) => ({ from: `${month}-01`, to: utcDay(`${moveMonth(month, 1)}-01`, -1) });
/** Monday-first, six rows, including the neighbouring months' days. */
export function calendarDays(month) {
  const first = `${month}-01`;
  const offset = (new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7;
  return Array.from({ length: 42 }, (_, i) => utcDay(first, i - offset));
}
/** First click starts a range, the second closes it (either order). */
export function selectRangeDay(range, day) {
  if (!range.from || range.to) return { from: day, to: '' };
  return day < range.from ? { from: day, to: range.from } : { from: range.from, to: day };
}
export function kenyaDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
const short = (day, year) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
export function periodText({ from, to }) {
  if (!from && !to) return 'All dates';
  if (from === to || !to) return short(from, true);
  return `${short(from, from.slice(0, 4) !== to.slice(0, 4))} – ${short(to, true)}`;
}
const fullDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-KE', { dateStyle: 'full', timeZone: 'UTC' });
const monthName = (month) => new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-KE', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

const svg = (path, size = 17) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const ICON = {
  calendar: (s) => svg('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>', s),
  range: (s) => svg('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18M17 14h-6M13 18H7"/>', s),
  down: svg('<path d="m6 9 6 6 6-6"/>', 16),
  left: (s = 18) => svg('<path d="m15 18-6-6 6-6"/>', s),
  right: (s = 18) => svg('<path d="m9 18 6-6-6-6"/>', s),
  check: svg('<path d="M20 6 9 17l-5-5"/>', 16),
};

let uid = 0;

/**
 * presets: [[key, label]]; resolve(key) gives that preset's { from, to } now
 * ('' and '' for "all dates"). value: { preset } or { from, to }.
 * onChange({ preset, from, to }) runs when a period is chosen.
 */
export function createPeriodPicker({ presets, resolve, value, onChange, align = 'left' }) {
  const id = `period-${++uid}`;
  const el = document.createElement('div');
  el.className = `pp${align === 'right' ? ' pp-right' : ''}`;
  let current = normalise(value);
  let open = false, mode = 'presets', draft = { ...current }, today = kenyaDay(), month = today.slice(0, 7), focusedDay = null;

  function normalise(next) {
    if (next?.preset) { const range = resolve(next.preset); return { preset: next.preset, from: range.from, to: range.to }; }
    return { preset: null, from: next?.from || '', to: next?.to || '' };
  }
  const label = () => (current.preset ? presets.find(([key]) => key === current.preset)?.[1]
    : current.from && current.from.slice(0, 7) === current.to?.slice(0, 7) && monthRange(current.from.slice(0, 7)).from === current.from && monthRange(current.from.slice(0, 7)).to === current.to
      ? monthName(current.from.slice(0, 7)) : 'Custom range');

  function render() {
    const invalid = Boolean(draft.from && draft.to && draft.from > draft.to);
    const preferred = focusedDay ?? (draft.from || today);
    const tabDay = preferred.startsWith(month) ? preferred : `${month}-01`;
    const multiDay = Boolean(draft.from && draft.to && draft.from !== draft.to);
    const name = label();
    el.innerHTML = `<button type="button" class="pp-button" aria-expanded="${open}" aria-controls="${id}">
        ${ICON.calendar(17)}<span><strong>${e(name)}</strong><small>${e(periodText(current))}</small></span>${ICON.down}</button>
      ${open ? `<div id="${id}" class="pp-panel" role="group" aria-label="Choose a period" data-mode="${mode}">
        <ul class="pp-options">
          ${presets.map(([key, text]) => { const range = resolve(key); const on = mode === 'presets' && current.preset === key; return `<li><button type="button" data-pp-preset="${e(key)}" aria-pressed="${on}">${ICON.calendar(18)}<span><strong>${e(text)}</strong><small>${e(periodText(range))}</small></span>${on ? ICON.check : ICON.right(16)}</button></li>`; }).join('')}
          <li><button type="button" data-pp-mode="month" aria-pressed="${mode === 'month'}">${ICON.calendar(18)}<span><strong>Select month</strong><small>A whole calendar month</small></span>${ICON.right(16)}</button></li>
          <li><button type="button" data-pp-mode="range" aria-pressed="${mode === 'range' || (mode === 'presets' && !current.preset)}">${ICON.range(18)}<span><strong>Custom range</strong><small>${e(!current.preset ? periodText(current) : 'Pick a start and end date')}</small></span>${ICON.right(16)}</button></li>
        </ul>
        <form class="pp-calendar" novalidate>
          <button type="button" class="pp-back" data-pp-back>${ICON.left(16)}All periods</button>
          ${mode === 'month'
            ? `<label class="pp-field">Month<input type="month" data-pp-month value="${e(month)}"></label>`
            : `<div class="pp-dates"><label>From<input type="date" data-pp-from value="${e(draft.from)}" ${draft.to ? `max="${e(draft.to)}"` : ''}></label>
               <label>To<input type="date" data-pp-to value="${e(draft.to)}" ${draft.from ? `min="${e(draft.from)}"` : ''}></label></div>`}
          <div class="pp-monthnav">
            <button type="button" aria-label="Previous month" data-pp-nav="-1">${ICON.left()}</button>
            <strong aria-live="polite">${e(monthName(month))}</strong>
            <button type="button" aria-label="Next month" data-pp-nav="1">${ICON.right()}</button>
          </div>
          <div class="pp-grid" role="group" aria-label="Period, ${e(monthName(month))}">
            ${WEEKDAYS.map((d) => `<span aria-hidden="true">${d}</span>`).join('')}
            ${calendarDays(month).map((day) => {
              const edge = day === draft.from || day === draft.to;
              const inside = Boolean(draft.from && draft.to && day >= draft.from && day <= draft.to);
              return `<button type="button" data-date="${day}" data-edge="${edge}" data-start="${multiDay && day === draft.from}" data-end="${multiDay && day === draft.to}" data-in-range="${inside}" data-outside="${!day.startsWith(month)}"
                aria-label="${e(fullDay(day))}" aria-pressed="${edge || inside}" ${day === today ? 'aria-current="date"' : ''} tabindex="${day === tabDay ? 0 : -1}"><span>${Number(day.slice(8))}</span></button>`;
            }).join('')}
          </div>
          <p class="pp-note" role="${invalid ? 'alert' : 'status'}">${e(invalid ? 'End date must be on or after the start date.'
            : mode === 'month' ? `The whole month: ${periodText(draft)}`
              : !draft.from ? 'Tap a start date, then an end date.'
                : !draft.to ? `${periodText(draft)}. Tap an end date, or apply for this day only.` : periodText(draft))}</p>
          <button type="submit" class="pp-apply" ${invalid || !draft.from ? 'disabled' : ''}>Apply period</button>
        </form>
      </div>` : ''}`;
    if (focusedDay) el.querySelector(`[data-date="${focusedDay}"]`)?.focus();
  }

  const away = (event) => { if (!el.contains(event.target)) setOpen(false); };
  const key = (event) => { if (event.key === 'Escape' && open) { setOpen(false); el.querySelector('.pp-button')?.focus(); } };
  function setOpen(next) {
    open = next;
    if (open) {
      mode = 'presets'; draft = { from: current.from, to: current.to }; focusedDay = null; today = kenyaDay();
      month = (current.from || current.to || today).slice(0, 7);
      document.addEventListener('pointerdown', away); document.addEventListener('keydown', key);
    } else {
      document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', key);
    }
    render();
  }
  function choose(next) {
    current = normalise(next);
    setOpen(false);
    el.querySelector('.pp-button')?.focus();
    onChange?.({ ...current });
  }
  function pick(day) {
    month = day.slice(0, 7);
    if (mode === 'month') draft = monthRange(month);
    else { mode = 'range'; draft = selectRangeDay(draft, day); }
    focusedDay = day;
    render();
  }

  el.addEventListener('click', (event) => {
    const t = event.target;
    if (t.closest('.pp-button')) return setOpen(!open);
    const preset = t.closest('[data-pp-preset]')?.dataset.ppPreset;
    if (preset) return choose({ preset });
    const toMode = t.closest('[data-pp-mode]')?.dataset.ppMode;
    if (toMode) { mode = toMode; if (mode === 'month') draft = monthRange(month); return render(); }
    if (t.closest('[data-pp-back]')) { mode = 'presets'; return render(); }
    const nav = t.closest('[data-pp-nav]')?.dataset.ppNav;
    if (nav) { focusedDay = null; month = moveMonth(month, Number(nav)); if (mode === 'month') draft = monthRange(month); return render(); }
    const day = t.closest('[data-date]')?.dataset.date;
    if (day) pick(day);
  });
  el.addEventListener('change', (event) => {
    const t = event.target;
    if (t.matches('[data-pp-month]') && t.value) { month = t.value; draft = monthRange(month); }
    else if (t.matches('[data-pp-from], [data-pp-to]')) {
      mode = 'range'; focusedDay = null;
      draft = { ...draft, [t.matches('[data-pp-from]') ? 'from' : 'to']: t.value };
      if (t.value) month = t.value.slice(0, 7);
    } else return;
    render();
  });
  el.addEventListener('keydown', (event) => {
    const day = event.target.closest?.('[data-date]')?.dataset.date;
    if (!day) return;
    const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const weekday = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
    let next = offsets[event.key] ? moveDay(day, offsets[event.key]) : undefined;
    if (event.key === 'Home') next = moveDay(day, -weekday);
    if (event.key === 'End') next = moveDay(day, 6 - weekday);
    if (event.key === 'PageUp' || event.key === 'PageDown') next = `${moveMonth(day.slice(0, 7), event.key === 'PageUp' ? -1 : 1)}-01`;
    if (!next) return;
    event.preventDefault(); month = next.slice(0, 7); focusedDay = next; render();
  });
  el.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!draft.from || (draft.to && draft.from > draft.to)) return;
    choose({ from: draft.from, to: draft.to || draft.from });
  });

  render();
  return {
    el,
    get: () => ({ ...current }),
    /** Sets the period without calling onChange (a reset or a re-resolved preset). */
    set(next) { current = normalise(next); render(); },
    dispose() { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', key); el.remove(); },
  };
}
