// Payments: products/env, Stripe request shape and signature check, /api/checkout, /api/checkout/verify,
// /api/webhooks/stripe and the narrative paywall, with Firebase and Stripe mocked (no network).
// Run with: npm test
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { accessPolicyFromEnv } from "../src/lib/access/policy.ts";
import {
  PAYMENTS_APP,
  PRODUCTS,
  isProductId,
  paymentsMode,
  paywallOn,
  priceFor,
  returnOrigin,
} from "../src/lib/payments/products.ts";
import {
  checkoutSessionParams,
  createCheckoutSession,
  founderFitMetadata,
  retrieveCheckoutSession,
  verifyStripeSignature,
} from "../src/lib/payments/stripe.ts";
import { HANDLED_EVENTS, handleCheckout, handleStripeWebhook, handleVerify } from "../src/lib/payments/handlers.ts";
import { handleNarrativeRequest } from "../src/lib/narrative/handler.ts";

const TOKENS = {
  "good-token": { uid: "alice", email: "alice@sciencewerx.org", email_verified: true },
  "outsider-token": { uid: "mallory", email: "mallory@gmail.com", email_verified: true },
};
const POLICY = accessPolicyFromEnv({ NODE_ENV: "production", FOUNDERFIT_ALLOWED_DOMAINS: "sciencewerx.org" });
const WEBHOOK_SECRET = "whsec_test_secret";

function sign(raw, secret = WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;
}

function session(overrides = {}) {
  return {
    id: "cs_test_123",
    url: "https://checkout.stripe.com/c/pay/cs_test_123",
    payment_status: "paid",
    amount_total: 4900,
    currency: "usd",
    metadata: { app: "founderfit", uid: "alice", product: "report", assessment_id: "a1" },
    ...overrides,
  };
}

let deps;
beforeEach(() => {
  deps = {
    verifyIdToken: mock.fn(async (t) => {
      if (!(t in TOKENS)) throw new Error("auth/argument-error");
      return TOKENS[t];
    }),
    accessPolicy: POLICY,
    paywall: true,
    mode: "stripe",
    price: (product) => priceFor(product, {}),
    origin: () => "https://founderfit.example",
    assessmentExists: mock.fn(async (uid, id) => uid === "alice" && id === "a1"),
    hasEntitlement: mock.fn(async () => false),
    recordPending: mock.fn(async () => {}),
    recordMock: mock.fn(async () => {}),
    markPaid: mock.fn(async () => "updated"),
    markFailed: mock.fn(async () => "updated"),
    createSession: mock.fn(async () => session({ payment_status: "unpaid" })),
    retrieveSession: mock.fn(async () => session()),
  };
  mock.method(console, "error", () => {});
  mock.method(console, "warn", () => {});
});
afterEach(() => mock.restoreAll());

