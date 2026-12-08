import { prisma } from "../../lib/db";
import { shopifyAdminGraphql, shopifyConfigured, numericIdFromGid } from "./client";

type ShopifyMoney = string | null;
type ShopifyVariant = {
  id: string;
  sku: string | null;
  price: ShopifyMoney;
  compareAtPrice: ShopifyMoney;
  inventoryQuantity: number | null;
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
      selectedOptions { name value }
      image { url }
    }
  }
`;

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

function mapProduct(product: ShopifyProduct, artist: Awaited<ReturnType<typeof artistLookup>>) {
  const fulfilmentTag = product.tags.find((tag) => tag.startsWith("fulfilment:"));
  const fulfilment = product.metafieldFulfilment?.value
    || (fulfilmentTag ? fulfilmentTag.slice("fulfilment:".length) : "platform_pod");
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
    inventoryTracker: "",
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
    id: numericIdFromGid(product.id) || product.id,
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
    shopifyProductId: numericIdFromGid(product.id),
  };
}

export async function shopifyListProducts(input: {
  q?: string;
  page: number;
  limit: number;
  artist?: string;
  sort?: string;
}) {
  if (!shopifyConfigured()) return null;
  const pageSize = Math.min(100, Math.max(1, input.limit));
  // Admin API search query syntax
  const parts = ["status:active"];
  if (input.q?.trim()) parts.push(`title:*${input.q.trim()}*`);
  const query = parts.join(" ");
  const reverse = input.sort === "newest" || input.sort === "price-desc";
  const sortKey = input.sort === "newest" ? "CREATED_AT" : "TITLE";
  // Fetch enough nodes to slice the requested page, plus an accurate catalogue total for pagination UI.
  const fetchCount = Math.min(250, Math.max(pageSize * Math.max(1, input.page), pageSize));
  const [data, countData] = await Promise.all([
    shopifyAdminGraphql<{
      products: { nodes: ShopifyProduct[]; pageInfo: { hasNextPage: boolean } };
    }>(
      `query($first: Int!, $query: String, $sortKey: ProductSortKeys!, $reverse: Boolean!) {
        products(first: $first, query: $query, sortKey: $sortKey, reverse: $reverse) {
          pageInfo { hasNextPage }
          nodes { ${PRODUCT_FIELDS} }
        }
      }`,
      { first: fetchCount, query, sortKey, reverse },
    ),
    shopifyAdminGraphql<{ productsCount: { count: number } }>(
      `query($query: String) { productsCount(query: $query) { count } }`,
      { query },
    ),
  ]);

  let nodes = data.products.nodes;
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
  const items = [];
  for (const product of pageNodes) {
    const artist = await artistLookup(product.metafieldArtist?.value ?? null, product.vendor);
    items.push(mapProduct(product, artist));
  }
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
  const artist = await artistLookup(product.metafieldArtist?.value ?? null, product.vendor);
  return mapProduct(product, artist);
}

function presentCollection(
  collection: {
    id: string;
    handle: string;
    title: string;
    description: string;
    image?: { url: string } | null;
    products: { nodes: { id: string; handle: string }[] | ShopifyProduct[] };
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
  // Skip Shopify's default Home page collection from storefront menus unless it has a real handle we want.
  return data.collections.nodes
    .filter((collection) => collection.handle !== "frontpage")
    .map((collection, index) => presentCollection(collection, index));
}

/** Strict: only ACTIVE products Shopify has attached to this collection. */
export async function shopifyCollectionByHandle(handle: string) {
  if (!shopifyConfigured()) return null;
  const data = await shopifyAdminGraphql<{
    collectionByHandle: {
      id: string;
      handle: string;
      title: string;
      description: string;
      image?: { url: string } | null;
      products: { nodes: ShopifyProduct[] };
    } | null;
  }>(
    `query($handle: String!) {
      collectionByHandle(handle: $handle) {
        id handle title description
        image { url }
        products(first: 100) {
          nodes { ${PRODUCT_FIELDS} }
        }
      }
    }`,
    { handle },
  );
  const collection = data.collectionByHandle;
  if (!collection) return null;

  const active = collection.products.nodes.filter((product) => product.status === "ACTIVE");
  const products = [];
  for (const product of active) {
    const artist = await artistLookup(product.metafieldArtist?.value ?? null, product.vendor);
    products.push(mapProduct(product, artist));
  }

  return {
    ...presentCollection({ ...collection, products: { nodes: active } }),
    products,
  };
}

/** Products that belong only to the given Shopify collection handle. */
export async function shopifyProductsInCollection(handle: string, input: { page: number; limit: number; q?: string; sort?: string }) {
  const collection = await shopifyCollectionByHandle(handle);
  if (!collection) return { total: 0, page: input.page, limit: input.limit, items: [] as Awaited<ReturnType<typeof mapProduct>>[] };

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
