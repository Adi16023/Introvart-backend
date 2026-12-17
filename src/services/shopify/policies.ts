import { env } from "../../lib/env";

export type ShopifyPolicy = { slug: string; title: string; html: string; url: string };

/** Introvart policy slug → field on the Storefront API `shop` object. */
const FIELDS: Record<string, string> = {
  privacy: "privacyPolicy",
  returns: "refundPolicy",
  shipping: "shippingPolicy",
  terms: "termsOfService",
};

let cache: { at: number; policies: Record<string, ShopifyPolicy> } | null = null;
const TTL_MS = 10 * 60 * 1000;

export const shopifyPolicySlugs = Object.keys(FIELDS);

/** The store's legal pages as written in Shopify (Settings → Policies). Empty when they are not set up. */
export async function loadShopifyPolicies(): Promise<Record<string, ShopifyPolicy>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.policies;
  const { shopDomain, storefrontAccessToken, apiVersion } = env.shopify;
  if (!shopDomain || !storefrontAccessToken) return {};
  try {
    const response = await fetch(`https://${shopDomain}/api/${apiVersion}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Storefront-Access-Token": storefrontAccessToken },
      body: JSON.stringify({
        query: `{ shop { ${Object.values(FIELDS).map((field) => `${field} { title body url }`).join(" ")} } }`,
      }),
    });
    const json = (await response.json()) as { data?: { shop?: Record<string, { title: string; body: string; url: string } | null> } };
    const shop = json.data?.shop;
    if (!shop) return cache?.policies ?? {};
    const policies: Record<string, ShopifyPolicy> = {};
    for (const [slug, field] of Object.entries(FIELDS)) {
      const policy = shop[field];
      if (policy?.body?.trim()) policies[slug] = { slug, title: policy.title, html: policy.body, url: policy.url };
    }
    cache = { at: Date.now(), policies };
    return policies;
  } catch {
    return cache?.policies ?? {};
  }
}
