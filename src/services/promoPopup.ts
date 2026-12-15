import { z } from "zod";
import { json, prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import { syncCodeDiscount } from "./codeDiscount";

const KEY = "promo-popup";
const DISCOUNT_KEY = "promo-popup-discount";

const href = z.string().trim().max(500)
  .refine((value) => value === "" || /^\/(?!\/)/.test(value) || /^https:\/\//i.test(value), "Use a path such as /shop or an https:// link");
const colour = (fallback: string) => z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #1f1f1f").default(fallback);

export const POPUP_KINDS = ["image", "newsletter", "offer", "banner"] as const;
export const POPUP_PLACEMENTS = ["center", "bottom-left", "bottom-right", "top-bar", "bottom-bar"] as const;

export const promoPopupSchema = z.object({
  enabled: z.boolean(),
  /** image = picture only, newsletter = email sign-up, offer = discount with a code, banner = slim message strip. */
  kind: z.enum(POPUP_KINDS).default("image"),
  placement: z.enum(POPUP_PLACEMENTS).default("center"),
  image: z.string().trim().max(2000).default(""),
  href: href.default("/shop"),
  alt: z.string().trim().max(160).default(""),
  eyebrow: z.string().trim().max(60).default(""),
  title: z.string().trim().max(120).default(""),
  body: z.string().trim().max(400).default(""),
  buttonLabel: z.string().trim().max(40).default(""),
  /** Where the picture sits on a card (offer / newsletter). */
  imagePosition: z.enum(["top", "left", "none"]).default("top"),
  background: colour("#ffffff"),
  textColor: colour("#1f1f1f"),
  accent: colour("#1f1f1f"),
  /** Coupon: shown to the shopper and created in Shopify when a percentage is set. */
  code: z.string().trim().toUpperCase().max(30).regex(/^[A-Z0-9_-]*$/, "A code can only use letters, numbers, - and _").default(""),
  percentOff: z.number().int().min(0).max(90).default(0),
  /** Newsletter: hide the code until the shopper has subscribed. */
  revealCodeAfterSignup: z.boolean().default(true),
  emailPlaceholder: z.string().trim().max(60).default("Your email"),
  successMessage: z.string().trim().max(160).default("Thanks, you're on the list."),
  trigger: z.enum(["load", "delay", "scroll", "exit"]).default("load"),
  delaySeconds: z.number().int().min(0).max(120).default(5),
  scrollPercent: z.number().int().min(5).max(100).default(40),
  frequency: z.enum(["once", "session", "always", "days"]).default("once"),
  repeatDays: z.number().int().min(1).max(365).default(7),
  pages: z.enum(["home", "all"]).default("all"),
  /** ISO timestamps; empty = no limit. The coupon ends with the popup. */
  startsAt: z.string().trim().max(40).default(""),
  endsAt: z.string().trim().max(40).default(""),
  closeOnBackdrop: z.boolean().default(true),
  contentVersion: z.number().int().min(1).default(1),
});

export type PromoPopup = z.infer<typeof promoPopupSchema>;

export const DEFAULT_PROMO_POPUP: PromoPopup = promoPopupSchema.parse({ enabled: false });

const present = (data: PromoPopup): PromoPopup => ({ ...data, image: data.image ? canonicalMediaUrl(data.image) : "" });

export async function loadPromoPopup(): Promise<PromoPopup> {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  const stored = row?.data && typeof row.data === "object" && !Array.isArray(row.data) ? row.data as Record<string, unknown> : {};
  const parsed = promoPopupSchema.safeParse({ ...DEFAULT_PROMO_POPUP, ...stored });
  return present(parsed.success ? parsed.data : DEFAULT_PROMO_POPUP);
}

/** What shoppers get: nothing outside its schedule, and the coupon only for the kinds that show one. */
export function isInSchedule(popup: PromoPopup, now = Date.now()) {
  if (popup.startsAt && Date.parse(popup.startsAt) > now) return false;
  if (popup.endsAt && Date.parse(popup.endsAt) <= now) return false;
  return true;
}

export async function savePromoPopup(input: PromoPopup): Promise<PromoPopup> {
  if (input.enabled) {
    if (input.kind === "image" && !input.image) throw new Error("Upload a popup image before enabling it.");
    if (input.kind !== "image" && !input.title) throw new Error("Add a headline before enabling the popup.");
    if (input.endsAt && Date.parse(input.endsAt) <= Date.now()) throw new Error("The end time must be in the future.");
  }
  const usesCode = input.kind === "offer" || input.kind === "newsletter" || input.kind === "banner";
  // A percentage turns the code into a real Shopify discount; without one the code is shown as typed (for an existing code).
  await syncCodeDiscount(DISCOUNT_KEY, { label: "Promo popup", code: input.code, percentOff: input.percentOff, endsAt: input.endsAt, active: input.enabled && usesCode });
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  const previous = promoPopupSchema.safeParse(row?.data);
  const next: PromoPopup = { ...input, contentVersion: (previous.success ? previous.data.contentVersion : 0) + 1 };
  await prisma.siteSetting.upsert({ where: { key: KEY }, update: { data: json(next) }, create: { key: KEY, data: json(next) } });
  return present(next);
}
