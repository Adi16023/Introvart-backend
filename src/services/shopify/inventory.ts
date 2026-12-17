import { shopifyAdminGraphql, shopifyConfigured } from "./client";

export type LiveStock = { quantity: number; policy: "deny" | "continue"; tracked: boolean };

const cache = new Map<string, { at: number; stock: LiveStock }>();
const TTL_MS = 15_000;

/** Current inventory for Shopify variants, so carts react to stock changes made in Shopify. Failures return what is known. */
export async function liveVariantStock(shopifyVariantIds: (string | null | undefined)[]): Promise<Map<string, LiveStock>> {
  const result = new Map<string, LiveStock>();
  if (!shopifyConfigured()) return result;
  const now = Date.now();
  const missing: string[] = [];
  for (const id of new Set(shopifyVariantIds.filter((value): value is string => Boolean(value)))) {
    const hit = cache.get(id);
    if (hit && now - hit.at < TTL_MS) result.set(id, hit.stock);
    else missing.push(id);
  }
  for (let start = 0; start < missing.length; start += 100) {
    const chunk = missing.slice(start, start + 100);
    try {
      const data = await shopifyAdminGraphql<{
        nodes: ({ id: string; inventoryQuantity: number | null; inventoryPolicy: string; inventoryItem: { tracked: boolean } | null } | null)[];
      }>(
        `query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id inventoryQuantity inventoryPolicy inventoryItem { tracked } } } }`,
        { ids: chunk.map((id) => `gid://shopify/ProductVariant/${id}`) },
      );
      for (const node of data.nodes) {
        if (!node?.id) continue;
        const id = node.id.replace("gid://shopify/ProductVariant/", "");
        const stock: LiveStock = {
          quantity: node.inventoryQuantity ?? 0,
          policy: (node.inventoryPolicy || "DENY").toLowerCase() === "continue" ? "continue" : "deny",
          tracked: Boolean(node.inventoryItem?.tracked),
        };
        cache.set(id, { at: now, stock });
        result.set(id, stock);
      }
    } catch {
      // Keep the stock we already have in the database.
    }
  }
  return result;
}

/** Overlay live stock onto a database variant. */
export function withStock<T extends { inventoryTracker: string; inventoryPolicy: string; inventoryQuantity: number; shopifyVariantId: string | null }>(variant: T, live: Map<string, LiveStock>): T {
  const stock = variant.shopifyVariantId ? live.get(variant.shopifyVariantId) : undefined;
  if (!stock) return variant;
  return { ...variant, inventoryTracker: stock.tracked ? "shopify" : "", inventoryPolicy: stock.policy, inventoryQuantity: stock.quantity };
}
