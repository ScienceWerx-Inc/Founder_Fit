import { createHmac, timingSafeEqual } from "node:crypto";

import { PAYMENTS_APP, type Price, type ProductId } from "./products";

// Stripe Checkout over its REST API (no SDK). `fetchImpl` is injectable so tests never reach Stripe.

export type StripeCheckoutSession = {
  id: string;
  url: string | null;
  payment_status: "paid" | "unpaid" | "no_payment_required";
  amount_total?: number | null;
  currency?: string | null;
  metadata?: Record<string, string> | null;
};

type Fetch = typeof fetch;

async function stripeRequest<T>(
  secretKey: string,
  path: string,
  init: { body?: URLSearchParams; fetchImpl?: Fetch } = {}
): Promise<T> {
  const res = await (init.fetchImpl ?? fetch)(`https://api.stripe.com/v1/${path}`, {
    method: init.body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(init.body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: init.body,
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!res.ok) throw new Error(`Stripe ${path} failed: ${data?.error?.message ?? res.status}`);
  return data as T;
}

/** Form body for POST /v1/checkout/sessions. Exported for tests. */
export function checkoutSessionParams(o: {
  price: Price;
  uid: string;
  email: string | null;
  assessmentId: string;
  origin: string;
}): URLSearchParams {
  const back = `${o.origin}/?assessment=${encodeURIComponent(o.assessmentId)}`;
  const body = new URLSearchParams({
    mode: "payment",
    client_reference_id: o.uid,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": o.price.currency,
    "line_items[0][price_data][unit_amount]": String(o.price.amountCents),
    "line_items[0][price_data][product_data][name]": o.price.name,
    "line_items[0][price_data][product_data][description]": o.price.description,
    // The Stripe account is shared by every ScienceWerx app: metadata.app is how our webhook and
    // verify step tell FounderFit's sessions from everyone else's.
    "metadata[app]": PAYMENTS_APP,
    "metadata[uid]": o.uid,
    "metadata[product]": o.price.productId,
    "metadata[assessment_id]": o.assessmentId,
    "payment_intent_data[metadata][app]": PAYMENTS_APP,
    success_url: `${back}&checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${back}&checkout=cancelled`,
  });
  if (o.email) body.set("customer_email", o.email);
  return body;
}

export function createCheckoutSession(
  secretKey: string,
  o: { price: Price; uid: string; email: string | null; assessmentId: string; origin: string },
  fetchImpl?: Fetch
): Promise<StripeCheckoutSession> {
  return stripeRequest<StripeCheckoutSession>(secretKey, "checkout/sessions", { body: checkoutSessionParams(o), fetchImpl });
}

export function retrieveCheckoutSession(secretKey: string, id: string, fetchImpl?: Fetch): Promise<StripeCheckoutSession> {
  return stripeRequest<StripeCheckoutSession>(secretKey, `checkout/sessions/${encodeURIComponent(id)}`, { fetchImpl });
}

/** FounderFit's metadata on a session, or null when the session belongs to another app or is malformed. */
export function founderFitMetadata(
  session: Pick<StripeCheckoutSession, "metadata">,
  isProduct: (v: unknown) => v is ProductId
): { uid: string; product: ProductId; assessmentId: string } | null {
  const m = session.metadata ?? {};
  if (m.app !== PAYMENTS_APP) return null;
  if (typeof m.uid !== "string" || !m.uid) return null;
  if (typeof m.assessment_id !== "string" || !m.assessment_id) return null;
  if (!isProduct(m.product)) return null;
  return { uid: m.uid, product: m.product, assessmentId: m.assessment_id };
}

export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Verifies a `Stripe-Signature` header (t=…,v1=…) against the raw body, with a 5-minute tolerance. */
export function verifyStripeSignature(rawBody: string, header: string | null, secret: string, nowSeconds = Date.now() / 1000): boolean {
  if (!header || !secret) return false;
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") timestamp = value;
    else if (key === "v1") signatures.push(value);
  }
  const t = Number(timestamp);
  if (!timestamp || !Number.isFinite(t) || Math.abs(nowSeconds - t) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest();
  return signatures.some((hex) => {
    if (!/^[0-9a-f]+$/i.test(hex)) return false;
    const sig = Buffer.from(hex, "hex");
    return sig.length === expected.length && timingSafeEqual(sig, expected);
  });
}
