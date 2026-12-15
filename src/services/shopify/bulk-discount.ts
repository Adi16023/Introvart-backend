import { gid, shopifyAdminGraphql } from "./client";

export type BulkDiscountResult = { id: string; ok: boolean; variants: number; error?: string };

type VariantNode = { id: string; price: string };

/**
 * Sets (or clears) the compare-at price on every variant so the selling price reads as `percent` off.
 * percent = 0 removes the discount. The storefront's "X% off" badge comes from this Shopify compare-at price.
 */
export async function applyBulkDiscount(ids: string[], percent: number): Promise<BulkDiscountResult[]> {
  const results: BulkDiscountResult[] = [];
  for (const id of ids) {
    try {
      const productId = gid("Product", id);
      const read = await shopifyAdminGraphql<{ product: { variants: { nodes: VariantNode[] } } | null }>(
        `query($id: ID!) { product(id: $id) { variants(first: 250) { nodes { id price } } } }`,
        { id: productId },
      );
      const variants = read.product?.variants.nodes ?? [];
      if (!read.product) throw new Error("Product not found in Shopify");
      if (!variants.length) throw new Error("Product has no variants");
      const input = variants.map((variant) => {
        const price = Number(variant.price);
        const compareAt = percent > 0 && price > 0 ? Math.max(Math.round(price / (1 - percent / 100)), Math.ceil(price) + 1) : null;
        return { id: variant.id, compareAtPrice: compareAt === null ? null : compareAt.toFixed(2) };
      });
      const write = await shopifyAdminGraphql<{
        productVariantsBulkUpdate: { userErrors: { field: string[] | null; message: string }[] };
      }>(
        `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } }
        }`,
        { productId, variants: input },
      );
      const errors = write.productVariantsBulkUpdate.userErrors;
      if (errors.length) throw new Error(errors.map((entry) => entry.message).join("; "));
      results.push({ id, ok: true, variants: variants.length });
    } catch (error) {
      results.push({ id, ok: false, variants: 0, error: error instanceof Error ? error.message.slice(0, 200) : "Update failed" });
    }
  }
  return results;
}
