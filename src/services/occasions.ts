import { prisma, json } from "../lib/db";
import { getObject, keyFromRef } from "../lib/storage";
import { numericIdFromGid, shopifyAdminGraphql, shopifyConfigured } from "./shopify/client";

/** Every occasion is a Shopify collection whose handle starts with this prefix. */
export const OCCASION_PREFIX = "occasion-";
const ORDER_KEY = "occasion-order";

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
  return ordered(remote, await savedOrder());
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

const isShopifyCdn = (ref: string) => /^https:\/\/cdn\.shopify\.com\//.test(ref);

/**
 * Upload an image to the occasion's Shopify collection. Files from our CMS go straight to Shopify's staged upload
 * target, so Shopify never has to fetch them from our server. Shopify is the only place the image is kept.
 */
async function setShopifyImage(slug: string, imageRef: string) {
  const id = await findId(slug);
  if (!id) throw new Error("Occasion not found in Shopify.");
  if (!imageRef) {
    const cleared = await shopifyAdminGraphql<{ collectionUpdate: { userErrors: { message: string }[] } }>(
      `mutation($input: CollectionInput!) { collectionUpdate(input: $input) { userErrors { message } } }`,
      { input: { id, image: null } },
    );
    failIfErrors(cleared.collectionUpdate.userErrors);
    return;
  }
  let src = imageRef;
  const key = keyFromRef(imageRef);
  if (key) {
    const object = await getObject(key);
    const bytes = object.Body ? Buffer.from(await object.Body.transformToByteArray()) : null;
    if (!bytes) throw new Error("The uploaded image could not be read.");
    const mimeType = object.ContentType ?? "image/jpeg";
    const filename = key.split("/").pop() ?? "occasion.jpg";
    const staged = await shopifyAdminGraphql<{
      stagedUploadsCreate: { stagedTargets: { url: string; resourceUrl: string; parameters: { name: string; value: string }[] }[]; userErrors: { message: string }[] };
    }>(
      `mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { message } } }`,
      { input: [{ resource: "COLLECTION_IMAGE", filename, mimeType, httpMethod: "POST", fileSize: String(bytes.length) }] },
    );
    failIfErrors(staged.stagedUploadsCreate.userErrors);
    const target = staged.stagedUploadsCreate.stagedTargets[0];
    if (!target) throw new Error("Shopify did not return an upload target.");
    const form = new FormData();
    for (const parameter of target.parameters) form.append(parameter.name, parameter.value);
    form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), filename);
    const uploaded = await fetch(target.url, { method: "POST", body: form });
    if (!uploaded.ok) throw new Error(`Shopify rejected the image upload (${uploaded.status}).`);
    src = target.resourceUrl;
  }
  const result = await shopifyAdminGraphql<{ collectionUpdate: { userErrors: { message: string }[] } }>(
    `mutation($input: CollectionInput!) { collectionUpdate(input: $input) { userErrors { message } } }`,
    { input: { id, image: { src } } },
  );
  failIfErrors(result.collectionUpdate.userErrors);
  await waitForImage(slug);
}

/** Shopify processes the image after the update returns; wait briefly so the list shows it straight away. */
async function waitForImage(slug: string) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const data = await shopifyAdminGraphql<{ collectionByHandle: { image: { url: string } | null } | null }>(
      `query($handle: String!) { collectionByHandle(handle: $handle) { image { url } } }`,
      { handle: `${OCCASION_PREFIX}${slug}` },
    );
    if (data.collectionByHandle?.image?.url) return;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  throw new Error("Shopify accepted the image but has not finished processing it. Check the collection in Shopify.");
}

export async function createOccasion(input: { slug: string; title: string; lede: string; image?: string }) {
  if (!shopifyConfigured()) throw new Error("Shopify is not configured.");
  if (await findId(input.slug)) throw new Error("That occasion already exists.");
  const created = await shopifyAdminGraphql<{ collectionCreate: { collection: { id: string } | null; userErrors: { message: string }[] } }>(
    `mutation($input: CollectionInput!) { collectionCreate(input: $input) { collection { id } userErrors { message } } }`,
    { input: { title: input.title, handle: `${OCCASION_PREFIX}${input.slug}`, descriptionHtml: input.lede } },
  );
  failIfErrors(created.collectionCreate.userErrors);
  if (input.image) {
    try { await setShopifyImage(input.slug, input.image); }
    catch (error) {
      // No half-made occasions: if the image cannot reach Shopify, the occasion is not created.
      await deleteOccasion(input.slug).catch(() => undefined);
      throw new Error(`The image could not be uploaded to Shopify, so the occasion was not created. ${error instanceof Error ? error.message : ""}`.trim());
    }
  }
  await saveOrder([...(await savedOrder()).filter((slug) => slug !== input.slug), input.slug]);
}

export async function updateOccasion(slug: string, input: { title?: string; lede?: string; image?: string }) {
  if (!shopifyConfigured()) throw new Error("Shopify is not configured.");
  const id = await findId(slug);
  if (!id) throw new Error("Occasion not found in Shopify.");
  // An image that is already Shopify's own is unchanged; only a new upload (or removal) is sent.
  const current = input.image === "" ? await shopifyAdminGraphql<{ collectionByHandle: { image: { url: string } | null } | null }>(
    `query($handle: String!) { collectionByHandle(handle: $handle) { image { url } } }`, { handle: `${OCCASION_PREFIX}${slug}` },
  ) : null;
  const removing = input.image === "" && Boolean(current?.collectionByHandle?.image?.url);
  if (input.image !== undefined && (removing || (input.image !== "" && !isShopifyCdn(input.image)))) {
    try { await setShopifyImage(slug, input.image); }
    catch (error) { throw new Error(`The image could not be uploaded to Shopify; nothing was changed. ${error instanceof Error ? error.message : ""}`.trim()); }
  }
  if (input.title !== undefined || input.lede !== undefined) {
    const result = await shopifyAdminGraphql<{ collectionUpdate: { userErrors: { message: string }[] } }>(
      `mutation($input: CollectionInput!) { collectionUpdate(input: $input) { userErrors { message } } }`,
      { input: { id, ...(input.title !== undefined ? { title: input.title } : {}), ...(input.lede !== undefined ? { descriptionHtml: input.lede } : {}) } },
    );
    failIfErrors(result.collectionUpdate.userErrors);
  }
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
