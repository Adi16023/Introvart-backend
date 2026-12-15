import { prisma, json } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import { numericIdFromGid, shopifyAdminGraphql, shopifyConfigured } from "./shopify/client";

/** Every occasion is a Shopify collection whose handle starts with this prefix. */
export const OCCASION_PREFIX = "occasion-";
const ORDER_KEY = "occasion-order";
const IMAGE_KEY = "occasion-images";

export type OccasionItem = {
  slug: string;
  title: string;
  lede: string;
  image: string;
  sort: number;
  shopifyCollectionId: string | null;
  productCount: number | null;
};

type RemoteCollection = { id: string; handle: string; title: string; description: string; image?: { url: string } | null; productsCount?: { count: number } | null };

async function savedOrder(): Promise<string[]> {
  const row = await prisma.siteSetting.findUnique({ where: { key: ORDER_KEY } });
  return Array.isArray(row?.data) ? (row.data as unknown[]).filter((value): value is string => typeof value === "string") : [];
}

/** Images uploaded in the CMS are kept here, so a Shopify image fetch problem can never block saving an occasion. */
async function savedImages(): Promise<Record<string, string>> {
  const row = await prisma.siteSetting.findUnique({ where: { key: IMAGE_KEY } });
  const data = row?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  return Object.fromEntries(Object.entries(data as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

async function setImage(slug: string, image: string) {
  const images = await savedImages();
  if (image) images[slug] = image; else delete images[slug];
  await prisma.siteSetting.upsert({ where: { key: IMAGE_KEY }, update: { data: json(images) }, create: { key: IMAGE_KEY, data: json(images) } });
}

function ordered(items: OccasionItem[], order: string[]): OccasionItem[] {
  const rank = (slug: string) => { const index = order.indexOf(slug); return index === -1 ? order.length : index; };
  return items
    .map((item, position) => ({ item, position }))
    .sort((a, b) => rank(a.item.slug) - rank(b.item.slug) || a.position - b.position)
    .map(({ item }, index) => ({ ...item, sort: index }));
}

async function remoteOccasions(): Promise<OccasionItem[]> {
  const data = await shopifyAdminGraphql<{ collections: { nodes: RemoteCollection[] } }>(`{
    collections(first: 250) { nodes { id handle title description image { url } productsCount { count } } }
  }`);
  return data.collections.nodes
    .filter((collection) => collection.handle.startsWith(OCCASION_PREFIX) && collection.handle.length > OCCASION_PREFIX.length)
    .map((collection) => ({
      slug: collection.handle.slice(OCCASION_PREFIX.length),
      title: collection.title,
      lede: collection.description || "",
      image: collection.image?.url || "",
      sort: 0,
      shopifyCollectionId: numericIdFromGid(collection.id),
      productCount: collection.productsCount?.count ?? null,
    }));
}

/** Occasions for the storefront and admin: live from Shopify, or the legacy table when Shopify is not configured. */
async function legacyOccasions(): Promise<OccasionItem[]> {
  const rows = await prisma.occasion.findMany({ orderBy: { sort: "asc" } });
  return rows.map((row, index) => ({ slug: row.slug, title: row.title, lede: row.lede, image: "", sort: index, shopifyCollectionId: null, productCount: null }));
}

/** Occasions for the storefront and admin: live from Shopify. Until the first one exists there, the old table is shown so nothing disappears. */
export async function loadOccasions(): Promise<OccasionItem[]> {
  if (!shopifyConfigured()) return legacyOccasions();
  const remote = await remoteOccasions();
  if (!remote.length) return legacyOccasions();
  const images = await savedImages();
  return ordered(remote, await savedOrder()).map((item) => {
    const image = images[item.slug] || item.image;
    return { ...item, image: image ? canonicalMediaUrl(image) : "" };
  });
}

/** Handles of occasion collections, so the regular collections list can leave them out. */
export function isOccasionHandle(handle: string) {
  return handle.startsWith(OCCASION_PREFIX);
}

async function findId(slug: string) {
  const data = await shopifyAdminGraphql<{ collectionByHandle: { id: string } | null }>(`query($handle: String!) { collectionByHandle(handle: $handle) { id } }`, { handle: `${OCCASION_PREFIX}${slug}` });
  return data.collectionByHandle?.id ?? null;
}

function failIfErrors(errors: { message: string }[]) {
  if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
}

export async function createOccasion(input: { slug: string; title: string; lede: string; image?: string }) {
  if (!shopifyConfigured()) throw new Error("Shopify is not configured.");
  if (await findId(input.slug)) throw new Error("That occasion already exists.");
  const created = await shopifyAdminGraphql<{ collectionCreate: { collection: { id: string } | null; userErrors: { message: string }[] } }>(
    `mutation($input: CollectionInput!) { collectionCreate(input: $input) { collection { id } userErrors { message } } }`,
    { input: { title: input.title, handle: `${OCCASION_PREFIX}${input.slug}`, descriptionHtml: input.lede } },
  );
  failIfErrors(created.collectionCreate.userErrors);
  const order = await savedOrder();
  await saveOrder([...order.filter((slug) => slug !== input.slug), input.slug]);
  if (input.image) await setImage(input.slug, input.image);
}

export async function updateOccasion(slug: string, input: { title?: string; lede?: string; image?: string }) {
  if (!shopifyConfigured()) throw new Error("Shopify is not configured.");
  const id = await findId(slug);
  if (!id) throw new Error("Occasion not found in Shopify.");
  const result = await shopifyAdminGraphql<{ collectionUpdate: { userErrors: { message: string }[] } }>(
    `mutation($input: CollectionInput!) { collectionUpdate(input: $input) { userErrors { message } } }`,
    {
      input: {
        id,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.lede !== undefined ? { descriptionHtml: input.lede } : {}),
      },
    },
  );
  failIfErrors(result.collectionUpdate.userErrors);
  if (input.image !== undefined) await setImage(slug, input.image);
}

export async function deleteOccasion(slug: string) {
  if (!shopifyConfigured()) throw new Error("Shopify is not configured.");
  const id = await findId(slug);
  if (id) {
    const result = await shopifyAdminGraphql<{ collectionDelete: { userErrors: { message: string }[] } }>(
      `mutation($input: CollectionDeleteInput!) { collectionDelete(input: $input) { userErrors { message } } }`,
      { input: { id } },
    );
    failIfErrors(result.collectionDelete.userErrors);
  }
  await saveOrder((await savedOrder()).filter((entry) => entry !== slug));
  await setImage(slug, "");
}

export async function saveOrder(slugs: string[]) {
  await prisma.siteSetting.upsert({ where: { key: ORDER_KEY }, update: { data: json(slugs) }, create: { key: ORDER_KEY, data: json(slugs) } });
}

/** One-time move of the old Neon occasions into Shopify collections (existing handles are left alone). */
export async function importLegacyOccasions() {
  if (!shopifyConfigured()) throw new Error("Shopify is not configured.");
  const rows = await prisma.occasion.findMany({ orderBy: { sort: "asc" } });
  const created: string[] = [];
  for (const row of rows) {
    if (await findId(row.slug)) continue;
    await createOccasion({ slug: row.slug, title: row.title, lede: row.lede });
    created.push(row.slug);
  }
  return created;
}
