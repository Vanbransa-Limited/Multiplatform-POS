/** Proforma invoice totals stay fixed; recorded receipts reduce the balance. */
export function proformaBalance(record, payments = []) {
  const totalMinor = Number(record.invoice?.dueMinor || 0);
  const ledgerPaid = payments.filter(row => row.proformaId === record.id && row.tenantId === record.tenantId
    && ['completed', 'paid', 'success'].includes(String(row.status || 'completed').toLowerCase())
    && String(row.method).toLowerCase() !== 'credit')
    .reduce((sum, row) => sum + Number(row.amountMinor || 0), 0);
  // An agreed deduction closes the invoice without being money received.
  const writtenOffMinor = Number(record.writtenOffMinor || 0);
  const paidMinor = record.paymentStatus === 'paid' ? totalMinor - writtenOffMinor : Math.max(Number(record.paidMinor || 0), ledgerPaid);
  return { totalMinor, paidMinor, outstandingMinor: Math.max(0, totalMinor - writtenOffMinor - paidMinor), ...(writtenOffMinor ? { writtenOffMinor } : {}) };
}

export function proformaPaymentAmount(value, outstandingMinor) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('Enter the amount received in KES.');
  const [whole, fraction = ''] = text.split('.');
  const amountMinor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('Enter an amount greater than zero.');
  if (amountMinor > outstandingMinor) throw new Error('The amount received exceeds the balance due.');
  return amountMinor;
}
