import { recordError } from "@/lib/observability";
import { handleStripeWebhook } from "@/lib/payments/handlers";
import { webhookDeps } from "@/lib/payments/server";

// Node runtime: the handler needs node:crypto and the exact raw body (req.text()) for the signature.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const res = await handleStripeWebhook(req, webhookDeps());
  if (res.status >= 500) recordError(new Error(`stripe webhook answered ${res.status}`), { route: "POST /api/webhooks/stripe" });
  return res;
}
