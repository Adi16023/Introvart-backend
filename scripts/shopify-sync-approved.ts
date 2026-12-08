import { prisma } from "../src/lib/db";
import { shopifyConfigured } from "../src/services/shopify/client";
import { ensureIntrovartMetafields } from "../src/services/shopify/metafields";
import { publishProductToShopify } from "../src/services/shopify/publish-product";

async function main() {
  if (!shopifyConfigured()) {
    console.error("Set SHOPIFY_SHOP_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN first.");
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
  console.log({ ok, failed });
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
