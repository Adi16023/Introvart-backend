import { prisma } from "../../lib/db";
import { shopifyAdminGraphql, shopifyConfigured, numericIdFromGid, gid } from "./client";

export async function publishCollectionToShopify(slug: string) {
  if (!shopifyConfigured()) return { skipped: true as const, reason: "Shopify is not configured" };
  const collection = await prisma.collection.findUnique({ where: { slug } });
  if (!collection) throw new Error(`Collection ${slug} not found`);

  const products = await prisma.product.findMany({
    where: { id: { in: collection.ids }, shopifyProductId: { not: null } },
    select: { shopifyProductId: true },
  });
  const productGids = products
    .map((product) => product.shopifyProductId)
    .filter((id): id is string => Boolean(id))
    .map((id) => gid("Product", id));

  // Try find existing by handle
  const existing = await shopifyAdminGraphql<{ collectionByHandle: { id: string } | null }>(
    `query($handle: String!) { collectionByHandle(handle: $handle) { id } }`,
    { handle: collection.slug },
  );

  if (existing.collectionByHandle?.id) {
    const id = existing.collectionByHandle.id;
    if (productGids.length) {
      await shopifyAdminGraphql(
        `mutation($id: ID!, $productIds: [ID!]!) {
          collectionAddProducts(id: $id, productIds: $productIds) {
            userErrors { message }
          }
        }`,
        { id, productIds: productGids },
      );
    }
    return { skipped: false as const, shopifyCollectionId: numericIdFromGid(id), handle: collection.slug, products: productGids.length, updated: true };
  }

  const created = await shopifyAdminGraphql<{
    collectionCreate: {
      collection: { id: string; handle: string } | null;
      userErrors: { message: string }[];
    };
  }>(
    `mutation($input: CollectionInput!) {
      collectionCreate(input: $input) {
        collection { id handle }
        userErrors { message }
      }
    }`,
    {
      input: {
        title: collection.title,
        handle: collection.slug,
        descriptionHtml: collection.lede || "",
        products: productGids,
        image: collection.image ? { src: collection.image } : undefined,
      },
    },
  );
  if (created.collectionCreate.userErrors.length) {
    throw new Error(created.collectionCreate.userErrors.map((error) => error.message).join("; "));
  }
  const remote = created.collectionCreate.collection;
  if (!remote) throw new Error("Shopify collectionCreate returned nothing");
  return {
    skipped: false as const,
    shopifyCollectionId: numericIdFromGid(remote.id),
    handle: remote.handle,
    products: productGids.length,
    updated: false,
  };
}
