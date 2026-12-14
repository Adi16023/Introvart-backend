import { shopifyAdminGraphql, shopifyConfigured, numericIdFromGid } from "./client";
import { HttpError } from "../../lib/http";

export type StorefrontOffer = {
  code: string;
  label: string;
  kind: "percent" | "flat" | "shipping";
  value: number;
  min: number;
  /** Automatic discounts have no checkout code. */
  automatic?: boolean;
  /** Human-readable terms from Shopify (eligibility, minimum, limits, stacking, dates). */
  details?: string[];
};

type CollectionDiscount = {
  title: string;
  percent: number | null;
  collectionHandles: string[];
  collectionIds: string[];
};

let cache: { at: number; badges: Map<string, string>; offers: StorefrontOffer[] } | null = null;
const TTL_MS = 60_000;

function percentOf(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  // Shopify stores percentage as a fraction (0.5 = 50%).
  return value <= 1 ? Math.round(value * 100) : Math.round(value);
}

function badgeFor(title: string, percent: number | null) {
  if (percent && percent > 0) return `${percent}% off`;
  return title.trim() || "Sale";
}

async function loadCollectionDiscounts(): Promise<CollectionDiscount[]> {
  const data = await shopifyAdminGraphql<{
    automaticDiscountNodes: {
      nodes: Array<{
        automaticDiscount?: {
          title?: string;
          status?: string;
          customerGets?: {
            value?: { percentage?: number } | null;
            items?: {
              collections?: { nodes: Array<{ id: string; handle: string }> } | null;
            } | null;
          } | null;
        } | null;
      }>;
    };
  }>(`query {
    automaticDiscountNodes(first: 50, query: "status:active") {
      nodes {
        automaticDiscount {
          ... on DiscountAutomaticBasic {
            title
            status
            customerGets {
              value { ... on DiscountPercentage { percentage } }
              items {
                ... on DiscountCollections {
                  collections(first: 25) { nodes { id handle } }
                }
              }
            }
          }
        }
      }
    }
  }`);

  return data.automaticDiscountNodes.nodes.flatMap((node) => {
    const discount = node.automaticDiscount;
    if (!discount?.title || discount.status !== "ACTIVE") return [];
    const collections = discount.customerGets?.items?.collections?.nodes ?? [];
    if (!collections.length) return [];
    return [{
      title: discount.title,
      percent: percentOf(discount.customerGets?.value?.percentage),
      collectionHandles: collections.map((c) => c.handle),
      collectionIds: collections.map((c) => c.id),
    }];
  });
}

async function loadCodeOffers(): Promise<StorefrontOffer[]> {
  const data = await shopifyAdminGraphql<{
    codeDiscountNodes: {
      nodes: Array<{
        codeDiscount?: {
          title?: string;
          summary?: string;
          codes?: { nodes: Array<{ code: string }> };
          customerGets?: {
            value?:
              | { percentage?: number; amount?: { amount: string } }
              | null;
          } | null;
          minimumRequirement?: {
            greaterThanOrEqualToSubtotal?: { amount: string } | null;
          } | null;
        } | null;
      }>;
    };
  }>(`query {
    codeDiscountNodes(first: 50, query: "status:active") {
      nodes {
        codeDiscount {
          ... on DiscountCodeBasic {
            title
            summary
            codes(first: 5) { nodes { code } }
            customerGets {
              value {
                ... on DiscountPercentage { percentage }
                ... on DiscountAmount { amount { amount } }
              }
            }
            minimumRequirement {
              ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
            }
          }
        }
      }
    }
  }`);

  const offers: StorefrontOffer[] = [];
  for (const node of data.codeDiscountNodes.nodes) {
    const discount = node.codeDiscount;
    if (!discount?.title) continue;
    const code = discount.codes?.nodes?.[0]?.code;
    if (!code) continue;
    // Code discounts have no separate title in Shopify (the title is the code), so show Shopify's summary instead.
    const title = discount.summary?.trim() || discount.title;
    const percentage = percentOf(discount.customerGets?.value?.percentage);
    const amount = Number(discount.customerGets?.value?.amount?.amount || 0);
    const min = Math.round(Number(discount.minimumRequirement?.greaterThanOrEqualToSubtotal?.amount || 0));
    if (percentage && percentage > 0) {
      offers.push({ code, label: title || `${percentage}% off`, kind: "percent", value: percentage, min });
    } else if (amount > 0) {
      offers.push({ code, label: title || `₹${Math.round(amount)} off`, kind: "flat", value: Math.round(amount), min });
    } else {
      offers.push({ code, label: title, kind: "percent", value: 0, min });
    }
  }
  return offers;
}

function shortDate(iso?: string | null) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}

