import { prisma } from "../lib/db";
import { uid } from "../lib/http";
import { gid, money, shopifyAdminGraphql, shopifyConfigured } from "./shopify/client";
import { invalidateStorefrontHome } from "./storefront";

export const MAX_SALE_PRODUCTS = 50;

type Original = { id: string; price: number; compareAt: number | null };
type ShopifyProduct = { id: string; variants: { nodes: { id: string; price: string; compareAtPrice: string | null }[] } };

export type SaleResult = { productId: string; ok: boolean; error?: string };

async function readShopifyVariants(shopifyProductIds: string[]) {
  const ids = shopifyProductIds.map((id) => gid("Product", id));
  const data = await shopifyAdminGraphql<{ nodes: (ShopifyProduct | null)[] }>(
    `query Variants($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id variants(first: 100) { nodes { id price compareAtPrice } } } } }`,
    { ids },
  );
  const byProduct = new Map<string, Original[]>();
  for (const node of data.nodes) {
    if (!node?.id) continue;
    byProduct.set(node.id, node.variants.nodes.map((variant) => ({ id: variant.id, price: Number(variant.price), compareAt: variant.compareAtPrice ? Number(variant.compareAtPrice) : null })));
  }
  return byProduct;
}

async function writeVariants(shopifyProductId: string, variants: { id: string; price: number; compareAt: number | null }[]) {
  const data = await shopifyAdminGraphql<{ productVariantsBulkUpdate: { userErrors: { message: string }[] } }>(
    `mutation Update($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } }
    }`,
    {
      productId: gid("Product", shopifyProductId),
      variants: variants.map((variant) => ({ id: variant.id, price: money(variant.price).amount, compareAtPrice: variant.compareAt == null ? null : money(variant.compareAt).amount })),
    },
  );
  const errors = data.productVariantsBulkUpdate.userErrors;
  if (errors.length) throw new Error(errors[0].message);
}

/** Runs the work for a few products at a time so Shopify's rate limit is respected. */
async function inBatches<T, R>(items: T[], size: number, work: (item: T) => Promise<R>) {
  const out: R[] = [];
  for (let index = 0; index < items.length; index += size) out.push(...await Promise.all(items.slice(index, index + size).map(work)));
  return out;
}

export function salePrice(original: number, percent: number) {
  return Math.max(1, Math.round(original * (1 - percent / 100)));
}

/** Puts a percentage off the given works of one artist. Shoppers see it straight away. */
export async function applySale(artistId: string, productIds: string[], percent: number, endsAt: Date | null): Promise<SaleResult[]> {
  if (!shopifyConfigured()) throw new Error("Shopify is not connected");
  const products = await prisma.product.findMany({ where: { id: { in: productIds }, artistId }, select: { id: true, status: true, shopifyProductId: true, title: true } });
  const known = new Map(products.map((product) => [product.id, product]));
  const results: SaleResult[] = [];
  const eligible = [];
  for (const id of productIds) {
    const product = known.get(id);
    if (!product) results.push({ productId: id, ok: false, error: "Not one of your works" });
    else if (product.status !== "approved" || !product.shopifyProductId) results.push({ productId: id, ok: false, error: "Only live works can be discounted" });
    else eligible.push({ ...product, shopifyProductId: product.shopifyProductId });
  }
  if (!eligible.length) return results;

  const active = await prisma.productSale.findMany({ where: { productId: { in: eligible.map((product) => product.id) }, status: "active" } });
  const activeByProduct = new Map(active.map((sale) => [sale.productId, sale]));
  const needRead = eligible.filter((product) => !activeByProduct.has(product.id));
  const live = needRead.length ? await readShopifyVariants(needRead.map((product) => product.shopifyProductId)) : new Map<string, Original[]>();

  const done = await inBatches(eligible, 5, async (product): Promise<SaleResult> => {
    try {
      const existing = activeByProduct.get(product.id);
      // While a sale is on, Shopify shows the sale price, so the saved originals are the truth.
      const originals = existing ? (existing.variants as Original[]) : live.get(gid("Product", product.shopifyProductId));
      if (!originals?.length) throw new Error("Could not read the prices from Shopify");
      await writeVariants(product.shopifyProductId, originals.map((variant) => ({
        id: variant.id,
        price: salePrice(variant.price, percent),
        compareAt: Math.max(variant.compareAt ?? 0, variant.price),
      })));
      await prisma.$transaction([
        ...(existing ? [prisma.productSale.update({ where: { id: existing.id }, data: { status: "ended", endedAt: new Date() } })] : []),
        prisma.productSale.create({ data: { id: uid("SL"), artistId, productId: product.id, percent, endsAt, variants: originals } }),
      ]);
      return { productId: product.id, ok: true };
    } catch (error) {
      return { productId: product.id, ok: false, error: error instanceof Error ? error.message : "Could not update the price" };
    }
  });
  invalidateStorefrontHome();
  return [...results, ...done];
}

/** Brings the original prices back. */
export async function endSales(saleIds: string[]): Promise<SaleResult[]> {
  const sales = await prisma.productSale.findMany({ where: { id: { in: saleIds }, status: "active" } });
  const products = await prisma.product.findMany({ where: { id: { in: sales.map((sale) => sale.productId) } }, select: { id: true, shopifyProductId: true } });
  const shopifyId = new Map(products.map((product) => [product.id, product.shopifyProductId]));
  const results = await inBatches(sales, 5, async (sale): Promise<SaleResult> => {
    try {
      const productId = shopifyId.get(sale.productId);
      if (productId) await writeVariants(productId, (sale.variants as Original[]).map((variant) => ({ id: variant.id, price: variant.price, compareAt: variant.compareAt })));
      await prisma.productSale.update({ where: { id: sale.id }, data: { status: "ended", endedAt: new Date() } });
      return { productId: sale.productId, ok: true };
    } catch (error) {
      return { productId: sale.productId, ok: false, error: error instanceof Error ? error.message : "Could not restore the price" };
    }
  });
  if (sales.length) invalidateStorefrontHome();
  return results;
}

/** Ends sales whose time is up. Runs on a timer. */
export async function expireSales() {
  if (!shopifyConfigured()) return;
  const due = await prisma.productSale.findMany({ where: { status: "active", endsAt: { lte: new Date() } }, select: { id: true }, take: 200 });
  if (due.length) await endSales(due.map((sale) => sale.id));
}
