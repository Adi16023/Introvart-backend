import { prisma } from "../lib/db";

/** Accept Neon id, Shopify numeric id, or slug → Neon product id. */
export async function resolveNeonProductId(ref: string): Promise<string | null> {
  if (!ref) return null;
  const product = await prisma.product.findFirst({
    where: {
      OR: [
        { id: ref },
        { shopifyProductId: ref },
        { slug: ref },
      ],
    },
    select: { id: true },
  });
  return product?.id ?? null;
}

/** Accept Neon id, slug, or synthetic `shopify-vendor-*` id → Neon artist id. */
export async function resolveNeonArtistId(ref: string): Promise<string | null> {
  if (!ref) return null;
  const synthetic = ref.startsWith("shopify-vendor-") ? ref.slice("shopify-vendor-".length) : null;
  const artist = await prisma.artist.findFirst({
    where: {
      OR: [
        { id: ref },
        { slug: ref },
        ...(synthetic
          ? [
              { slug: synthetic },
              { name: { equals: synthetic.replace(/-/g, " "), mode: "insensitive" as const } },
            ]
          : []),
      ],
      suspended: false,
    },
    select: { id: true },
  });
  return artist?.id ?? null;
}
