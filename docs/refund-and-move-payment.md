# Refund a paid bill, move a payment to another bill

16 December 2026. Replaces the one-off reconciliation scripts for the two money
corrections that kept coming back: a paid bill that must be reversed
(`reconcile-kester-duplicate-checkout`, `reconcile-esther-ann-duplicates`) and a
payment recorded on the wrong bill (`move-receipt-ul3sgb1x22`, the split-receipt
scripts).

Both are in **Finance → Bill Resolution → Timeline** for the selected bill, for
an **Owner or Manager** only. The server re-checks the live staff record, not
just the sign-in token. Every change writes an audit row.

## Refund a paid bill (`refundSale`)

For a bill the customer has paid but that must not stand: goods returned, the
bill entered twice, or rung by mistake.

- Reason is required. The manager says how the money went back (cash, M-Pesa,
  bank, card, Airtel Money, or "none: entered by mistake") and an optional
  reference. **Put the items back in stock** is a choice, off by default:
  consumed drinks don't come back, a returned or double-rung bottle does.
- The bill becomes `VOIDED` with a `refund` record. Every payment row on it
  becomes `voided`, so reports drop both the sale and its takings, as they
  already do for voided bills.
- An M-Pesa receipt used on the bill stays used. The money really left. If the
  receipt actually belongs to another bill, use **Move payment** instead.
- Refused: proforma bills, bills with an eTIMS receipt (they need a credit
  note), a payment in progress, an unresolved STK prompt, and bills nothing was
  paid on (use Void).

ponytail: the refund removes the takings from the bill's original day, not the
refund day, so a Z report already printed for that day will no longer match.
Upgrade path: a negative refund row dated today, once reports handle negatives.

## Move a payment to another bill (`movePayment`)

For a payment entered against the wrong bill.

- Pick the payment on the wrong bill, type the right bill's invoice number, and
  give a reason.
- The payment's row is kept, at KES 0 and marked `moved`. A new row of the same
  amount, method, reference and paid time goes on the right bill and settles
  what it owes. The wrong bill owes that amount again.
- For M-Pesa, the receipt's bill list now names the right bill. The amount spent
  from the receipt is unchanged, so nothing counts twice.
- Refused: the right bill owes less than the payment, the bills are in
  different branches, either bill is voided, a proforma, eTIMS-signed or has a
  payment in progress, or the payment came from an M-Pesa prompt (STK). That
  prompt was sent for its own bill, so it stays a reviewed reconciliation.
