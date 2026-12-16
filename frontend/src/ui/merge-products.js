import { escapeHtml as e } from '../services/print-receipt.js';
import { openSheet, openChoiceSheet, ICONS } from './bill-corrections.js';

/** House + Store on hand for each product, from this device's copy of the stock. */
const stockLine = (qty) => (qty?.size ? [...qty].map(([where, n]) => `${where.toLowerCase()} ${n}`).join(' · ') : 'no stock');

/**
 * Merge duplicates (owner/manager). The server's duplicate finder suggests
 * groups; nothing is merged until a group is opened and confirmed, and the
 * merge moves every House and Store balance onto the product kept.
 * `stock(productId)` gives a Map of location → qty for the label.
 */
export async function openMergeDuplicates({ call, stock, onDone }) {
  let groups;
  try {
    ({ groups = [] } = await call('dedupeProducts', { dryRun: true }));
  } catch (error) {
    throw new Error(error?.message || 'Duplicates could not be checked.');
  }
  if (!groups.length) return false;
  openChoiceSheet({
    icon: 'tab', title: 'Merge duplicates', sub: 'The same item entered more than once. Open one to merge it.',
    chip: `${groups.length} possible duplicate${groups.length === 1 ? '' : 's'}`, question: 'Which item?',
    options: groups.map((group) => ({ group, label: group.keep.name, amount: `${group.retire.length + 1} copies` })),
    confirm: () => 'Review',
    submit: async ({ group }) => { openMergeGroup({ group, call, stock, onDone }); return null; },
  });
  return true;
}

function openMergeGroup({ group, call, stock, onDone }) {
  const items = [group.keep, ...group.retire];
  const { form } = openSheet({
    icon: ICONS.tab, title: 'One item, one product', sub: 'Stock on the copies moves onto the one you keep. The copies are retired; past sales stay as they were.',
    chip: group.keep.name,
    body: `<fieldset class="brc-opts"><legend class="brc-label">Keep the one the till sells</legend>
        ${items.map((item, i) => `<label class="brc-opt"><input type="radio" name="keep" value="${e(item.id)}" ${i === 0 ? 'checked' : ''}><span>${e(item.name)}<br><small style="color:#b99a78">KES ${(Number(item.sellPriceMinor || 0) / 100).toFixed(2)} · ${e(stockLine(stock(item.id)))}</small></span></label>`).join('')}
      </fieldset>
      <fieldset class="brc-opts"><legend class="brc-label">Merge these into it</legend>
        ${items.map((item) => `<label class="brc-switch-row" data-dup="${e(item.id)}"><span><strong>${e(item.name)}</strong></span><input type="checkbox" name="merge" value="${e(item.id)}" checked></label>`).join('')}
      </fieldset>`,
    confirmLabel: 'Merge', cancelLabel: 'Cancel',
    read: (f) => {
      const keepId = f.elements.keep.value;
      const mergeIds = [...f.querySelectorAll('[name="merge"]:checked')].map((box) => box.value).filter((id) => id !== keepId);
      return mergeIds.length ? { keepId, mergeIds } : { error: 'Tick at least one copy to merge.' };
    },
    submit: async ({ keepId, mergeIds }) => {
      const result = await call('mergeProducts', { keepId, mergeIds });
      const kept = items.find((item) => item.id === keepId)?.name || 'the product kept';
      return { heading: 'Merged', text: `${result.merged} cop${result.merged === 1 ? 'y' : 'ies'} merged into ${kept}${result.movedLines ? `; stock moved on ${result.movedLines} shelf line(s)` : ''}.` };
    },
    onDone,
  });
  // The product kept is not also a copy to merge.
  const sync = () => form.querySelectorAll('[data-dup]').forEach((row) => { row.hidden = row.dataset.dup === form.elements.keep.value; });
  form.addEventListener('change', sync);
  sync();
}
