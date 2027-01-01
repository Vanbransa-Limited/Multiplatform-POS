import { Timestamp, type Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

import { db } from "../../lib/firebase";
import { deterministicId } from "../../shared/identifiers";
import { readReceiptUsage, receiptAllocation } from '../../shared/mpesa-receipt';
import { needsProviderIntent } from "./constants";
import { mpesaIntentMatchesSale } from "./domain";
import { sellingLocations } from '../stock';
import type {
  ParsedSaleInput,
  PreparedLine,
  SaleDependencies,
  UpdatedStockBalance,
} from "./types";

function stockBalanceId(branchId: string, productId: string, location: string): string {
  // This is an existing persistence contract. Changing it requires a data migration.
  return `${branchId}_${productId}_${location}`;
}

export async function loadSaleDependencies(
  transaction: Transaction,
  input: ParsedSaleInput,
  preparedLines: readonly PreparedLine[],
  timestamp: Timestamp,
  settings: Record<string, unknown> = {},
): Promise<SaleDependencies> {
  const locations = sellingLocations(settings);
  const candidateLines = preparedLines.filter((line) => !line.isService);
  const candidateRefs = candidateLines.flatMap((line) => locations.map((location) =>
    db.collection("stock_balances").doc(
      stockBalanceId(input.branchId, line.productId, location),
    ),
  ));

  const digitalPayments = input.payments.filter(
    (payment) => needsProviderIntent(payment.method, payment.unverified),
  );
  for (const payment of digitalPayments) {
    if (!payment.reference) {
      throw new HttpsError(
        "failed-precondition",
        `${payment.method} requires a verified provider reference.`,
      );
    }
  }
  const paymentIntentRefs = digitalPayments.map((payment) =>
    db.collection("payment_intents").doc(
      deterministicId("intent", `${input.tenantId}:${payment.reference}`),
    ),
  );

  const dependencyRefs = [...candidateRefs, ...paymentIntentRefs];
  const dependencyDocuments = dependencyRefs.length
    ? await transaction.getAll(...dependencyRefs)
    : [];
  const candidateDocuments = dependencyDocuments.slice(0, candidateRefs.length);
  const paymentIntentDocuments = dependencyDocuments.slice(candidateRefs.length);

  // The till has already sold this and taken the money, so stock never refuses
  // it: refusing stranded the sale on the device, out of Orders and Financials.
  // An item with no balance is not counted and moves nothing. A counted item
  // takes what the House holds, then the rest from the Store (owner, 1 Jan
  // 2027). No room goes below zero (owner, 26 Nov 2026): what was sold beyond
  // both is kept on the last movement as its shortfall.
  const physicalLines: PreparedLine[] = [];
  const balanceRefs: FirebaseFirestore.DocumentReference[] = [];
  const updatedBalances: UpdatedStockBalance[] = [];
  candidateLines.forEach((line, lineIndex) => {
    const rooms = locations.flatMap((location, offset) => {
      const index = lineIndex * locations.length + offset;
      const snapshot = candidateDocuments[index];
      const balance = snapshot.data() ?? {};
      return snapshot.exists
        && balance.tenantId === input.tenantId
        && balance.branchId === input.branchId
        && balance.productId === line.productId
        && balance.location === location
        && Number.isSafeInteger(balance.qty)
        ? [{ location, ref: candidateRefs[index], held: Math.max(0, balance.qty) }]
        : [];
    });
    if (!rooms.length) return;
    physicalLines.push(line);
    let remaining = line.qty;
    const taken = rooms.map((room) => {
      const deductedQty = Math.min(room.held, remaining);
      remaining -= deductedQty;
      return { ...room, deductedQty };
    });
    // A room that gave nothing gets no movement, unless none gave anything.
    const moved = taken.filter((room) => room.deductedQty > 0);
    const used = moved.length ? moved : taken.slice(0, 1);
    used.forEach((room, index) => {
      const soldQty = room.deductedQty + (index === used.length - 1 ? remaining : 0);
      balanceRefs.push(room.ref);
      updatedBalances.push({
        id: room.ref.id,
        tenantId: input.tenantId,
        branchId: input.branchId,
        productId: line.productId,
        location: room.location,
        qty: room.held - room.deductedQty,
        // What actually left this room; a void puts back exactly this.
        deductedQty: room.deductedQty,
        soldQty,
        updatedAt: timestamp,
      });
    });
  });

  paymentIntentDocuments.forEach((snapshot, index) => {
    const expected = digitalPayments[index];
    const intent = snapshot.data() ?? {};
    if (
      !snapshot.exists
      || intent.tenantId !== input.tenantId
      || intent.method !== expected.method
      || intent.amountMinor !== expected.amountMinor
      || intent.status !== "verified"
      || intent.consumedSaleId
      || (Array.isArray(intent.settlementSaleIds) && intent.settlementSaleIds.length > 0)
      || (
        expected.method === "mpesa"
        && !mpesaIntentMatchesSale(input, preparedLines, intent, expected)
      )
    ) {
      throw new HttpsError(
        "failed-precondition",
        `Payment reference for ${expected.method} is not verified or was already consumed.`,
      );
    }
  });

  const receiptClaims = [];
  const receiptConflicts: string[] = [];
  const codes = new Set<string>();
  for (const payment of input.payments.filter(row => row.method === 'mpesa' && row.reference)) {
    const reference = payment.reference!.trim().toUpperCase();
    if (codes.has(reference)) throw new HttpsError('invalid-argument', 'Enter each M-Pesa receipt only once.');
    codes.add(reference);
    const usage = await readReceiptUsage(transaction, input.tenantId, reference);
    try { receiptClaims.push({ ref: usage.ref, data: receiptAllocation(usage, {
      tenantId: input.tenantId, reference, allocationId: `sale:${deterministicId('sale', `${input.tenantId}:${input.idempotencyKey}`)}`,
      target: `sale:${deterministicId('sale', `${input.tenantId}:${input.idempotencyKey}`)}`,
      amountMinor: payment.amountMinor, limitMinor: payment.amountMinor, verified: !payment.unverified, now: timestamp,
    }) }); } catch (error) {
      // A completed offline sale must reach the business even when the
      // cashier reused a code. Retain it for review without claiming money.
      if (!payment.unverified || !(error instanceof HttpsError) || error.code !== 'failed-precondition') throw error;
      receiptConflicts.push(reference);
    }
  }
  return {
    receiptClaims,
    receiptConflicts,
    physicalLines,
    digitalPayments,
    balanceRefs,
    paymentIntentRefs,
    paymentIntentDocuments,
    updatedBalances,
  };
}
