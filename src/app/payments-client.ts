// Browser side of the report paywall: asks the server whether the full report (AI narrative + PDF)
// is unlocked for a saved assessment, and starts checkout. With FOUNDERFIT_PAYWALL off the server
// always answers { paywall: false, unlocked: true }, so the UI behaves exactly as it did before.

export type ReportAccess = {
  paywall: boolean;
  unlocked: boolean;
  price?: { product: string; name: string; amountCents: number; currency: string };
};

type TokenSource = { getIdToken: () => Promise<string> };

export async function fetchReportAccess(user: TokenSource, assessmentId: string, sessionId?: string | null): Promise<ReportAccess> {
  const params = new URLSearchParams({ assessment: assessmentId });
  if (sessionId) params.set("session_id", sessionId);
  const res = await fetch(`/api/checkout/verify?${params}`, {
    headers: { Authorization: `Bearer ${await user.getIdToken()}` },
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`verify failed (${res.status}${data.error ? `: ${data.error}` : ""})`);
  return data as ReportAccess;
}

export type CheckoutStart = { url?: string; unlocked?: boolean; error?: string; message?: string };

export async function startReportCheckout(user: TokenSource, assessmentId: string): Promise<CheckoutStart> {
  const res = await fetch("/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await user.getIdToken()}` },
    body: JSON.stringify({ product: "report", assessmentId }),
  });
  const data = (await res.json().catch(() => ({}))) as CheckoutStart;
  if (!res.ok) return { error: data.error ?? `http_${res.status}`, message: data.message ?? "Could not start checkout. Please try again." };
  return data;
}

export function formatPrice(price: ReportAccess["price"]): string {
  if (!price) return "";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: price.currency.toUpperCase() }).format(price.amountCents / 100);
  } catch {
    return `${(price.amountCents / 100).toFixed(2)} ${price.currency.toUpperCase()}`;
  }
}
