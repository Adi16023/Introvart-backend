import type { Artist, Product, ProductVariant } from "@prisma/client";
import { prisma } from "../../lib/db";
import { badRequest, HttpError, notFound } from "../../lib/http";
import { gid, money, numericIdFromGid, shopifyAdminGraphql, shopifyConfigured } from "./client";
import { ensureIntrovartMetafields, introvartMetafieldKeys } from "./metafields";

type ProductRow = Product & { artist: Artist; variants: ProductVariant[] };

type ProductSetResult = {
  productSet: {
    product: {
      id: string;
      handle: string;
      variants: { nodes: { id: string; sku: string | null; selectedOptions: { name: string; value: string }[] }[] };
    } | null;
    userErrors: { field: string[] | null; message: string; code?: string }[];
  };
};

function optionNames(product: ProductRow) {
  const options = (product.options as { name: string }[]) ?? [];
  if (options.length) return options.map((option) => option.name);
  if (product.variants.some((variant) => variant.optionValues.length)) {
    return product.variants[0].optionValues.map((_, index) => `Option ${index + 1}`);
  }
  return ["Title"];
}

function buildVariants(product: ProductRow, names: string[]) {
  if (!product.variants.length) {
    const price = product.basePrice || 0;
    return [{
      optionValues: names.map((name) => ({ optionName: name, name: "Default Title" })),
      sku: product.slug,
      price: money(price).amount,
      compareAtPrice: null as string | null,
      inventoryPolicy: "DENY" as const,
      inventoryItem: { tracked: false },
    }];
  }
  return product.variants.map((variant) => {
    const values = variant.optionValues.length === names.length
      ? variant.optionValues
      : names.map((_, index) => variant.optionValues[index] ?? "Default");
    return {
      optionValues: names.map((name, index) => ({ optionName: name, name: values[index] })),
      sku: variant.sku || undefined,
      price: money(variant.price).amount,
      compareAtPrice: variant.compareAtPrice != null ? money(variant.compareAtPrice).amount : null,
      inventoryPolicy: variant.inventoryPolicy === "continue" ? "CONTINUE" as const : "DENY" as const,
      inventoryItem: {
        tracked: Boolean(variant.inventoryTracker),
        ...(variant.sku ? { sku: variant.sku } : {}),
      },
      ...(variant.shopifyVariantId ? { id: gid("ProductVariant", variant.shopifyVariantId) } : {}),
    };
  });
}

function images(product: ProductRow) {
  const list = (product.images as { src: string; alt?: string; position?: number }[]) ?? [];
  const sorted = [...list].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const urls = sorted.map((image) => image.src).filter(Boolean);
  if (!urls.length && product.image) urls.push(product.image);
  return urls.map((url) => ({ originalSource: url }));
}

export async function loadProductForShopify(productId: string): Promise<ProductRow> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: { artist: true, variants: { orderBy: { sort: "asc" } } },
  });
  if (!product) throw notFound("Product not found");
  return product;
}

export async function publishProductToShopify(productId: string) {
  if (!shopifyConfigured()) {
    return { skipped: true as const, reason: "Shopify is not configured" };
  }

  const product = await loadProductForShopify(productId);
  if (!product.artist) throw badRequest("Product has no artist");

  try {
    await ensureIntrovartMetafields();
    const names = optionNames(product);
    const input: Record<string, unknown> = {
      title: product.title,
      handle: product.slug,
      descriptionHtml: product.descriptionHtml || product.story || "",
      vendor: product.artist.name || product.vendor || "Introvart",
      productType: product.productType || product.category || "",
      tags: [
        ...product.tags,
        `fulfilment:${product.fulfilment}`,
        `artist:${product.artistId}`,
      ],
      status: product.published && product.catalogStatus === "active" ? "ACTIVE" : "DRAFT",
      productOptions: names.map((name) => ({ name, values: [{ name: "Default Title" }] })),
      variants: buildVariants(product, names),
      files: images(product),
      metafields: [
        {
          namespace: introvartMetafieldKeys.artistId.namespace,
          key: introvartMetafieldKeys.artistId.key,
          type: introvartMetafieldKeys.artistId.type,
          value: product.artistId,
        },
        {
          namespace: introvartMetafieldKeys.fulfilment.namespace,
          key: introvartMetafieldKeys.fulfilment.key,
          type: introvartMetafieldKeys.fulfilment.type,
          value: product.fulfilment,
        },
      ],
    };

    // When updating, pin the Shopify product id so we don't create duplicates.
    if (product.shopifyProductId) {
      input.id = gid("Product", product.shopifyProductId);
    }

    // productOptions values must include every variant option value used.
    const optionValueSets = names.map(() => new Set<string>());
    for (const variant of (input.variants as { optionValues: { name: string }[] }[])) {
      variant.optionValues.forEach((entry, index) => optionValueSets[index].add(entry.name));
    }
    input.productOptions = names.map((name, index) => ({
      name,
      values: [...optionValueSets[index]].map((value) => ({ name: value })),
    }));

    const data = await shopifyAdminGraphql<ProductSetResult>(
      `#graphql
      mutation PublishProduct($input: ProductSetInput!, $synchronous: Boolean!) {
        productSet(synchronous: $synchronous, input: $input) {
          product {
            id
            handle
            variants(first: 250) {
              nodes { id sku selectedOptions { name value } }
            }
          }
          userErrors { field message code }
        }
      }`,
      { input, synchronous: true },
    );

    if (data.productSet.userErrors.length) {
      throw new HttpError(502, data.productSet.userErrors.map((error) => error.message).join("; "), data.productSet.userErrors);
    }
    const remote = data.productSet.product;
    if (!remote) throw new HttpError(502, "Shopify productSet returned no product");

    const shopifyProductId = numericIdFromGid(remote.id)!;
    const remoteVariants = remote.variants.nodes;

    // Avoid interactive transactions here — Shopify round-trips can outlive Neon's tx window.
    await prisma.product.update({
      where: { id: product.id },
      data: {
        shopifyProductId,
        shopifySyncedAt: new Date(),
        shopifySyncError: null,
        vendor: product.artist.name || product.vendor,
      },
    });

    for (const local of product.variants) {
      const key = local.optionValues.join(" / ");
      const match =
        remoteVariants.find((remoteVariant) => local.sku && remoteVariant.sku === local.sku)
        || remoteVariants.find((remoteVariant) => remoteVariant.selectedOptions.map((option) => option.value).join(" / ") === key)
        || (product.variants.length === 1 ? remoteVariants[0] : undefined);
      if (!match) continue;
      await prisma.productVariant.update({
        where: { id: local.id },
        data: { shopifyVariantId: numericIdFromGid(match.id) },
      });
    }

    return {
      skipped: false as const,
      shopifyProductId,
      handle: remote.handle,
      variantCount: remoteVariants.length,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Shopify sync failed";
    await prisma.product.update({
      where: { id: product.id },
      data: { shopifySyncError: message.slice(0, 1000) },
    });
    throw error;
  }
}
