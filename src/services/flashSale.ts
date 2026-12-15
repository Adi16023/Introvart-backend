import { z } from "zod";
import { json, prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import { shopifyAdminGraphql, shopifyConfigured } from "./shopify/client";

const KEY = "flash-sale";
const DISCOUNT_KEY = "flash-sale-discount";

const href = z.string().trim().max(500)
  .refine((value) => value === "" || /^\/(?!\/)/.test(value) || /^https:\/\//i.test(value), "Use a path such as /shop or an https:// link");

export const flashSaleSchema = z.object({
  enabled: z.boolean(),
  eyebrow: z.string().trim().max(60),
  title: z.string().trim().max(120),
  subtitle: z.string().trim().max(240),
  /** ISO timestamp the sale (and the Shopify code) ends. */
  endsAt: z.string().trim().max(40),
  code: z.string().trim().toUpperCase().max(30).regex(/^[A-Z0-9_-]*$/, "A code can only use letters, numbers, - and _"),
  percentOff: z.number().int().min(0).max(90),
  buttonLabel: z.string().trim().max(40),
  href,
  image: z.string().trim().max(2000).default(""),
  background: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #1f1f1f").default("#1f1f1f"),
  textColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #ffffff").default("#ffffff"),
});

export type FlashSale = z.infer<typeof flashSaleSchema>;

export const DEFAULT_FLASH_SALE: FlashSale = {
  enabled: false, eyebrow: "Flash sale", title: "Ends soon", subtitle: "", endsAt: "", code: "", percentOff: 0, buttonLabel: "Shop the sale", href: "/shop", image: "", background: "#1f1f1f", textColor: "#ffffff",
};

type DiscountRef = { id: string; code: string };

async function read<T>(key: string): Promise<T | null> {
  const row = await prisma.siteSetting.findUnique({ where: { key } });
  return row?.data && typeof row.data === "object" && !Array.isArray(row.data) ? row.data as T : null;
}

export async function loadFlashSale(): Promise<FlashSale> {
  const parsed = flashSaleSchema.safeParse({ ...DEFAULT_FLASH_SALE, ...(await read<Record<string, unknown>>(KEY) ?? {}) });
  const data = parsed.success ? parsed.data : DEFAULT_FLASH_SALE;
  return { ...data, image: data.image ? canonicalMediaUrl(data.image) : "" };
}

/** What the storefront may see: only a live sale, never an expired or half-filled one. */
export async function loadPublicFlashSale(): Promise<FlashSale | null> {
  const sale = await loadFlashSale();
  if (!sale.enabled || !sale.endsAt || Date.parse(sale.endsAt) <= Date.now()) return null;
  return sale;
}

type UserErrors = { field?: string[] | null; message: string }[];
const failIfErrors = (errors: UserErrors | undefined) => {
  if (errors?.length) throw new Error(errors.map((entry) => entry.message).join(" "));
};

/** Keeps one Shopify code discount in step with the flash sale: same code, percentage and end time. */
async function syncDiscount(sale: FlashSale) {
  const wantsCode = Boolean(sale.code && sale.percentOff > 0);
  const ref = await read<DiscountRef>(DISCOUNT_KEY);
  if (!wantsCode) {
    if (ref?.id) await shopifyAdminGraphql(`mutation($id: ID!) { discountCodeDeactivate(id: $id) { userErrors { message } } }`, { id: ref.id });
    return;
  }
  if (!shopifyConfigured()) throw new Error("Shopify is not configured, so the code cannot be created.");
  const discount = {
    title: `Flash sale ${sale.code}`,
    code: sale.code,
    endsAt: sale.endsAt || null,
    customerSelection: { all: true },
    customerGets: { value: { percentage: sale.percentOff / 100 }, items: { all: true } },
    appliesOncePerCustomer: false,
  };
  let id = ref?.id ?? "";
  if (id) {
    const updated = await shopifyAdminGraphql<{ discountCodeBasicUpdate: { userErrors: UserErrors } }>(
      `mutation($id: ID!, $input: DiscountCodeBasicInput!) { discountCodeBasicUpdate(id: $id, basicCodeDiscount: $input) { userErrors { message } } }`,
      { id, input: discount },
    );
    failIfErrors(updated.discountCodeBasicUpdate.userErrors);
    await shopifyAdminGraphql(`mutation($id: ID!) { discountCodeActivate(id: $id) { userErrors { message } } }`, { id });
  } else {
    const created = await shopifyAdminGraphql<{ discountCodeBasicCreate: { codeDiscountNode: { id: string } | null; userErrors: UserErrors } }>(
      `mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { codeDiscountNode { id } userErrors { message } } }`,
      { input: { ...discount, startsAt: new Date().toISOString() } },
    );
    failIfErrors(created.discountCodeBasicCreate.userErrors);
    id = created.discountCodeBasicCreate.codeDiscountNode?.id ?? "";
    if (!id) throw new Error("Shopify did not create the code.");
  }
  const data = json({ id, code: sale.code } satisfies DiscountRef);
  await prisma.siteSetting.upsert({ where: { key: DISCOUNT_KEY }, update: { data }, create: { key: DISCOUNT_KEY, data } });
}

export async function saveFlashSale(input: FlashSale): Promise<FlashSale> {
  if (input.enabled) {
    if (!input.endsAt || Number.isNaN(Date.parse(input.endsAt))) throw new Error("Set when the sale ends.");
    if (Date.parse(input.endsAt) <= Date.now()) throw new Error("The end time must be in the future.");
    if (!input.title) throw new Error("Add a headline.");
  }
  if ((input.code && !input.percentOff) || (!input.code && input.percentOff)) throw new Error("Enter both a code and a percentage off, or leave both empty.");
  // The code goes to Shopify first: if Shopify refuses it, nothing is published.
  await syncDiscount(input.enabled ? input : { ...input, code: "", percentOff: 0 });
  const data = json(input);
  await prisma.siteSetting.upsert({ where: { key: KEY }, update: { data }, create: { key: KEY, data } });
  return input;
}
