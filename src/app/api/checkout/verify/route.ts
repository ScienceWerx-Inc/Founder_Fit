import { handleVerify } from "@/lib/payments/handlers";
import { paymentsDeps } from "@/lib/payments/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return handleVerify(req, paymentsDeps());
}
