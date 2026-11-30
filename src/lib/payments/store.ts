import type { Firestore } from "firebase-admin/firestore";

import { PAYMENTS_APP, type Price, type ProductId } from "./products";

// Purchases live in the top-level `purchases` collection, written only by the server (Admin SDK);
// firestore.rules deny it to clients, so nobody can grant themselves a purchase.
//
// Doc ids are deterministic so every write is idempotent:
//   stripe_<checkout session id>              one per Stripe Checkout Session
//   mock_<uid>_<product>_<assessmentId>       mock mode (development)
//
// An entitlement is a purchase with status "paid" for (uid, product, assessmentId).

export const PURCHASES_COLLECTION = "purchases";
export const ASSESSMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type PurchaseStatus = "pending" | "paid" | "failed";

export type Purchase = {
  app: typeof PAYMENTS_APP;
  uid: string;
  product: ProductId;
  assessmentId: string;
  status: PurchaseStatus;
  provider: "stripe" | "mock";
  providerRef: string | null;
  amountCents: number;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
  paidAt: Date | null;
  failedAt: Date | null;
};

export const stripePurchaseId = (sessionId: string) => `stripe_${sessionId}`;
export const mockPurchaseId = (uid: string, product: ProductId, assessmentId: string) => `mock_${uid}_${product}_${assessmentId}`;

/** True when users/{uid}/assessments/{assessmentId} exists (so a purchase can only attach to the buyer's own report). */
export async function assessmentExists(db: Firestore, uid: string, assessmentId: string): Promise<boolean> {
  if (!ASSESSMENT_ID_PATTERN.test(assessmentId)) return false;
  return (await db.collection("users").doc(uid).collection("assessments").doc(assessmentId).get()).exists;
}

export async function hasEntitlement(db: Firestore, uid: string, product: ProductId, assessmentId: string): Promise<boolean> {
  const snap = await db
    .collection(PURCHASES_COLLECTION)
    .where("uid", "==", uid)
    .where("product", "==", product)
    .where("assessmentId", "==", assessmentId)
    .where("status", "==", "paid")
    .limit(1)
    .get();
  return !snap.empty;
}

/** Records a Checkout Session we just created, as pending. Never downgrades a purchase the webhook already marked. */
export async function recordPendingStripePurchase(
  db: Firestore,
  p: { uid: string; assessmentId: string; price: Price; sessionId: string },
  now = new Date()
): Promise<void> {
  const ref = db.collection(PURCHASES_COLLECTION).doc(stripePurchaseId(p.sessionId));
  await db.runTransaction(async (tx) => {
    if ((await tx.get(ref)).exists) return;
    const purchase: Purchase = {
      app: PAYMENTS_APP,
      uid: p.uid,
      product: p.price.productId,
      assessmentId: p.assessmentId,
      status: "pending",
      provider: "stripe",
      providerRef: p.sessionId,
      amountCents: p.price.amountCents,
      currency: p.price.currency,
      createdAt: now,
      updatedAt: now,
      paidAt: null,
      failedAt: null,
    };
    tx.create(ref, purchase);
  });
}

/** Mock mode: grants the purchase immediately (no money moves). Idempotent. */
export async function recordMockPurchase(db: Firestore, p: { uid: string; assessmentId: string; price: Price }, now = new Date()): Promise<void> {
  const purchase: Purchase = {
    app: PAYMENTS_APP,
    uid: p.uid,
    product: p.price.productId,
    assessmentId: p.assessmentId,
    status: "paid",
    provider: "mock",
    providerRef: null,
    amountCents: p.price.amountCents,
    currency: p.price.currency,
    createdAt: now,
    updatedAt: now,
    paidAt: now,
    failedAt: null,
  };
  await db.collection(PURCHASES_COLLECTION).doc(mockPurchaseId(p.uid, p.price.productId, p.assessmentId)).set(purchase, { merge: true });
}

export type SessionOutcome = { sessionId: string; uid: string; product: ProductId; assessmentId: string; amountCents: number | null; currency: string | null };

export type ApplyResult = "updated" | "unchanged";

/**
 * Marks the purchase for a Stripe session paid (from the webhook or the verify-on-return call; both may
 * arrive, in any order). Creates the doc from the session's metadata if the pending write never landed.
 */
export async function markStripePurchasePaid(db: Firestore, s: SessionOutcome, now = new Date()): Promise<ApplyResult> {
  const ref = db.collection(PURCHASES_COLLECTION).doc(stripePurchaseId(s.sessionId));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.get("status") === "paid") return "unchanged";
    const base: Partial<Purchase> = snap.exists
      ? {}
      : {
          app: PAYMENTS_APP,
          uid: s.uid,
          product: s.product,
          assessmentId: s.assessmentId,
          provider: "stripe",
          providerRef: s.sessionId,
          createdAt: now,
          failedAt: null,
        };
    tx.set(
      ref,
      {
        ...base,
        status: "paid",
        ...(s.amountCents != null ? { amountCents: s.amountCents } : {}),
        ...(s.currency ? { currency: s.currency.toLowerCase() } : {}),
        paidAt: now,
        updatedAt: now,
      },
      { merge: true }
    );
    return "updated";
  });
}

/** Marks a delayed payment (e.g. bank debit) as failed. A purchase that is already paid stays paid. */
export async function markStripePurchaseFailed(db: Firestore, s: SessionOutcome, now = new Date()): Promise<ApplyResult> {
  const ref = db.collection(PURCHASES_COLLECTION).doc(stripePurchaseId(s.sessionId));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const status = snap.exists ? snap.get("status") : null;
    if (status === "paid" || status === "failed") return "unchanged";
    tx.set(
      ref,
      {
        ...(snap.exists
          ? {}
          : {
              app: PAYMENTS_APP,
              uid: s.uid,
              product: s.product,
              assessmentId: s.assessmentId,
              provider: "stripe",
              providerRef: s.sessionId,
              amountCents: s.amountCents ?? 0,
              currency: (s.currency ?? "usd").toLowerCase(),
              createdAt: now,
              paidAt: null,
            }),
        status: "failed",
        failedAt: now,
        updatedAt: now,
      },
      { merge: true }
    );
    return "updated";
  });
}
