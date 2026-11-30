import { checkAccess, forbiddenBody, type AccessPolicy, type IdentityClaims } from "../access/policy";
import { PAYMENTS_APP, isProductId, type PaymentsMode, type Price, type ProductId } from "./products";
import { ASSESSMENT_ID_PATTERN, type ApplyResult, type SessionOutcome } from "./store";
import { founderFitMetadata, verifyStripeSignature, type StripeCheckoutSession } from "./stripe";

// Request handlers for /api/checkout, /api/checkout/verify and /api/webhooks/stripe. Every outside
// dependency (Firebase, Stripe, env) is injected so the handlers are unit tested without network.

export type PaymentsDeps = {
  verifyIdToken: (idToken: string) => Promise<IdentityClaims>;
  accessPolicy: AccessPolicy;
  paywall: boolean;
  mode: PaymentsMode;
  price: (product: ProductId) => Price;
  /** Base URL Stripe returns the browser to. */
  origin: (requestUrl: string) => string;
  assessmentExists: (uid: string, assessmentId: string) => Promise<boolean>;
  hasEntitlement: (uid: string, product: ProductId, assessmentId: string) => Promise<boolean>;
  recordPending: (p: { uid: string; assessmentId: string; price: Price; sessionId: string }) => Promise<void>;
  recordMock: (p: { uid: string; assessmentId: string; price: Price }) => Promise<void>;
  markPaid: (s: SessionOutcome) => Promise<ApplyResult>;
  markFailed: (s: SessionOutcome) => Promise<ApplyResult>;
  createSession: (o: { price: Price; uid: string; email: string | null; assessmentId: string; origin: string }) => Promise<StripeCheckoutSession>;
  retrieveSession: (id: string) => Promise<StripeCheckoutSession>;
};

export type WebhookDeps = Pick<PaymentsDeps, "markPaid" | "markFailed"> & { webhookSecret: string | null };

function json(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function authenticate(req: Request, deps: PaymentsDeps): Promise<IdentityClaims | Response> {
  const match = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
  if (!match) return json(401, { error: "unauthorized" });
  let claims: IdentityClaims;
  try {
    claims = await deps.verifyIdToken(match[1]);
  } catch {
    return json(401, { error: "unauthorized" });
  }
  const access = checkAccess(claims, deps.accessPolicy);
  if (!access.allowed) return json(403, forbiddenBody(access.reason));
  return claims;
}

function publicPrice(p: Price) {
  return { product: p.productId, name: p.name, amountCents: p.amountCents, currency: p.currency };
}

function outcomeFrom(session: StripeCheckoutSession): SessionOutcome | null {
  const meta = founderFitMetadata(session, isProductId);
  if (!meta) return null;
  return {
    sessionId: session.id,
    ...meta,
    amountCents: typeof session.amount_total === "number" ? session.amount_total : null,
    currency: typeof session.currency === "string" ? session.currency : null,
  };
}

/**
 * POST /api/checkout { product, assessmentId } → { url } to send the browser to Stripe Checkout, or
 * { unlocked: true } when nothing has to be paid (paywall off, already owned, or mock mode).
 * The price is always the server's; the browser only names the product.
 */
export async function handleCheckout(req: Request, deps: PaymentsDeps): Promise<Response> {
  const claims = await authenticate(req, deps);
  if (claims instanceof Response) return claims;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid_json" });
  }
  const { product, assessmentId } = (body ?? {}) as Record<string, unknown>;
  if (!isProductId(product)) return json(400, { error: "unknown_product" });
  if (typeof assessmentId !== "string" || !ASSESSMENT_ID_PATTERN.test(assessmentId)) return json(400, { error: "invalid_assessment" });

  // With the paywall off nothing is for sale, so nobody can be charged by accident.
  if (!deps.paywall) return json(200, { unlocked: true, paywall: false });
  if (deps.mode === "disabled") return json(503, { error: "payments_unavailable", message: "Payments are not available yet." });

  try {
    if (!(await deps.assessmentExists(claims.uid, assessmentId))) return json(404, { error: "assessment_not_found" });
    if (await deps.hasEntitlement(claims.uid, product, assessmentId)) return json(200, { unlocked: true, alreadyOwned: true });

    const price = deps.price(product);
    if (deps.mode === "mock") {
      await deps.recordMock({ uid: claims.uid, assessmentId, price });
      return json(200, { unlocked: true, mock: true });
    }

    const session = await deps.createSession({
      price,
      uid: claims.uid,
      email: claims.email_verified ? claims.email ?? null : null,
      assessmentId,
      origin: deps.origin(req.url),
    });
    if (!session.url) throw new Error("Stripe returned a session without a URL");
    await deps.recordPending({ uid: claims.uid, assessmentId, price, sessionId: session.id });
    return json(200, { url: session.url });
  } catch (error) {
    console.error("Checkout failed:", error);
    return json(500, { error: "checkout_failed", message: "Could not start checkout. Please try again." });
  }
}

