import { recordError } from "@/lib/observability";
import { handleCheckout } from "@/lib/payments/handlers";
import { paymentsDeps } from "@/lib/payments/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const res = await handleCheckout(req, paymentsDeps());
  if (res.status >= 500) recordError(new Error(`checkout answered ${res.status}`), { route: "POST /api/checkout" });
  return res;
}
