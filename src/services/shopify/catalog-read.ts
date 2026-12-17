import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/db";
import { shopifyAdminGraphql, shopifyConfigured, numericIdFromGid } from "./client";
import { discountBadgeFromTags, shopifyDiscountBadgesByProductId } from "./discounts";

type ShopifyMoney = string | null;
type ShopifyVariant = {
  id: string;
  sku: string | null;
  price: ShopifyMoney;
  compareAtPrice: ShopifyMoney;
  inventoryQuantity: number | null;
  inventoryItem?: { tracked: boolean } | null;
  inventoryPolicy: string;
  selectedOptions: { name: string; value: string }[];
  image?: { url: string } | null;
};
type ShopifyProduct = {
  id: string;
  title: string;
  handle: string;
  vendor: string;
  productType: string;
  status: string;
  tags: string[];
  descriptionHtml: string;
  createdAt: string;
  featuredImage?: { url: string } | null;
  images?: { nodes: { url: string }[] };
  options: { name: string; values: string[] }[];
  metafieldArtist?: { value: string } | null;
  metafieldFulfilment?: { value: string } | null;
  variants: { nodes: ShopifyVariant[] };
};

/** Lean list/card shape — no description, no full variant payloads. */
type ShopifyCardProduct = {
  id: string;
  title: string;
  handle: string;
  vendor: string;
  productType: string;
  status: string;
  tags: string[];
  createdAt: string;
  totalInventory: number | null;
  tracksInventory?: boolean | null;
  variants?: { nodes: { inventoryPolicy: string }[] };
  featuredImage?: { url: string } | null;
  images?: { nodes: { url: string }[] };
  options: { name: string; values: string[] }[];
  metafieldArtist?: { value: string } | null;
  metafieldFulfilment?: { value: string } | null;
  priceRangeV2?: { minVariantPrice?: { amount: string } | null; maxVariantPrice?: { amount: string } | null } | null;
  compareAtPriceRange?: { minVariantCompareAtPrice?: { amount: string } | null } | null;
};

const PRODUCT_FIELDS = `
  id title handle vendor productType status tags descriptionHtml createdAt
  featuredImage { url }
  images(first: 20) { nodes { url } }
  options { name values }
  metafieldArtist: metafield(namespace: "introvart", key: "artist_id") { value }
  metafieldFulfilment: metafield(namespace: "introvart", key: "fulfilment") { value }
  variants(first: 100) {
    nodes {
      id sku price compareAtPrice inventoryQuantity inventoryPolicy
      inventoryItem { tracked }
      selectedOptions { name value }
      image { url }
    }
  }
`;

/** Catalogue cards only — full variants/HTML load on PDP via productByHandle. */
const PRODUCT_CARD_FIELDS = `
  id title handle vendor productType status tags createdAt totalInventory tracksInventory
  variants(first: 50) { nodes { inventoryPolicy } }
  featuredImage { url }
  images(first: 2) { nodes { url } }
  options { name values }
  metafieldArtist: metafield(namespace: "introvart", key: "artist_id") { value }
  metafieldFulfilment: metafield(namespace: "introvart", key: "fulfilment") { value }
  priceRangeV2 { minVariantPrice { amount } maxVariantPrice { amount } }
  compareAtPriceRange { minVariantCompareAtPrice { amount } }
`;

type ArtistRow = Awaited<ReturnType<typeof artistLookup>>;