const checkoutReq = (body = { product: "report", assessmentId: "a1" }, token = "good-token") =>
  new Request("http://localhost/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
const verifyReq = (query, token = "good-token") =>
  new Request(`http://localhost/api/checkout/verify?${query}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

describe("products and env", () => {
  test("the report uses the placeholder price unless FOUNDERFIT_REPORT_PRICE_CENTS is a positive integer", () => {
    assert.equal(PRODUCTS.report.priceEnv, "FOUNDERFIT_REPORT_PRICE_CENTS");
    assert.deepEqual(priceFor("report", {}), {
      productId: "report",
      name: PRODUCTS.report.name,
      description: PRODUCTS.report.description,
      amountCents: 4900,
      currency: "usd",
    });
    assert.equal(priceFor("report", { FOUNDERFIT_REPORT_PRICE_CENTS: "12900" }).amountCents, 12900);
    for (const bad of ["0", "-5", "12.5", "abc", " "]) {
      assert.equal(priceFor("report", { FOUNDERFIT_REPORT_PRICE_CENTS: bad }).amountCents, 4900);
    }
    assert.equal(priceFor("report", { PAYMENTS_CURRENCY: "EUR" }).currency, "eur");
  });
  test("isProductId accepts only known products", () => {
    assert.equal(isProductId("report"), true);
    assert.equal(isProductId("course"), false);
    assert.equal(isProductId(undefined), false);
  });
  test("the paywall is off unless FOUNDERFIT_PAYWALL is exactly on", () => {
    assert.equal(paywallOn({}), false);
    assert.equal(paywallOn({ FOUNDERFIT_PAYWALL: "off" }), false);
    assert.equal(paywallOn({ FOUNDERFIT_PAYWALL: "true" }), false);
    assert.equal(paywallOn({ FOUNDERFIT_PAYWALL: "on" }), true);
    assert.equal(paywallOn({ FOUNDERFIT_PAYWALL: " ON " }), true);
  });
  test("payments mode: stripe with a key, mock outside production, disabled in production without a key", () => {
    assert.equal(paymentsMode({ STRIPE_SECRET_KEY: "sk_test_x", NODE_ENV: "production" }), "stripe");
    assert.equal(paymentsMode({ NODE_ENV: "development" }), "mock");
    assert.equal(paymentsMode({ NODE_ENV: "production", PAYMENTS_MODE: "mock" }), "mock");
    assert.equal(paymentsMode({ NODE_ENV: "production" }), "disabled");
  });
  test("return origin: FOUNDERFIT_PUBLIC_URL, else the production URL in production, else the request origin", () => {
    assert.equal(returnOrigin("http://internal:8080/api/checkout", { FOUNDERFIT_PUBLIC_URL: "https://ff.example/x/" }), "https://ff.example");
    assert.equal(returnOrigin("http://internal:8080/api/checkout", { NODE_ENV: "production" }), "https://founder-fit--founder-fit-6a455.us-east4.hosted.app");
    assert.equal(returnOrigin("http://localhost:3000/api/checkout", { NODE_ENV: "development" }), "http://localhost:3000");
  });
});

describe("Stripe REST", () => {
  test("checkout session params: server price, metadata app=founderfit + uid, return URLs to the saved report", () => {
    const p = checkoutSessionParams({ price: priceFor("report", {}), uid: "alice", email: "alice@sciencewerx.org", assessmentId: "a1", origin: "https://ff.example" });
    assert.equal(p.get("mode"), "payment");
    assert.equal(p.get("line_items[0][price_data][unit_amount]"), "4900");
    assert.equal(p.get("line_items[0][price_data][currency]"), "usd");
    assert.equal(p.get("metadata[app]"), "founderfit");
    assert.equal(p.get("metadata[uid]"), "alice");
    assert.equal(p.get("metadata[product]"), "report");
    assert.equal(p.get("metadata[assessment_id]"), "a1");
    assert.equal(p.get("client_reference_id"), "alice");
    assert.equal(p.get("customer_email"), "alice@sciencewerx.org");
    assert.equal(p.get("success_url"), "https://ff.example/?assessment=a1&checkout=success&session_id={CHECKOUT_SESSION_ID}");
    assert.equal(p.get("cancel_url"), "https://ff.example/?assessment=a1&checkout=cancelled");
  });
  test("create and retrieve call api.stripe.com with the secret key (fake fetch, no network)", async () => {
    const fetchImpl = mock.fn(async () => new Response(JSON.stringify(session()), { status: 200 }));
    await createCheckoutSession("sk_test_fake", { price: priceFor("report", {}), uid: "alice", email: null, assessmentId: "a1", origin: "https://ff.example" }, fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0].arguments;
    assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer sk_test_fake");
    assert.equal(init.body.get("customer_email"), null);
    await retrieveCheckoutSession("sk_test_fake", "cs_test_123", fetchImpl);
    assert.equal(fetchImpl.mock.calls[1].arguments[0], "https://api.stripe.com/v1/checkout/sessions/cs_test_123");
    assert.equal(fetchImpl.mock.calls[1].arguments[1].method, "GET");
  });
  test("a Stripe error becomes a thrown error", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "No such session" } }), { status: 404 });
    await assert.rejects(retrieveCheckoutSession("sk_test_fake", "cs_x", fetchImpl), /No such session/);
  });
  test("founderFitMetadata rejects other apps and incomplete metadata", () => {
    assert.deepEqual(founderFitMetadata(session(), isProductId), { uid: "alice", product: "report", assessmentId: "a1" });
    assert.equal(founderFitMetadata(session({ metadata: { ...session().metadata, app: "istartup" } }), isProductId), null);
    assert.equal(founderFitMetadata(session({ metadata: { app: "founderfit", uid: "alice", product: "course", assessment_id: "a1" } }), isProductId), null);
    assert.equal(founderFitMetadata(session({ metadata: null }), isProductId), null);
  });
  test("signature: valid, wrong secret, tampered body, stale timestamp, missing header", () => {
    const raw = '{"id":"evt_1"}';
    assert.equal(verifyStripeSignature(raw, sign(raw), WEBHOOK_SECRET), true);
    assert.equal(verifyStripeSignature(raw, `${sign(raw)},v1=00ff`, WEBHOOK_SECRET), true);
    assert.equal(verifyStripeSignature(raw, sign(raw, "whsec_other"), WEBHOOK_SECRET), false);
    assert.equal(verifyStripeSignature(raw + " ", sign(raw), WEBHOOK_SECRET), false);
    assert.equal(verifyStripeSignature(raw, sign(raw, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 301), WEBHOOK_SECRET), false);
    assert.equal(verifyStripeSignature(raw, null, WEBHOOK_SECRET), false);
    assert.equal(verifyStripeSignature(raw, "v1=abc", WEBHOOK_SECRET), false);
  });
});

describe("POST /api/checkout", () => {
  test("401 without a token, 403 off the allowlist", async () => {
    assert.equal((await handleCheckout(checkoutReq(undefined, null), deps)).status, 401);
    assert.equal((await handleCheckout(checkoutReq(undefined, "outsider-token"), deps)).status, 403);
    assert.equal(deps.createSession.mock.callCount(), 0);
  });
  test("400 for an unknown product or a bad assessment id", async () => {
    assert.equal((await handleCheckout(checkoutReq({ product: "gold", assessmentId: "a1" }), deps)).status, 400);
    assert.equal((await handleCheckout(checkoutReq({ product: "report", assessmentId: "../x" }), deps)).status, 400);
    assert.equal((await handleCheckout(checkoutReq({ product: "report" }), deps)).status, 400);
  });
  test("paywall off: nothing is sold or charged", async () => {
    deps.paywall = false;
    const res = await handleCheckout(checkoutReq(), deps);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { unlocked: true, paywall: false });
    assert.equal(deps.createSession.mock.callCount(), 0);
    assert.equal(deps.recordMock.mock.callCount(), 0);
  });
  test("503 when payments are disabled (production without a key)", async () => {
    deps.mode = "disabled";
    assert.equal((await handleCheckout(checkoutReq(), deps)).status, 503);
  });
  test("404 for an assessment the caller does not own", async () => {
    const res = await handleCheckout(checkoutReq({ product: "report", assessmentId: "someone-elses" }), deps);
    assert.equal(res.status, 404);
    assert.equal(deps.createSession.mock.callCount(), 0);
  });
  test("already owned: no new session", async () => {
    deps.hasEntitlement = mock.fn(async () => true);
    const res = await handleCheckout(checkoutReq(), deps);
    assert.deepEqual(await res.json(), { unlocked: true, alreadyOwned: true });
    assert.equal(deps.createSession.mock.callCount(), 0);
  });
  test("mock mode records a paid purchase instead of calling Stripe", async () => {
    deps.mode = "mock";
    const res = await handleCheckout(checkoutReq(), deps);
    assert.deepEqual(await res.json(), { unlocked: true, mock: true });
    assert.equal(deps.recordMock.mock.calls[0].arguments[0].uid, "alice");
    assert.equal(deps.createSession.mock.callCount(), 0);
  });
  test("stripe mode: creates a session with the server price and records it pending", async () => {
    const res = await handleCheckout(checkoutReq({ product: "report", assessmentId: "a1", amountCents: 1 }), deps);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { url: "https://checkout.stripe.com/c/pay/cs_test_123" });
    const args = deps.createSession.mock.calls[0].arguments[0];
    assert.equal(args.price.amountCents, 4900);
    assert.equal(args.uid, "alice");
    assert.equal(args.email, "alice@sciencewerx.org");
    assert.equal(args.assessmentId, "a1");
    assert.equal(args.origin, "https://founderfit.example");
    assert.deepEqual(deps.recordPending.mock.calls[0].arguments[0].sessionId, "cs_test_123");
  });
  test("500 when Stripe fails", async () => {
    deps.createSession = mock.fn(async () => {
      throw new Error("Stripe down");
    });
    assert.equal((await handleCheckout(checkoutReq(), deps)).status, 500);
  });
});

describe("GET /api/checkout/verify", () => {
  test("401 / 403 / 400", async () => {
    assert.equal((await handleVerify(verifyReq("assessment=a1", null), deps)).status, 401);
    assert.equal((await handleVerify(verifyReq("assessment=a1", "outsider-token"), deps)).status, 403);
    assert.equal((await handleVerify(verifyReq("assessment="), deps)).status, 400);
  });
  test("paywall off: always unlocked, Firestore and Stripe untouched", async () => {
    deps.paywall = false;
    const res = await handleVerify(verifyReq("assessment=a1&session_id=cs_test_123"), deps);
    const body = await res.json();
    assert.equal(body.paywall, false);
    assert.equal(body.unlocked, true);
    assert.equal(body.price.amountCents, 4900);
    assert.equal(deps.retrieveSession.mock.callCount(), 0);
    assert.equal(deps.hasEntitlement.mock.callCount(), 0);
  });
  test("paywall on, no session: reports the entitlement", async () => {
    const body = await (await handleVerify(verifyReq("assessment=a1"), deps)).json();
    assert.equal(body.paywall, true);
    assert.equal(body.unlocked, false);
    assert.equal(deps.retrieveSession.mock.callCount(), 0);
  });
  test("a paid FounderFit session for this user and assessment is marked paid", async () => {
    deps.hasEntitlement = mock.fn(async () => deps.markPaid.mock.callCount() > 0);
    const body = await (await handleVerify(verifyReq("assessment=a1&session_id=cs_test_123"), deps)).json();
    assert.equal(body.unlocked, true);
    assert.deepEqual(deps.markPaid.mock.calls[0].arguments[0], {
      sessionId: "cs_test_123",
      uid: "alice",
      product: "report",
      assessmentId: "a1",
      amountCents: 4900,
      currency: "usd",
    });
  });
  for (const [name, s] of [
    ["another app's session", session({ metadata: { ...session().metadata, app: "istartup" } })],
    ["another user's session", session({ metadata: { ...session().metadata, uid: "bob" } })],
    ["another assessment's session", session({ metadata: { ...session().metadata, assessment_id: "a2" } })],
    ["an unpaid session", session({ payment_status: "unpaid" })],
  ]) {
    test(`${name} is not marked paid`, async () => {
      deps.retrieveSession = mock.fn(async () => s);
      const body = await (await handleVerify(verifyReq("assessment=a1&session_id=cs_test_123"), deps)).json();
      assert.equal(body.unlocked, false);
      assert.equal(deps.markPaid.mock.callCount(), 0);
    });
  }
  test("a malformed session id is never sent to Stripe", async () => {
    await handleVerify(verifyReq("assessment=a1&session_id=../../v1/charges"), deps);
    assert.equal(deps.retrieveSession.mock.callCount(), 0);
  });
  test("502 when Stripe can't be reached", async () => {
    deps.retrieveSession = mock.fn(async () => {
      throw new Error("timeout");
    });
    assert.equal((await handleVerify(verifyReq("assessment=a1&session_id=cs_test_123"), deps)).status, 502);
  });
});

describe("POST /api/webhooks/stripe", () => {
  const webhookDeps = () => ({ webhookSecret: WEBHOOK_SECRET, markPaid: deps.markPaid, markFailed: deps.markFailed });
  const event = (type, object = session()) => JSON.stringify({ id: "evt_1", type, data: { object } });
  const hook = (raw, signature = sign(raw)) =>
    new Request("http://localhost/api/webhooks/stripe", { method: "POST", headers: signature ? { "Stripe-Signature": signature } : {}, body: raw });

  test("handles exactly the three checkout session events", () => {
    assert.deepEqual([...HANDLED_EVENTS], [
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.async_payment_failed",
    ]);
  });
  test("503 when STRIPE_WEBHOOK_SECRET is not set", async () => {
    const raw = event("checkout.session.completed");
    assert.equal((await handleStripeWebhook(hook(raw), { ...webhookDeps(), webhookSecret: null })).status, 503);
  });
  test("400 for a missing or wrong signature, and nothing is written", async () => {
    const raw = event("checkout.session.completed");
    assert.equal((await handleStripeWebhook(hook(raw, null), webhookDeps())).status, 400);
    assert.equal((await handleStripeWebhook(hook(raw, sign(raw, "whsec_wrong")), webhookDeps())).status, 400);
    assert.equal(deps.markPaid.mock.callCount(), 0);
  });
  test("checkout.session.completed (paid) marks the purchase paid", async () => {
    const res = await handleStripeWebhook(hook(event("checkout.session.completed")), webhookDeps());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true, result: "updated" });
    assert.equal(deps.markPaid.mock.calls[0].arguments[0].sessionId, "cs_test_123");
  });
  test("checkout.session.completed (unpaid, delayed method) waits for the async event", async () => {
    const res = await handleStripeWebhook(hook(event("checkout.session.completed", session({ payment_status: "unpaid" }))), webhookDeps());
    assert.deepEqual(await res.json(), { received: true, result: "pending" });
    assert.equal(deps.markPaid.mock.callCount(), 0);
  });
  test("async_payment_succeeded marks paid; async_payment_failed marks failed", async () => {
    await handleStripeWebhook(hook(event("checkout.session.async_payment_succeeded")), webhookDeps());
    assert.equal(deps.markPaid.mock.callCount(), 1);
    await handleStripeWebhook(hook(event("checkout.session.async_payment_failed", session({ payment_status: "unpaid" }))), webhookDeps());
    assert.equal(deps.markFailed.mock.callCount(), 1);
  });
  test("a redelivered event is answered 200 (the store makes it a no-op)", async () => {
    deps.markPaid = mock.fn(async () => "unchanged");
    const raw = event("checkout.session.completed");
    const res = await handleStripeWebhook(hook(raw), webhookDeps());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true, result: "unchanged" });
  });
  test("another ScienceWerx app's event (shared Stripe account) is ignored with 200", async () => {
    for (const app of ["istartup", "prismscore", undefined]) {
      const s = session({ metadata: { ...session().metadata, app } });
      for (const type of HANDLED_EVENTS) {
        const res = await handleStripeWebhook(hook(event(type, s)), webhookDeps());
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { received: true, ignored: "other_app" });
      }
    }
    assert.equal(deps.markPaid.mock.callCount(), 0);
    assert.equal(deps.markFailed.mock.callCount(), 0);
  });
  test("unknown event types are acknowledged with 200 and ignored", async () => {
    const res = await handleStripeWebhook(hook(event("invoice.paid")), webhookDeps());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true, ignored: "event_type" });
    assert.equal(deps.markPaid.mock.callCount(), 0);
  });
  test("a FounderFit session with incomplete metadata is ignored with 200", async () => {
    const res = await handleStripeWebhook(hook(event("checkout.session.completed", session({ metadata: { app: PAYMENTS_APP } }))), webhookDeps());
    assert.deepEqual(await res.json(), { received: true, ignored: "invalid_metadata" });
  });
  test("500 when the write fails, so Stripe retries", async () => {
    deps.markPaid = mock.fn(async () => {
      throw new Error("firestore down");
    });
    assert.equal((await handleStripeWebhook(hook(event("checkout.session.completed")), webhookDeps())).status, 500);
  });
});

describe("narrative paywall", () => {
  const body = {
    audience: "decision_maker",
    candidateName: "Sample",
    asset_context: { name: "Asset" },
    result: { ffi: 67 },
  };
  const narrReq = (extra = {}) =>
    new Request("http://localhost/api/narrative", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer good-token" },
      body: JSON.stringify({ ...body, ...extra }),
    });
  let ndeps;
  beforeEach(() => {
    ndeps = {
      verifyIdToken: deps.verifyIdToken,
      accessPolicy: POLICY,
      consumeQuota: mock.fn(async () => ({ allowed: true, used: 1, limit: 30 })),
      generate: mock.fn(async () => "Narrative"),
    };
  });
  test("paywall off (no hasReportAccess): unchanged, no assessmentId needed", async () => {
    const res = await handleNarrativeRequest(narrReq(), ndeps);
    assert.equal(res.status, 200);
  });
  test("paywall on: 402 without a paid report, and neither the quota nor the model is used", async () => {
    ndeps.hasReportAccess = mock.fn(async () => false);
    for (const extra of [{}, { assessmentId: "a1" }, { assessmentId: "../bad" }]) {
      const res = await handleNarrativeRequest(narrReq(extra), ndeps);
      assert.equal(res.status, 402);
      assert.equal((await res.json()).error, "payment_required");
    }
    assert.equal(ndeps.consumeQuota.mock.callCount(), 0);
    assert.equal(ndeps.generate.mock.callCount(), 0);
  });
  test("paywall on: a paid report gets its narrative", async () => {
    ndeps.hasReportAccess = mock.fn(async (uid, id) => uid === "alice" && id === "a1");
    const res = await handleNarrativeRequest(narrReq({ assessmentId: "a1" }), ndeps);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { narrative: "Narrative" });
  });
  test("paywall on: 503 when the entitlement can't be checked", async () => {
    ndeps.hasReportAccess = mock.fn(async () => {
      throw new Error("firestore down");
    });
    assert.equal((await handleNarrativeRequest(narrReq({ assessmentId: "a1" }), ndeps)).status, 503);
  });
});