/**
 * GET /api/checkout/verify?assessment=<id>[&session_id=cs_…] → { paywall, unlocked, price }.
 * With session_id (Stripe's success redirect), the session is fetched from Stripe and, when it is
 * FounderFit's, this user's, for this assessment and paid, the purchase is marked paid right away
 * instead of waiting for the webhook.
 */
export async function handleVerify(req: Request, deps: PaymentsDeps): Promise<Response> {
  const claims = await authenticate(req, deps);
  if (claims instanceof Response) return claims;

  const params = new URL(req.url).searchParams;
  const assessmentId = params.get("assessment") ?? "";
  if (!ASSESSMENT_ID_PATTERN.test(assessmentId)) return json(400, { error: "invalid_assessment" });
  const product: ProductId = "report";
  const price = publicPrice(deps.price(product));

  if (!deps.paywall) return json(200, { paywall: false, unlocked: true, price });

  try {
    const sessionId = params.get("session_id");
    if (sessionId && /^cs_[A-Za-z0-9_]{1,250}$/.test(sessionId) && deps.mode === "stripe") {
      const session = await deps.retrieveSession(sessionId);
      const outcome = outcomeFrom(session);
      if (
        outcome &&
        outcome.uid === claims.uid &&
        outcome.assessmentId === assessmentId &&
        outcome.product === product &&
        session.payment_status === "paid"
      ) {
        await deps.markPaid(outcome);
      }
    }
    const unlocked = await deps.hasEntitlement(claims.uid, product, assessmentId);
    return json(200, { paywall: true, unlocked, price, mode: deps.mode });
  } catch (error) {
    console.error("Checkout verification failed:", error);
    return json(502, { error: "verify_failed", message: "Could not confirm your payment yet." });
  }
}

export const HANDLED_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
] as const;

/**
 * POST /api/webhooks/stripe. Verifies the signature over the raw body, ignores (200) every event that is
 * not one of HANDLED_EVENTS or whose session is not FounderFit's (the Stripe account is shared by all
 * ScienceWerx apps), and applies the rest idempotently. Answers 500 only when the write fails, so
 * Stripe retries.
 */
export async function handleStripeWebhook(req: Request, deps: WebhookDeps): Promise<Response> {
  if (!deps.webhookSecret) return json(503, { error: "webhook_not_configured" });

  const raw = await req.text();
  if (!verifyStripeSignature(raw, req.headers.get("stripe-signature"), deps.webhookSecret)) {
    return json(400, { error: "invalid_signature" });
  }

  let event: { id?: string; type?: string; data?: { object?: StripeCheckoutSession } };
  try {
    event = JSON.parse(raw);
  } catch {
    return json(400, { error: "invalid_json" });
  }

  const type = event?.type ?? "";
  if (!(HANDLED_EVENTS as readonly string[]).includes(type)) return json(200, { received: true, ignored: "event_type" });

  const session = event.data?.object;
  if (!session || typeof session.id !== "string") return json(200, { received: true, ignored: "no_session" });
  if (session.metadata?.app !== PAYMENTS_APP) return json(200, { received: true, ignored: "other_app" });
  const outcome = outcomeFrom(session);
  if (!outcome) {
    console.warn(`Stripe ${type} ${session.id}: FounderFit session with incomplete metadata; ignored.`);
    return json(200, { received: true, ignored: "invalid_metadata" });
  }

  try {
    if (type === "checkout.session.async_payment_failed") {
      return json(200, { received: true, result: await deps.markFailed(outcome) });
    }
    // checkout.session.completed with payment_status "unpaid" is a delayed payment method: wait for
    // async_payment_succeeded or async_payment_failed.
    if (session.payment_status !== "paid") return json(200, { received: true, result: "pending" });
    return json(200, { received: true, result: await deps.markPaid(outcome) });
  } catch (error) {
    console.error(`Failed to record Stripe ${type} ${session.id}:`, error);
    return json(500, { error: "record_failed" });
  }
}
