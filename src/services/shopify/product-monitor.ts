import { shopifyAdminGraphql, numericIdFromGid } from "./client";

export type MonitorFilters = {
  q: string;
  status: "all" | "active" | "draft" | "archived";
  vendor: string;
  productType: string;
  collection: string;
  stock: "all" | "in" | "out";
  sort: "updated" | "created" | "title" | "inventory";
  cursor: string;
  limit: number;
};

type MonitorNode = {
  id: string;
  title: string;
  handle: string;
  vendor: string;
  productType: string;
  status: "ACTIVE" | "DRAFT" | "ARCHIVED";
  tags: string[];
  totalInventory: number | null;
  tracksInventory: boolean;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  featuredImage: { url: string } | null;
  variantsCount: { count: number } | null;
  priceRangeV2: { minVariantPrice: { amount: string }; maxVariantPrice: { amount: string } };
  metafieldFulfilment: { value: string } | null;
};

const FIELDS = `
  id title handle vendor productType status tags totalInventory tracksInventory createdAt updatedAt publishedAt
  featuredImage { url }
  variantsCount { count }
  priceRangeV2 { minVariantPrice { amount } maxVariantPrice { amount } }
  metafieldFulfilment: metafield(namespace: "introvart", key: "fulfilment") { value }
`;

const quote = (value: string) => `"${value.replace(/["\\]/g, "")}"`;

export function monitorSearch(filters: Pick<MonitorFilters, "q" | "status" | "vendor" | "productType" | "stock"> & { collection?: string }) {
  const parts: string[] = [];
  if (filters.status !== "all") parts.push(`status:${filters.status}`);
  if (filters.vendor) parts.push(`vendor:${quote(filters.vendor)}`);
  if (filters.productType) parts.push(`product_type:${quote(filters.productType)}`);
  if (filters.collection && /^\d{5,20}$/.test(filters.collection)) parts.push(`collection_id:${filters.collection}`);
  if (filters.stock === "out") parts.push("inventory_total:<=0");
  if (filters.stock === "in") parts.push("inventory_total:>0");
  const text = filters.q.trim().replace(/["\\():*]/g, " ").trim();
  if (text) {
    const words = text.split(/\s+/).filter(Boolean);
    const titleClause = words.map((word) => `title:*${word}*`).join(" AND ");
    parts.push(`(${titleClause} OR sku:${words[0]}* OR vendor:*${words[0]}* OR tag:${quote(text)})`);
  }
  return parts.join(" ");
}

export async function monitorProducts(filters: MonitorFilters) {
  const query = monitorSearch(filters);
  const sortKey = filters.sort === "title" ? "TITLE" : filters.sort === "created" ? "CREATED_AT" : filters.sort === "inventory" ? "INVENTORY_TOTAL" : "UPDATED_AT";
  const reverse = filters.sort === "title" ? false : filters.sort === "inventory" ? false : true;
  const data = await shopifyAdminGraphql<{
    products: { nodes: MonitorNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
    productsCount: { count: number };
  }>(
    `query($first: Int!, $after: String, $query: String, $sortKey: ProductSortKeys!, $reverse: Boolean!) {
      products(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
        pageInfo { hasNextPage endCursor }
        nodes { ${FIELDS} }
      }
      productsCount(query: $query) { count }
    }`,
    { first: filters.limit, after: filters.cursor || null, query: query || null, sortKey, reverse },
  );
  return {
    total: data.productsCount?.count ?? data.products.nodes.length,
    nextCursor: data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null,
    items: data.products.nodes.map((node) => ({
      id: numericIdFromGid(node.id) ?? node.id,
      title: node.title,
      handle: node.handle,
      vendor: node.vendor,
      productType: node.productType,
      status: node.status.toLowerCase() as "active" | "draft" | "archived",
      tags: node.tags,
      inventory: node.totalInventory,
      tracksInventory: node.tracksInventory,
      image: node.featuredImage?.url ?? "",
      variants: node.variantsCount?.count ?? 0,
      minPrice: Number(node.priceRangeV2.minVariantPrice.amount),
      maxPrice: Number(node.priceRangeV2.maxVariantPrice.amount),
      fulfilment: node.metafieldFulfilment?.value ?? "",
      published: Boolean(node.publishedAt),
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
    })),
  };
}

export async function monitorFacets() {
  const data = await shopifyAdminGraphql<{
    shop: { productVendors: { nodes: string[] }; productTypes: { nodes: string[] } };
    collections: { nodes: { id: string; title: string }[] };
    all: { count: number };
    active: { count: number };
    draft: { count: number };
    archived: { count: number };
    out: { count: number };
  }>(
    `query {
      shop { productVendors(first: 250) { nodes } productTypes(first: 250) { nodes } }
      collections(first: 250, sortKey: TITLE) { nodes { id title } }
      all: productsCount { count }
      active: productsCount(query: "status:active") { count }
      draft: productsCount(query: "status:draft") { count }
      archived: productsCount(query: "status:archived") { count }
      out: productsCount(query: "status:active AND inventory_total:<=0") { count }
    }`,
  );
  return {
    vendors: data.shop.productVendors.nodes.filter(Boolean).sort((a, b) => a.localeCompare(b)),
    productTypes: data.shop.productTypes.nodes.filter(Boolean).sort((a, b) => a.localeCompare(b)),
    collections: data.collections.nodes.map((node) => ({ id: numericIdFromGid(node.id) ?? node.id, title: node.title })),
    counts: { all: data.all.count, active: data.active.count, draft: data.draft.count, archived: data.archived.count, outOfStock: data.out.count },
  };
}