/** Best-effort extra terms for each code. Any failure just leaves the offers without details. */
async function loadCodeOfferDetails(): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  try {
    const data = await shopifyAdminGraphql<{
      codeDiscountNodes: {
        nodes: Array<{
          codeDiscount?: {
            codes?: { nodes: Array<{ code: string }> };
            startsAt?: string | null;
            endsAt?: string | null;
            usageLimit?: number | null;
            appliesOncePerCustomer?: boolean | null;
            customerSelection?: { __typename?: string } | null;
            combinesWith?: { orderDiscounts?: boolean; productDiscounts?: boolean; shippingDiscounts?: boolean } | null;
            minimumRequirement?: {
              __typename?: string;
              greaterThanOrEqualToSubtotal?: { amount: string } | null;
              greaterThanOrEqualToQuantity?: string | null;
            } | null;
          } | null;
        }>;
      };
    }>(`query {
      codeDiscountNodes(first: 50, query: "status:active") {
        nodes {
          codeDiscount {
            ... on DiscountCodeBasic {
              codes(first: 1) { nodes { code } }
              startsAt
              endsAt
              usageLimit
              appliesOncePerCustomer
              customerSelection { __typename }
              combinesWith { orderDiscounts productDiscounts shippingDiscounts }
              minimumRequirement {
                __typename
                ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
                ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
              }
            }
          }
        }
      }
    }`);
    for (const node of data.codeDiscountNodes.nodes) {
      const d = node.codeDiscount;
      const code = d?.codes?.nodes?.[0]?.code;
      if (!d || !code) continue;
      const lines: string[] = [];
      const type = d.customerSelection?.__typename ?? "";
      lines.push(/Customers$/.test(type) ? "Specific customers only" : /Segments?$/.test(type) || /Groups?$/.test(type) ? "Selected customer groups only" : "All customers");
      const subtotal = Math.round(Number(d.minimumRequirement?.greaterThanOrEqualToSubtotal?.amount || 0));
      const quantity = Number(d.minimumRequirement?.greaterThanOrEqualToQuantity || 0);
      lines.push(subtotal > 0 ? `Minimum purchase of ₹${subtotal}` : quantity > 0 ? `Minimum ${quantity} items` : "No minimum purchase requirement");
      if (d.usageLimit) lines.push(`Limited to ${d.usageLimit} uses`);
      else lines.push("No usage limits");
      if (d.appliesOncePerCustomer) lines.push("One use per customer");
      const combine = d.combinesWith;
      const combinable = [combine?.productDiscounts && "product", combine?.orderDiscounts && "order", combine?.shippingDiscounts && "shipping"].filter(Boolean);
      lines.push(combinable.length ? `Can combine with ${combinable.join(", ")} discounts` : "Can't combine with other discounts");
      const from = shortDate(d.startsAt);
      const to = shortDate(d.endsAt);
      if (to) lines.push(from ? `Valid ${from} to ${to}` : `Ends ${to}`);
      else if (from) lines.push(`Active from ${from}`);
      result.set(code.toLowerCase(), lines);
    }
  } catch {
    /* details are optional */
  }
  return result;
}

async function productIdsForCollection(handle: string): Promise<string[]> {
  const data = await shopifyAdminGraphql<{
    collectionByHandle: { products: { nodes: Array<{ id: string }> } } | null;
  }>(
    `query($handle: String!) {
      collectionByHandle(handle: $handle) {
        products(first: 100) { nodes { id } }
      }
    }`,
    { handle },
  );
  return (data.collectionByHandle?.products.nodes ?? [])
    .map((product) => numericIdFromGid(product.id))
    .filter(Boolean) as string[];
}

async function offersFromProductTags(): Promise<{ offers: StorefrontOffer[]; badges: Map<string, string> }> {
  const data = await shopifyAdminGraphql<{
    products: { nodes: Array<{ id: string; tags: string[] }> };
  }>(`query {
    products(first: 100, query: "status:active tag:offer:*") {
      nodes { id tags }
    }
  }`);
  const badges = new Map<string, string>();
  const labels = new Set<string>();
  for (const product of data.products.nodes) {
    const shopifyId = numericIdFromGid(product.id);
    const offerTag = product.tags.find((tag) => /^offer:/i.test(tag));
    if (!offerTag || !shopifyId) continue;
    const label = offerTag.replace(/^offer:/i, "").trim();
    if (!label) continue;
    badges.set(shopifyId, label);
    labels.add(label);
  }
  const offers: StorefrontOffer[] = [...labels].map((label) => {
    const percentMatch = label.match(/(\d+)\s*%/);
    const percent = percentMatch ? Number(percentMatch[1]) : 0;
    return {
      code: "",
      label,
      kind: percent > 0 ? "percent" : "flat",
      value: percent,
      min: 0,
      automatic: true,
    };
  });
  return { offers, badges };
}