async function artistLookup(artistId: string | null, vendor: string) {
  if (artistId) {
    const byId = await prisma.artist.findUnique({
      where: { id: artistId },
      select: { id: true, slug: true, name: true, city: true, verified: true, boostedUntil: true, suspended: true },
    });
    if (byId && !byId.suspended) return byId;
  }
  if (vendor) {
    const byName = await prisma.artist.findFirst({
      where: { name: { equals: vendor, mode: "insensitive" }, suspended: false },
      select: { id: true, slug: true, name: true, city: true, verified: true, boostedUntil: true, suspended: true },
    });
    if (byName) return byName;
  }
  return {
    id: artistId || `shopify-vendor-${vendor || "unknown"}`,
    slug: (vendor || "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name: vendor || "Artist",
    city: "",
    verified: false,
    boostedUntil: null as Date | null,
    suspended: false,
  };
}

/** Resolve many artists in a few queries instead of one await per product. */
async function artistLookupMany(products: { metafieldArtist?: { value: string } | null; vendor: string }[]) {
  const ids = [...new Set(products.map((product) => product.metafieldArtist?.value).filter(Boolean))] as string[];
  const vendors = [...new Set(products.map((product) => product.vendor).filter(Boolean))];
  const [byIdRows, byNameRows] = await Promise.all([
    ids.length
      ? prisma.artist.findMany({
          where: { id: { in: ids }, suspended: false },
          select: { id: true, slug: true, name: true, city: true, verified: true, boostedUntil: true, suspended: true },
        })
      : Promise.resolve([]),
    vendors.length
      ? prisma.artist.findMany({
          where: { name: { in: vendors, mode: "insensitive" }, suspended: false },
          select: { id: true, slug: true, name: true, city: true, verified: true, boostedUntil: true, suspended: true },
        })
      : Promise.resolve([]),
  ]);
  const byId = new Map(byIdRows.map((row) => [row.id, row]));
  const byName = new Map(byNameRows.map((row) => [row.name.toLowerCase(), row]));
  return products.map((product) => {
    const artistId = product.metafieldArtist?.value ?? null;
    if (artistId && byId.has(artistId)) return byId.get(artistId)!;
    if (product.vendor && byName.has(product.vendor.toLowerCase())) return byName.get(product.vendor.toLowerCase())!;
    return {
      id: artistId || `shopify-vendor-${product.vendor || "unknown"}`,
      slug: (product.vendor || "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name: product.vendor || "Artist",
      city: "",
      verified: false,
      boostedUntil: null as Date | null,
      suspended: false,
    };
  });
}

function fulfilmentOf(product: { tags: string[]; metafieldFulfilment?: { value: string } | null }) {
  const fulfilmentTag = product.tags.find((tag) => tag.startsWith("fulfilment:"));
  return product.metafieldFulfilment?.value
    || (fulfilmentTag ? fulfilmentTag.slice("fulfilment:".length) : "platform_pod");
}

async function neonIdsByShopifyProductId(shopifyIds: string[]) {
  const ids = [...new Set(shopifyIds.filter(Boolean))];
  if (!ids.length) return new Map<string, string>();
  const rows = await prisma.product.findMany({
    where: { shopifyProductId: { in: ids } },
    select: { id: true, shopifyProductId: true },
  });
  return new Map(rows.map((row) => [row.shopifyProductId!, row.id]));
}

function mapProduct(product: ShopifyProduct, artist: ArtistRow, neonId?: string | null) {
  const fulfilment = fulfilmentOf(product);
  const shopifyProductId = numericIdFromGid(product.id);
  const images = (product.images?.nodes ?? []).map((image, index) => ({
    src: image.url,
    position: index + 1,
    alt: product.title,
  }));
  const image = product.featuredImage?.url || images[0]?.src || "";
  const variants = product.variants.nodes.map((variant) => ({
    id: numericIdFromGid(variant.id) || variant.id,
    optionValues: variant.selectedOptions.map((option) => option.value),
    sku: variant.sku || "",
    price: Number(variant.price || 0),
    compareAtPrice: variant.compareAtPrice != null ? Number(variant.compareAtPrice) : null,
    inventoryTracker: variant.inventoryItem?.tracked ? "shopify" : "",
    inventoryQuantity: variant.inventoryQuantity ?? 0,
    inventoryPolicy: (variant.inventoryPolicy || "DENY").toLowerCase() === "continue" ? "continue" as const : "deny" as const,
    image: variant.image?.url || "",
    barcode: "",
    fulfillmentService: "manual",
    requiresShipping: true,
    taxable: true,
    grams: 0,
    weightUnit: "kg" as const,
    taxCode: "",
    costPerItem: null,
    unitPriceMeasure: {},
    packedLength: null,
    packedWidth: null,
    packedHeight: null,
    packedDimensionUnit: "",
    specs: [],
    shopifyVariantId: numericIdFromGid(variant.id),
  }));
  const prices = variants.map((variant) => variant.price).filter((price) => price > 0);
  const fromPrice = prices.length ? Math.min(...prices) : 0;
  const { boostedUntil: _b, suspended: _s, ...publicArtist } = artist;
  return {
    // Prefer Neon id so wishlist/recent/cart keep working against the dual-backend mapping.
    id: neonId || shopifyProductId || product.id,
    slug: product.handle,
    title: product.title,
    artistId: artist.id,
    story: product.descriptionHtml?.replace(/<[^>]+>/g, " ").trim().slice(0, 500) || "",
    image,
    roomImage: "",
    category: product.productType || "",
    colours: [] as string[],
    rooms: [] as string[],
    occasions: [] as string[],
    orientation: "portrait" as const,
    style: "",
    fulfilment,
    priceFactor: 1,
    basePrice: Math.round(fromPrice),
    royaltyRate: 0.15,
    rating: 0,
    reviewCount: 0,
    stock: variants.some((variant) => variant.inventoryQuantity > 0) ? variants.reduce((sum, variant) => sum + variant.inventoryQuantity, 0) : null,
    status: "approved" as const,
    tags: product.tags,
    vendor: product.vendor,
    descriptionHtml: product.descriptionHtml || "",
    published: product.status === "ACTIVE",
    catalogStatus: product.status === "ACTIVE" ? "active" as const : "draft" as const,
    giftCard: false,
    seoTitle: "",
    seoDescription: "",
    options: product.options.map((option) => ({ name: option.name, linkedTo: "" })),
    metafields: {
      artist_id: product.metafieldArtist?.value || artist.id,
      fulfilment,
    },
    googleShopping: {},
    sourceRows: [],
    images,
    specs: [],
    faqs: [],
    returnable: true,
    productType: product.productType || "",
    createdAt: product.createdAt,
    variants,
    artist: publicArtist,
    fromPrice: Math.round(fromPrice),
    shopifyProductId,
  };
}

function discountPercentFromLabel(label: string | null | undefined): number | null {
  if (!label) return null;
  const match = label.match(/(\d+)\s*%/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 && value < 100 ? value : null;
}

/** Grid/card payload — enough for catalogue UI; PDP loads full detail by handle. */
function mapProductCard(
  product: ShopifyCardProduct,
  artist: ArtistRow,
  neonId?: string | null,
  discountLabel?: string | null,
) {
  const fulfilment = fulfilmentOf(product);
  const shopifyProductId = numericIdFromGid(product.id);
  const images = (product.images?.nodes ?? []).slice(0, 2).map((image, index) => ({
    src: image.url,
    position: index + 1,
    alt: product.title,
  }));
  const image = product.featuredImage?.url || images[0]?.src || "";
  const fromPrice = Math.round(Number(product.priceRangeV2?.minVariantPrice?.amount || 0));
  const maxPrice = Math.round(Number(product.priceRangeV2?.maxVariantPrice?.amount || 0));
  const compareAtRaw = Number(product.compareAtPriceRange?.minVariantCompareAtPrice?.amount || 0);
  const tagDiscount = discountBadgeFromTags(product.tags);
  const resolvedDiscountLabel = discountLabel || tagDiscount;
  const discountPercent = discountPercentFromLabel(resolvedDiscountLabel);
  // When a Shopify discount applies, drive compare-at from that % so the card pill replaces the default 20% off.
  const compareAtFromPrice = discountPercent
    ? Math.round(fromPrice / (1 - discountPercent / 100))
    : (compareAtRaw > fromPrice ? Math.round(compareAtRaw) : null);
  const sizeOption = product.options.find((option) => /size/i.test(option.name));
  const sizeOptions = sizeOption?.values ?? [];
  const inventory = product.totalInventory ?? 0;
  // Out of stock only when Shopify tracks quantity, none is left, and no variant may oversell.
  const soldOut = Boolean(product.tracksInventory) && inventory <= 0 && !(product.variants?.nodes ?? []).some((variant) => (variant.inventoryPolicy || "").toUpperCase() === "CONTINUE");
  const { boostedUntil: _b, suspended: _s, ...publicArtist } = artist;
  return {
    id: neonId || shopifyProductId || product.id,
    slug: product.handle,
    title: product.title,
    artistId: artist.id,
    story: "",
    image,
    roomImage: "",
    category: product.productType || "",
    colours: [] as string[],
    rooms: [] as string[],
    occasions: [] as string[],
    orientation: "portrait" as const,
    style: "",
    fulfilment,
    priceFactor: 1,
    basePrice: fromPrice,
    royaltyRate: 0.15,
    rating: 0,
    reviewCount: 0,
    // POD/untracked inventory often reports 0 in Shopify — null means made-to-order (not Sold).
    // Art cards only show Sold when stock === 0; null allows the New badge for recent createdAt.
    stock: soldOut ? 0 : inventory > 0 ? inventory : null,
    status: "approved" as const,
    tags: product.tags,
    vendor: product.vendor,
    published: product.status === "ACTIVE",
    catalogStatus: product.status === "ACTIVE" ? "active" as const : "draft" as const,
    giftCard: false,
    images,
    sizeOptions,
    productType: product.productType || "",
    createdAt: product.createdAt,
    artist: publicArtist,
    fromPrice,
    priceVaries: maxPrice > fromPrice,
    compareAtFromPrice,
    discountPercent,
    discountLabel: resolvedDiscountLabel,
    shopifyProductId,
  };
}

export type ProductCard = ReturnType<typeof mapProductCard>;

export async function shopifyListProducts(input: {
  q?: string;
  page: number;
  limit: number;
  artist?: string;
  sort?: string;
}) {
  if (!shopifyConfigured()) return null;
  const pageSize = Math.min(100, Math.max(1, input.limit));
  const parts = ["status:active"];
  if (input.q?.trim()) parts.push(`title:*${input.q.trim()}*`);
  const query = parts.join(" ");
  const reverse = input.sort === "newest" || input.sort === "price-desc";
  const sortKey = input.sort === "newest" ? "CREATED_AT" : "TITLE";
  const fetchCount = Math.min(250, Math.max(pageSize * Math.max(1, input.page), pageSize));
  const [data, countData] = await Promise.all([
    shopifyAdminGraphql<{
      products: { nodes: ShopifyCardProduct[]; pageInfo: { hasNextPage: boolean } };
    }>(
      `query($first: Int!, $query: String, $sortKey: ProductSortKeys!, $reverse: Boolean!) {
        products(first: $first, query: $query, sortKey: $sortKey, reverse: $reverse) {
          pageInfo { hasNextPage }
          nodes { ${PRODUCT_CARD_FIELDS} }
        }
      }`,
      { first: fetchCount, query, sortKey, reverse },
    ),
    shopifyAdminGraphql<{ productsCount: { count: number } }>(
      `query($query: String) { productsCount(query: $query) { count } }`,
      { query },
    ),
  ]);

  // Defense in depth: never list draft/archived even if the search query drifts.
  let nodes = data.products.nodes.filter((product) => product.status === "ACTIVE");
  let total = countData.productsCount?.count ?? nodes.length;
  if (input.artist) {
    const artist = await prisma.artist.findFirst({
      where: { OR: [{ slug: input.artist }, { id: input.artist }] },
      select: { id: true, name: true },
    });
    nodes = nodes.filter((product) => {
      const metafield = product.metafieldArtist?.value;
      if (artist && metafield) return metafield === artist.id;
      if (artist) return product.vendor.toLowerCase() === artist.name.toLowerCase();
      return product.vendor.toLowerCase() === input.artist!.toLowerCase() || product.handle.includes(input.artist!);
    });
    total = nodes.length;
  }

  const start = (input.page - 1) * pageSize;
  const pageNodes = nodes.slice(start, start + pageSize);
  const shopifyIds = pageNodes.map((product) => numericIdFromGid(product.id)).filter(Boolean) as string[];
  const [artists, neonIds, discountBadges] = await Promise.all([
    artistLookupMany(pageNodes),
    neonIdsByShopifyProductId(shopifyIds),
    shopifyDiscountBadgesByProductId(),
  ]);
  const items = pageNodes.map((product, index) => {
    const shopifyId = numericIdFromGid(product.id);
    return mapProductCard(
      product,
      artists[index]!,
      shopifyId ? neonIds.get(shopifyId) : null,
      shopifyId ? discountBadges.get(shopifyId) : null,
    );
  });
  return { total, page: input.page, limit: pageSize, items };
}

export async function shopifyProductByHandle(handle: string) {
  if (!shopifyConfigured()) return null;
  const data = await shopifyAdminGraphql<{ productByHandle: ShopifyProduct | null }>(
    `query($handle: String!) {
      productByHandle(handle: $handle) { ${PRODUCT_FIELDS} }
    }`,
    { handle },
  );
  const product = data.productByHandle;
  if (!product || product.status !== "ACTIVE") return null;
  const shopifyId = numericIdFromGid(product.id);
  const [artist, neonIds, discountBadges] = await Promise.all([
    artistLookup(product.metafieldArtist?.value ?? null, product.vendor),
    neonIdsByShopifyProductId(shopifyId ? [shopifyId] : []),
    shopifyDiscountBadgesByProductId(),
  ]);
  const mapped = mapProduct(product, artist, shopifyId ? neonIds.get(shopifyId) : null);
  const discountLabel = (shopifyId ? discountBadges.get(shopifyId) : null) || discountBadgeFromTags(product.tags);
  const discountPercent = discountPercentFromLabel(discountLabel);
  return { ...mapped, discountLabel, discountPercent };
}

function presentCollection(
  collection: {
    id: string;
    handle: string;
    title: string;
    description: string;
    image?: { url: string } | null;
    products: { nodes: { id: string; handle: string }[] | ShopifyProduct[] | ShopifyCardProduct[] };
  },
  index = 0,
) {
  return {
    slug: collection.handle,
    title: collection.title,
    lede: collection.description || "",
    ids: collection.products.nodes.map((product) => numericIdFromGid(product.id) || ("handle" in product ? product.handle : "")),
    image: collection.image?.url || "",
    menuPlacement: "collections" as const,
    pageSectionMode: "off" as const,
    bannerEyebrow: "",
    bannerTitle: "",
    bannerSubtitle: "",
    bannerHref: "",
    bannerButtonLabel: "",
    bannerImage: "",
    relatedTitle: "More collections",
    relatedCollectionSlugs: [] as string[],
    createdAt: new Date().toISOString(),
    sort: index,
    shopifyCollectionId: numericIdFromGid(collection.id),
  };
}

export async function shopifyListCollections() {
  if (!shopifyConfigured()) return null;
  const data = await shopifyAdminGraphql<{
    collections: {
      nodes: {
        id: string;
        handle: string;
        title: string;
        description: string;
        image?: { url: string } | null;
        products: { nodes: { id: string; handle: string }[] };
      }[];
    };
  }>(`{
    collections(first: 100) {
      nodes {
        id handle title description
        image { url }
        products(first: 100) { nodes { id handle } }
      }
    }
  }`);
  return data.collections.nodes
    // Occasions are collections too, but they live under "Shop by occasion", not in the collections list.
    .filter((collection) => collection.handle !== "frontpage" && !collection.handle.startsWith("occasion-"))
    .map((collection, index) => presentCollection(collection, index));
}

/** Strict: only ACTIVE products Shopify has attached to this collection (card payloads). */
export async function shopifyCollectionByHandle(handle: string) {
  if (!shopifyConfigured()) return null;
  const data = await shopifyAdminGraphql<{
    collectionByHandle: {
      id: string;
      handle: string;
      title: string;
      description: string;
      image?: { url: string } | null;
      products: { nodes: ShopifyCardProduct[] };
    } | null;
  }>(
    `query($handle: String!) {
      collectionByHandle(handle: $handle) {
        id handle title description
        image { url }
        products(first: 100) {
          nodes { ${PRODUCT_CARD_FIELDS} }
        }
      }
    }`,
    { handle },
  );
  const collection = data.collectionByHandle;
  if (!collection) return null;

  const active = collection.products.nodes.filter((product) => product.status === "ACTIVE");
  const shopifyIds = active.map((product) => numericIdFromGid(product.id)).filter(Boolean) as string[];
  const [artists, neonIds, discountBadges] = await Promise.all([
    artistLookupMany(active),
    neonIdsByShopifyProductId(shopifyIds),
    shopifyDiscountBadgesByProductId(),
  ]);
  const products = active.map((product, index) => {
    const shopifyId = numericIdFromGid(product.id);
    return mapProductCard(
      product,
      artists[index]!,
      shopifyId ? neonIds.get(shopifyId) : null,
      shopifyId ? discountBadges.get(shopifyId) : null,
    );
  });

  return {
    ...presentCollection({ ...collection, products: { nodes: active } }),
    products,
  };
}

/** Products that belong only to the given Shopify collection handle. */
export async function shopifyProductsInCollection(handle: string, input: { page: number; limit: number; q?: string; sort?: string }) {
  const collection = await shopifyCollectionByHandle(handle);
  if (!collection) return { total: 0, page: input.page, limit: input.limit, items: [] as ProductCard[] };

  let items = collection.products;
  if (input.q?.trim()) {
    const q = input.q.trim().toLowerCase();
    items = items.filter((product) =>
      product.title.toLowerCase().includes(q)
      || product.slug.toLowerCase().includes(q)
      || product.artist.name.toLowerCase().includes(q)
      || product.tags.some((tag) => tag.toLowerCase().includes(q)),
    );
  }
  if (input.sort === "price-asc") items = [...items].sort((a, b) => a.fromPrice - b.fromPrice);
  if (input.sort === "price-desc") items = [...items].sort((a, b) => b.fromPrice - a.fromPrice);
  if (input.sort === "newest") items = [...items].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  const start = (input.page - 1) * input.limit;
  return {
    total: items.length,
    page: input.page,
    limit: input.limit,
    items: items.slice(start, start + input.limit),
  };
}

/**
 * Products created directly in Shopify have no row in our database, but the cart, pricing and orders all
 * work from that row. This copies an ACTIVE Shopify product (by numeric id or handle) into the database
 * the first time a shopper tries to buy it, and returns the new id.
 */
export async function materializeShopifyProduct(ref: string): Promise<string | null> {
  if (!shopifyConfigured() || !ref) return null;
  const data = /^\d+$/.test(ref)
    ? await shopifyAdminGraphql<{ product: ShopifyProduct | null }>(
        `query($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`,
        { id: `gid://shopify/Product/${ref}` },
      ).then((result) => result.product)
    : await shopifyAdminGraphql<{ productByHandle: ShopifyProduct | null }>(
        `query($handle: String!) { productByHandle(handle: $handle) { ${PRODUCT_FIELDS} } }`,
        { handle: ref },
      ).then((result) => result.productByHandle);
  if (!data || data.status !== "ACTIVE") return null;
  const shopifyId = numericIdFromGid(data.id);
  if (!shopifyId) return null;
  const existing = await prisma.product.findFirst({ where: { OR: [{ shopifyProductId: shopifyId }, { slug: data.handle }] }, select: { id: true } });
  if (existing) return existing.id;

  const artist = await artistLookup(data.metafieldArtist?.value ?? null, data.vendor);
  const artistRow = (await prisma.artist.findUnique({ where: { id: artist.id }, select: { id: true } }))
    ?? (await prisma.artist.findFirst({ where: { name: { equals: "Introvart", mode: "insensitive" }, suspended: false }, select: { id: true } }));
  if (!artistRow) return null;

  const mapped = mapProduct(data, artist, null);
  const id = `PROD-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  const created = await prisma.product.create({
    data: {
      id,
      slug: mapped.slug,
      title: mapped.title,
      artistId: artistRow.id,
      story: mapped.story,
      image: mapped.image,
      category: mapped.category,
      fulfilment: mapped.fulfilment,
      basePrice: mapped.basePrice,
      stock: mapped.stock,
      status: "approved",
      tags: mapped.tags,
      vendor: mapped.vendor,
      productType: mapped.productType,
      descriptionHtml: mapped.descriptionHtml,
      published: true,
      catalogStatus: "active",
      options: mapped.options,
      images: mapped.images,
      shopifyProductId: shopifyId,
      shopifySyncedAt: new Date(),
      variants: {
        create: mapped.variants.map((variant, index) => ({
          optionValues: variant.optionValues,
          sku: variant.sku,
          price: variant.price,
          compareAtPrice: variant.compareAtPrice,
          inventoryTracker: variant.inventoryTracker,
          inventoryQuantity: variant.inventoryQuantity,
          inventoryPolicy: variant.inventoryPolicy,
          image: variant.image,
          sort: index,
          shopifyVariantId: variant.shopifyVariantId,
        })),
      },
    },
    select: { id: true },
  });
  return created.id;
}
