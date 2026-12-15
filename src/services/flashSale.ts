import { z } from "zod";
import { json, prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import { syncCodeDiscount } from "./codeDiscount";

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

export async function saveFlashSale(input: FlashSale): Promise<FlashSale> {
  if (input.enabled) {
    if (!input.endsAt || Number.isNaN(Date.parse(input.endsAt))) throw new Error("Set when the sale ends.");
    if (Date.parse(input.endsAt) <= Date.now()) throw new Error("The end time must be in the future.");
    if (!input.title) throw new Error("Add a headline.");
  }
  if ((input.code && !input.percentOff) || (!input.code && input.percentOff)) throw new Error("Enter both a code and a percentage off, or leave both empty.");
  // The code goes to Shopify first: if Shopify refuses it, nothing is published.
  await syncCodeDiscount(DISCOUNT_KEY, { label: "Flash sale", code: input.code, percentOff: input.percentOff, endsAt: input.endsAt, active: input.enabled });
  const data = json(input);
  await prisma.siteSetting.upsert({ where: { key: KEY }, update: { data }, create: { key: KEY, data } });
  return input;
}