async function refreshDiscountCache() {
  const badges = new Map<string, string>();
  let offers: StorefrontOffer[] = [];

  try {
    const [collectionDiscounts, codeOffers] = await Promise.all([
      loadCollectionDiscounts(),
      loadCodeOffers(),
    ]);
    // Manual offers = code discounts only. Automatic collection/product discounts stay on product/cart lines.
    const details = await loadCodeOfferDetails();
    offers = codeOffers
      .filter((offer) => Boolean(offer.code?.trim()) && !offer.automatic)
      .map((offer) => ({ ...offer, details: details.get(offer.code.toLowerCase()) }));
    for (const discount of collectionDiscounts) {
      const label = badgeFor(discount.title, discount.percent);
      for (const handle of discount.collectionHandles) {
        const ids = await productIdsForCollection(handle);
        for (const id of ids) badges.set(id, label);
      }
    }
  } catch (error) {
    // Custom app may lack read_discounts — fall back to offer:* product tags for badges only.
    if (!(error instanceof HttpError) || error.status !== 403) {
      const message = error instanceof Error ? error.message : "";
      if (!/ACCESS_DENIED|access scope|read_discounts/i.test(message)) throw error;
    }
    const tagged = await offersFromProductTags();
    for (const [id, label] of tagged.badges) badges.set(id, label);
    offers = [];
  }

  // Deduplicate manual code offers.
  const seen = new Set<string>();
  offers = offers.filter((offer) => {
    if (!offer.code?.trim() || offer.automatic) return false;
    const key = offer.code.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  cache = { at: Date.now(), badges, offers };
  return cache;
}

async function discountCache() {
  if (!shopifyConfigured()) return { badges: new Map<string, string>(), offers: [] as StorefrontOffer[] };
  if (cache && Date.now() - cache.at < TTL_MS) return cache;
  return refreshDiscountCache();
}

export async function listShopifyOffers(): Promise<StorefrontOffer[]> {
  return (await discountCache()).offers;
}

/** Resolve a manual Shopify discount code into the shape checkout totals expects. */
export async function resolveShopifyCodeCoupon(code: string): Promise<{
  code: string;
  label: string;
  kind: "percent" | "flat" | "shipping";
  value: number;
  min: number;
  active: boolean;
  usageLimit: number | null;
  used: number;
  startsAt: Date | null;
  endsAt: Date | null;
  oncePerCustomer: boolean;
  collectionSlugs: string[];
} | null> {
  if (!shopifyConfigured() || !code.trim()) return null;
  try {
    const data = await shopifyAdminGraphql<{
      codeDiscountNodeByCode: {
        codeDiscount?: {
          title?: string;
          status?: string;
          startsAt?: string | null;
          endsAt?: string | null;
          codes?: { nodes: Array<{ code: string }> };
          customerGets?: {
            value?: { percentage?: number; amount?: { amount: string } } | null;
          } | null;
          minimumRequirement?: {
            greaterThanOrEqualToSubtotal?: { amount: string } | null;
          } | null;
          appliesOncePerCustomer?: boolean;
        } | null;
      } | null;
    }>(
      `query($code: String!) {
        codeDiscountNodeByCode(code: $code) {
          codeDiscount {
            ... on DiscountCodeBasic {
              title
              status
              startsAt
              endsAt
              appliesOncePerCustomer
              codes(first: 5) { nodes { code } }
              customerGets {
                value {
                  ... on DiscountPercentage { percentage }
                  ... on DiscountAmount { amount { amount } }
                }
              }
              minimumRequirement {
                ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
              }
            }
          }
        }
      }`,
      { code: code.trim() },
    );
    const discount = data.codeDiscountNodeByCode?.codeDiscount;
    if (!discount?.title) return null;
    const resolvedCode = discount.codes?.nodes?.[0]?.code || code.trim().toUpperCase();
    const percentage = percentOf(discount.customerGets?.value?.percentage);
    const amount = Math.round(Number(discount.customerGets?.value?.amount?.amount || 0));
    const min = Math.round(Number(discount.minimumRequirement?.greaterThanOrEqualToSubtotal?.amount || 0));
    const kind = percentage && percentage > 0 ? "percent" as const : "flat" as const;
    const value = kind === "percent" ? (percentage ?? 0) : amount;
    return {
      code: resolvedCode,
      label: discount.title,
      kind,
      value,
      min,
      active: discount.status === "ACTIVE",
      usageLimit: null,
      used: 0,
      startsAt: discount.startsAt ? new Date(discount.startsAt) : null,
      endsAt: discount.endsAt ? new Date(discount.endsAt) : null,
      oncePerCustomer: Boolean(discount.appliesOncePerCustomer),
      collectionSlugs: [],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/ACCESS_DENIED|access scope|read_discounts/i.test(message)) return null;
    throw error;
  }
}

/** Shopify numeric product id → badge text (e.g. "50% off"). */
export async function shopifyDiscountBadgesByProductId(): Promise<Map<string, string>> {
  return (await discountCache()).badges;
}

export function discountBadgeFromTags(tags: string[] | undefined | null): string | null {
  const offerTag = (tags ?? []).find((tag) => /^offer:/i.test(tag));
  if (!offerTag) return null;
  const label = offerTag.replace(/^offer:/i, "").trim();
  return label || null;
}
