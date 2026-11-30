// Purchases store (entitlements) against the Firestore emulator with the Admin SDK, as the payment routes use it.
// Run with: npm run test:firestore (needs Java + firebase-tools; emulators:exec sets FIRESTORE_EMULATOR_HOST).
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { priceFor } from "../src/lib/payments/products.ts";
import {
  PURCHASES_COLLECTION,
  assessmentExists,
  hasEntitlement,
  markStripePurchaseFailed,
  markStripePurchasePaid,
  recordMockPurchase,
  recordPendingStripePurchase,
  stripePurchaseId,
} from "../src/lib/payments/store.ts";

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "run through npm run test:firestore so the emulator is used");
const app = initializeApp({ projectId: "demo-founder-fit" }, "payments-store-test");
const db = getFirestore(app);
const price = priceFor("report", {});
const outcome = { sessionId: "cs_test_1", uid: "alice", product: "report", assessmentId: "a1", amountCents: 4900, currency: "usd" };

async function clear() {
  const snap = await db.collection(PURCHASES_COLLECTION).get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
  await db.doc("users/alice/assessments/a1").delete();
}
beforeEach(clear);
after(() => deleteApp(app));

describe("purchases store", () => {
  test("assessmentExists checks the caller's own path and rejects bad ids", async () => {
    await db.doc("users/alice/assessments/a1").set({ ownerUid: "alice" });
    assert.equal(await assessmentExists(db, "alice", "a1"), true);
    assert.equal(await assessmentExists(db, "bob", "a1"), false);
    assert.equal(await assessmentExists(db, "alice", "a2"), false);
    assert.equal(await assessmentExists(db, "alice", "a/1"), false);
  });

  test("pending -> paid via the webhook or verify, idempotently; entitlement is per user and assessment", async () => {
    await recordPendingStripePurchase(db, { uid: "alice", assessmentId: "a1", price, sessionId: "cs_test_1" });
    assert.equal(await hasEntitlement(db, "alice", "report", "a1"), false);

    assert.equal(await markStripePurchasePaid(db, outcome), "updated");
    assert.equal(await markStripePurchasePaid(db, outcome), "unchanged");
    assert.equal(await hasEntitlement(db, "alice", "report", "a1"), true);
    assert.equal(await hasEntitlement(db, "alice", "report", "a2"), false);
    assert.equal(await hasEntitlement(db, "bob", "report", "a1"), false);

    const doc = await db.doc(`${PURCHASES_COLLECTION}/${stripePurchaseId("cs_test_1")}`).get();
    assert.equal(doc.get("status"), "paid");
    assert.equal(doc.get("app"), "founderfit");
    assert.equal(doc.get("amountCents"), 4900);
    assert.ok(doc.get("paidAt"));
    // A late pending write (e.g. a retried checkout response) never downgrades it.
    await recordPendingStripePurchase(db, { uid: "alice", assessmentId: "a1", price, sessionId: "cs_test_1" });
    assert.equal((await doc.ref.get()).get("status"), "paid");
  });

  test("the webhook can arrive before the pending write: the purchase is created from the metadata", async () => {
    assert.equal(await markStripePurchasePaid(db, outcome), "updated");
    const doc = await db.doc(`${PURCHASES_COLLECTION}/${stripePurchaseId("cs_test_1")}`).get();
    assert.equal(doc.get("uid"), "alice");
    assert.equal(doc.get("assessmentId"), "a1");
    assert.equal(doc.get("provider"), "stripe");
    assert.equal(await hasEntitlement(db, "alice", "report", "a1"), true);
  });

  test("a failed delayed payment marks the purchase failed, but never un-pays a paid one", async () => {
    await recordPendingStripePurchase(db, { uid: "alice", assessmentId: "a1", price, sessionId: "cs_test_1" });
    assert.equal(await markStripePurchaseFailed(db, outcome), "updated");
    assert.equal(await markStripePurchaseFailed(db, outcome), "unchanged");
    assert.equal(await hasEntitlement(db, "alice", "report", "a1"), false);

    await recordPendingStripePurchase(db, { uid: "alice", assessmentId: "a2", price, sessionId: "cs_test_2" });
    const paid = { ...outcome, sessionId: "cs_test_2", assessmentId: "a2" };
    await markStripePurchasePaid(db, paid);
    assert.equal(await markStripePurchaseFailed(db, paid), "unchanged");
    assert.equal(await hasEntitlement(db, "alice", "report", "a2"), true);
  });

  test("mock purchases grant the entitlement and are idempotent", async () => {
    await recordMockPurchase(db, { uid: "alice", assessmentId: "a1", price });
    await recordMockPurchase(db, { uid: "alice", assessmentId: "a1", price });
    assert.equal(await hasEntitlement(db, "alice", "report", "a1"), true);
    assert.equal((await db.collection(PURCHASES_COLLECTION).get()).size, 1);
  });
});
