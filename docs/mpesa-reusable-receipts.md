# Reusable M-Pesa receipt balances — 5 December 2026

## Problem

One M-Pesa payment can cover several bills (a KES 26,579 receipt paying
KES 20,579 and KES 6,000). The server already supported this: each receipt has
one claim per business (`payment_receipt_claims`) holding its total
(`limitMinor`), what has been spent (`allocatedMinor`) and the bills it paid
(`targets`), and `settleSale` spends only the unused balance inside one
Firestore transaction.

The Till and Orders screens did not use it. They always asked for the receipt
amount, never checked the code first, and showed a used-up receipt only as a raw
server error (with the SDK's `[400]` suffix) after **Record payment**, which stayed
enabled. Cashiers retyped totals, and a wrong total typed on first use (20,579
for 26,579) locked the remaining balance until the owner corrected it.

## Behaviour

Till and Orders share `frontend/src/services/mpesa-receipt-check.js`. Once a
ten-character code is typed, it calls the read-only `lookupMpesaReceipt`:

| Lookup status | Screen |
|---|---|
| `new` | Asks for the amount on the customer's message. The first payment records it once. |
| `available` | Shows the original amount, what is used, the bills it paid, what is available and what will be applied (the smaller of the bill and the balance). No amount is asked; none is sent. |
| `exhausted` | Shows the same summary with KES 0 available and "This M-Pesa receipt has already been fully used…". Record payment is disabled. |
| refused (other branch or business, policy) | The server's message, without the `[400]` suffix. Record payment is disabled. |
| unreachable (network) | A retry button. The cashier may still enter the amount; the server checks everything again. |

A reply for a code that has since been changed is discarded, and the panel
clears as soon as the code changes. After a payment the screen reports what
stays on the receipt for another bill.

## Server

- `lookupMpesaReceipt` now returns `status` and `allocations` (bill name and
  amount, at most ten, plus `moreAllocations`). A bill is named only when it
  belongs to the caller's business, using the same rule as the used-up
  receipt message. A brand-new code returns `{ status: 'new' }` instead of an
  error. It remains a read-only transaction.
- `readReceiptBalance` marks "amount required for a new receipt" with
  `details.reason = 'receipt_amount_required'`, so the lookup does not depend
  on message text.
- `sale.settled` audit rows now record `branchId` and
  `metadata.receiptAvailableAfterMinor`.
- Allocation, caps, replay protection, branch and business isolation, and the
  owner-only `correctReceiptTotal` are unchanged. A cashier can still never
  change a recorded total; a wrong total is corrected only by the owner, with an
  audit row, and never alters earlier bills.

No migration is needed: balances are derived from existing claims and payment
rows.

## Scope

Customer menu orders and proforma invoices keep their current form (code and
receipt amount), because each must be paid in full from one receipt. They use
the same server balance rules.

## Verification

Backend unit tests cover reuse by code alone, the smaller-of rule, invalid
amounts, attempts to change a total, and branch, business and role refusals.
`backend/functions/e2e/reusable-receipts.cjs` (demo emulator) covers:

- the owner correction of 20,579 to 26,579 followed by the 6,000 payment;
- racing tills;
- duplicate and retried requests;
- the used-up 700 and 300 cases;
- other branches and businesses;
- a Safaricom-confirmed receipt reused at its confirmed total.

Frontend tests cover the shared check and both screens' wiring.
