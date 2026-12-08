import "./../src/lib/env";
import { prisma } from "../src/lib/db";
import { shopifyConfigured } from "../src/services/shopify/client";
import { ensureIntrovartMetafields } from "../src/services/shopify/metafields";
import { publishProductToShopify } from "../src/services/shopify/publish-product";
import { publishCollectionToShopify } from "../src/services/shopify/publish-collection";

async function main() {
  if (!shopifyConfigured()) {
    console.error("Shopify is not configured");
    process.exit(1);
  }
  console.log(await ensureIntrovartMetafields());

  const products = await prisma.product.findMany({
    where: { status: "approved" },
    select: { id: true, slug: true, title: true, shopifyProductId: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`Syncing ${products.length} approved products…`);
  let ok = 0;
  let failed = 0;
  for (const product of products) {
    try {
      const result = await publishProductToShopify(product.id);
      ok += 1;
      console.log("OK", product.slug, result);
    } catch (error) {
      failed += 1;
      console.error("FAIL", product.slug, error instanceof Error ? error.message : error);
    }
  }

  const collections = await prisma.collection.findMany({ orderBy: { sort: "asc" } });
  console.log(`Syncing ${collections.length} collections…`);
  let collectionsOk = 0;
  let collectionsFailed = 0;
  for (const collection of collections) {
    try {
      const result = await publishCollectionToShopify(collection.slug);
      collectionsOk += 1;
      console.log("COLLECTION OK", collection.slug, result);
    } catch (error) {
      collectionsFailed += 1;
      console.error("COLLECTION FAIL", collection.slug, error instanceof Error ? error.message : error);
    }
  }

  console.log({ products: { ok, failed }, collections: { ok: collectionsOk, failed: collectionsFailed } });
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
