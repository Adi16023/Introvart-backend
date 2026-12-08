import crypto from "node:crypto";
import { env } from "../../lib/env";
import { HttpError } from "../../lib/http";

export type ShopifyGqlError = { message: string; extensions?: { code?: string } };
export type ShopifyGqlResult<T> = { data?: T; errors?: ShopifyGqlError[] };

type TokenCache = { accessToken: string; expiresAt: number };
let tokenCache: TokenCache | null = null;

export function shopifyConfigured() {
  const { shopDomain, clientId, clientSecret, adminAccessToken } = env.shopify;
  return Boolean(shopDomain && ((clientId && clientSecret) || adminAccessToken));
}

export function shopifyAdminUrl() {
  return `https://${env.shopify.shopDomain}/admin/api/${env.shopify.apiVersion}/graphql.json`;
}

async function fetchClientCredentialsToken() {
  const { shopDomain, clientId, clientSecret } = env.shopify;
  const response = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const raw = await response.text();
  let payload: {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  } = {};
  try {
    payload = JSON.parse(raw) as typeof payload;
  } catch {
    throw new HttpError(502, `Shopify token endpoint returned non-JSON (${response.status})`);
  }
  if (!response.ok || !payload.access_token) {
    const detail = payload.error_description || payload.error || `Shopify token request failed (${response.status})`;
    if (payload.error === "app_not_installed") {
      throw new HttpError(503, `Install the Shopify app on ${shopDomain} first, then retry.`, payload);
    }
    throw new HttpError(502, detail, payload);
  }
  const expiresInMs = Math.max(60, Number(payload.expires_in ?? 86400) - 120) * 1000;
  tokenCache = { accessToken: payload.access_token, expiresAt: Date.now() + expiresInMs };
  return tokenCache.accessToken;
}

/** Admin access token: static legacy token, or short-lived client-credentials token. */
export async function getShopifyAdminToken() {
  if (env.shopify.adminAccessToken) return env.shopify.adminAccessToken;
  if (tokenCache && tokenCache.expiresAt > Date.now()) return tokenCache.accessToken;
  return fetchClientCredentialsToken();
}

export async function shopifyAdminGraphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  if (!shopifyConfigured()) throw new HttpError(503, "Shopify is not configured");

  const run = async (token: string) => {
    const response = await fetch(shopifyAdminUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: JSON.stringify({ query, variables }),
    });
    const payload = (await response.json()) as ShopifyGqlResult<T>;
    return { response, payload };
  };

  let token = await getShopifyAdminToken();
  let { response, payload } = await run(token);

  // One retry with a fresh token if auth looks stale.
  if (response.status === 401 && env.shopify.clientId && env.shopify.clientSecret) {
    tokenCache = null;
    token = await fetchClientCredentialsToken();
    ({ response, payload } = await run(token));
  }

  if (!response.ok) {
    throw new HttpError(502, `Shopify Admin API HTTP ${response.status}`, payload);
  }
  if (payload.errors?.length) {
    throw new HttpError(502, payload.errors.map((error) => error.message).join("; "), payload.errors);
  }
  if (!payload.data) throw new HttpError(502, "Shopify Admin API returned no data");
  return payload.data;
}

/** Verify Shopify webhook HMAC (base64 of sha256 over raw body). */
export function verifyShopifyWebhookHmac(rawBody: Buffer, hmacHeader: string | undefined) {
  if (!env.shopify.webhookSecret || !hmacHeader) return false;
  const digest = crypto.createHmac("sha256", env.shopify.webhookSecret).update(rawBody).digest("base64");
  const a = Buffer.from(digest);
  const b = Buffer.from(hmacHeader);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function money(amount: number) {
  return { amount: Number(amount).toFixed(2), currencyCode: env.shopify.currency };
}

export function gid(resource: "Product" | "ProductVariant" | "Order" | "MetafieldDefinition", id: string | number) {
  const value = String(id);
  if (value.startsWith("gid://")) return value;
  return `gid://shopify/${resource}/${value}`;
}

export function numericIdFromGid(gidValue: string | null | undefined) {
  if (!gidValue) return null;
  const match = /\/(\d+)$/.exec(gidValue);
  return match ? match[1] : gidValue;
}
