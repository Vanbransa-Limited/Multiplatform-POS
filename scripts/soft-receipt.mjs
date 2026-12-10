#!/usr/bin/env node
/**
 * Local soft-copy receipts for customers who ask for one on WhatsApp.
 *
 * Offline by construction: it reads a JSON file of already-verified records,
 * never touches Firebase, never queues a print job and never changes a bill.
 * The browser that prints the PDF runs with networking switched off.
 *
 *   node scripts/soft-receipt.mjs <input.json> <output.pdf> [--html <output.html>]
 *
 * Input (all money in integer cents, KES x 100):
 *   kind: 'receipt' | 'payment_request'
 *   business: { name, branch?, phone?, kraPin? }
 *   issuedAt?: ISO time; customer?: { name?, phone?, verified: true }
 *   invoices: [{ invoiceNumber, totalMinor, description? }]
 *   payments: [{ reference, method, amountMinor, paidAt?, verified, allocations: [{ invoiceNumber, amountMinor }] }]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildReceipt, money, renderReceiptDocument } from '../frontend/src/services/receipt-document.js';

export { buildReceipt, maskPhone, money, renderReceiptDocument } from '../frontend/src/services/receipt-document.js';

const fail = message => { throw new Error(message); };

/** Prints the document to PDF in a browser with no network access. Never overwrites a file. */
export async function writeReceiptPdf(input, outPath) {
  const html = renderReceiptDocument(input);
  if (fs.existsSync(outPath)) fail(`${outPath} already exists`);
  const require = createRequire(fileURLToPath(new URL('../frontend/package.json', import.meta.url)));
  const { chromium } = require('@playwright/test');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ offline: true, javaScriptEnabled: false });
    const page = await context.newPage();
    await page.route('**/*', route => route.abort());
    await page.setContent(html, { waitUntil: 'load' });
    await page.pdf({ path: outPath, format: 'A4', printBackground: true, margin: { top: '14mm', bottom: '14mm', left: '12mm', right: '12mm' } });
  } finally { await browser.close(); }
  return html;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [inputPath, outPath, flag, htmlPath] = process.argv.slice(2);
  if (!inputPath || !outPath) fail('Usage: node scripts/soft-receipt.mjs <input.json> <output.pdf> [--html <output.html>]');
  const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const html = await writeReceiptPdf(input, outPath);
  if (flag === '--html' && htmlPath) fs.writeFileSync(htmlPath, html, { flag: 'wx' });
  const r = buildReceipt(input);
  console.log(`${r.title} ${r.number}: ${r.invoices.length} invoice(s), paid ${money(r.totals.verifiedMinor + r.totals.unverifiedMinor)}`
    + ` (unverified ${money(r.totals.unverifiedMinor)}), outstanding ${money(r.totals.outstandingMinor)} -> ${outPath}`);
}
