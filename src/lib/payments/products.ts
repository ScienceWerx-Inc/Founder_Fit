// What FounderFit sells, what it costs, and whether payment is required. Pure functions over the
// environment (no Firebase or network imports) so they can be unit tested and shared by the routes.
//
// To add a product: add its id to PRODUCT_IDS and an entry to PRODUCTS. The price always comes from
// the server (an env var with a default), never from the browser.

import { DEFAULT_FOUNDERFIT_PUBLIC_URL } from "../connect/env";

export const PAYMENTS_APP = "founderfit"; // metadata.app on every Checkout Session (the Stripe account is shared)

export const PRODUCT_IDS = ["report"] as const;
export type ProductId = (typeof PRODUCT_IDS)[number];

export type ProductDefinition = {
  name: string;
  description: string;
  /** Env var holding the price in the smallest currency unit (cents). */
  priceEnv: string;
  /**
   * PLACEHOLDER price used when the env var is unset. No real prices are defined yet; set the env var
   * in apphosting.yaml before turning the paywall on.
   */
  placeholderCents: number;
};

export const PRODUCTS: Record<ProductId, ProductDefinition> = {
  // One per assessment: unlocks the AI narrative and the PDF export of that saved report.
  report: {
    name: "FounderFit full report",
    description: "AI-written narrative and PDF export for one saved FounderFit assessment.",
    priceEnv: "FOUNDERFIT_REPORT_PRICE_CENTS",
    placeholderCents: 4900, // PLACEHOLDER ($49.00), not a decided price
  },
};

export type Price = { productId: ProductId; name: string; description: string; amountCents: number; currency: string };

type Env = Record<string, string | undefined>;

export function isProductId(value: unknown): value is ProductId {
  return typeof value === "string" && (PRODUCT_IDS as readonly string[]).includes(value);
}

function positiveInt(value: string | undefined): number | null {
  const n = Number((value ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function priceFor(productId: ProductId, env: Env = process.env): Price {
  const p = PRODUCTS[productId];
  const currency = ((env.PAYMENTS_CURRENCY ?? "").trim() || "usd").toLowerCase();
  return {
    productId,
    name: p.name,
    description: p.description,
    amountCents: positiveInt(env[p.priceEnv]) ?? p.placeholderCents,
    currency,
  };
}

/**
 * FOUNDERFIT_PAYWALL=on requires a paid "report" purchase for the AI narrative and PDF export.
 * Anything else (including unset) is off: everything stays free, exactly as before payments existed.
 */
export function paywallOn(env: Env = process.env): boolean {
  return (env.FOUNDERFIT_PAYWALL ?? "").trim().toLowerCase() === "on";
}

export type PaymentsMode = "stripe" | "mock" | "disabled";

/**
 * stripe:   STRIPE_SECRET_KEY is set; real Stripe Checkout.
 * mock:     no key and PAYMENTS_MODE=mock, or any non-production build; purchases complete instantly.
 * disabled: production without a key; checkout answers 503.
 */
export function paymentsMode(env: Env = process.env): PaymentsMode {
  if ((env.STRIPE_SECRET_KEY ?? "").trim()) return "stripe";
  if (env.PAYMENTS_MODE === "mock" || env.NODE_ENV !== "production") return "mock";
  return "disabled";
}

/**
 * Base URL Stripe sends the browser back to. FOUNDERFIT_PUBLIC_URL when set; otherwise the production
 * URL in production (the request origin can be an internal host behind App Hosting) and the request
 * origin in development.
 */
export function returnOrigin(requestUrl: string, env: Env = process.env): string {
  const configured = (env.FOUNDERFIT_PUBLIC_URL ?? "").trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // fall through
    }
  }
  if (env.NODE_ENV === "production") return DEFAULT_FOUNDERFIT_PUBLIC_URL;
  return new URL(requestUrl).origin;
}
