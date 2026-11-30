import { accessPolicyFromEnv } from "../access/policy";
import { adminFirestore, verifyFirebaseIdToken } from "../firebase/admin";
import type { PaymentsDeps, WebhookDeps } from "./handlers";
import { paymentsMode, paywallOn, priceFor, returnOrigin } from "./products";
import {
  assessmentExists,
  hasEntitlement,
  markStripePurchaseFailed,
  markStripePurchasePaid,
  recordMockPurchase,
  recordPendingStripePurchase,
} from "./store";
import { createCheckoutSession, retrieveCheckoutSession } from "./stripe";

// Production wiring for the payments handlers: Firebase Admin, Stripe REST and the environment.

function secretKey(): string {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  return key;
}

export function paymentsDeps(): PaymentsDeps {
  return {
    verifyIdToken: verifyFirebaseIdToken,
    accessPolicy: accessPolicyFromEnv(),
    paywall: paywallOn(),
    mode: paymentsMode(),
    price: (product) => priceFor(product),
    origin: (requestUrl) => returnOrigin(requestUrl),
    assessmentExists: (uid, id) => assessmentExists(adminFirestore(), uid, id),
    hasEntitlement: (uid, product, id) => hasEntitlement(adminFirestore(), uid, product, id),
    recordPending: (p) => recordPendingStripePurchase(adminFirestore(), p),
    recordMock: (p) => recordMockPurchase(adminFirestore(), p),
    markPaid: (s) => markStripePurchasePaid(adminFirestore(), s),
    markFailed: (s) => markStripePurchaseFailed(adminFirestore(), s),
    createSession: (o) => createCheckoutSession(secretKey(), o),
    retrieveSession: (id) => retrieveCheckoutSession(secretKey(), id),
  };
}

export function webhookDeps(): WebhookDeps {
  return {
    webhookSecret: (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim() || null,
    markPaid: (s) => markStripePurchasePaid(adminFirestore(), s),
    markFailed: (s) => markStripePurchaseFailed(adminFirestore(), s),
  };
}

/**
 * For /api/narrative: with the paywall on, whether this user has paid for this assessment's full
 * report. Returns undefined with the paywall off, so the narrative route behaves exactly as before.
 */
export function reportAccessCheck(): ((uid: string, assessmentId: string) => Promise<boolean>) | undefined {
  if (!paywallOn()) return undefined;
  return (uid, assessmentId) => hasEntitlement(adminFirestore(), uid, "report", assessmentId);
}
