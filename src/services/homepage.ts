import { Prisma } from "@prisma/client";
import { z } from "zod";
import { json, prisma } from "../lib/db";
import { conflict } from "../lib/http";
import { canonicalMediaUrl } from "../lib/storage";

const KEY = "homepage";
export const HOMEPAGE_LAYOUTS = ["grid", "all-small", "equidistant", "one-big", "big-left", "big-right", "hero", "two-big", "tiles"] as const;
const LAYOUTS = HOMEPAGE_LAYOUTS;
const href = z.string().trim().max(1000).refine(
  (value) => value === "" || (/^\/(?!\/)/.test(value) && !/[\\\u0000-\u0020]/.test(value)) || /^https:\/\/[^\\\s]+$/i.test(value),
  "Use a site path or HTTPS URL",
);
const hex = z.string().regex(/^#[0-9a-f]{6}$/i, "Use a six-digit hex colour");
const image = z.string().trim().max(2000);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, "Use an alphanumeric identifier");
export const cardSchema = z.object({
  id, eyebrow: z.string().max(160), title: z.string().max(200), subtitle: z.string().max(2000),
  image, mobileImage: image, alt: z.string().max(300), href, buttonLabel: z.string().max(80), showText: z.boolean(),
  align: z.enum(["left", "center", "right"]).default("left"),
  valign: z.enum(["top", "middle", "bottom"]).default("middle"),
  split: z.enum(["none", "image-right", "image-left"]).default("none"),
  panelColor: hex.default("#000000"),
  panelTextColor: hex.default("#ffffff"),
  mobileOverride: z.boolean().optional(),
  mobileSplit: z.enum(["none", "image-top", "image-bottom"]).optional(),
  mobileAlign: z.enum(["left", "center", "right"]).optional(),
  mobileValign: z.enum(["top", "middle", "bottom"]).optional(),
  mobileShowText: z.boolean().optional(),
  slot: z.number().int().min(1).max(24).optional(),
});
export const homepageSectionSchema = z.object({
  id, type: z.enum(["hero", "links", "products", "rooms", "artists", "colours", "occasions", "collections", "recent", "promotion", "deals", "cards", "text", "benefits", "spacer", "flash-sale"]),
  enabled: z.boolean(), title: z.string().max(200), subtitle: z.string().max(2000),
  eyebrow: z.string().max(160), href, buttonLabel: z.string().max(80),
  background: hex, textColor: hex, align: z.enum(["left", "center", "right"]),
  columns: z.number().int().min(1).max(4), limit: z.number().int().min(1).max(24),
  source: z.enum(["trending", "newest", "selected", "collection"]),
  selection: z.array(z.string().min(1).max(200)).max(24).refine((ids) => new Set(ids).size === ids.length, "Selections must be unique"),
  collectionSlug: z.string().max(200), cards: z.array(cardSchema).max(12)
    .refine((cards) => new Set(cards.map((card) => card.id)).size === cards.length, "Card IDs must be unique"),
  spacing: z.number().int().min(0).max(160),
  /** Deals size arrangement presets. `grid` kept for older drafts. */
  layout: z.preprocess(
    (value) => (typeof value === "string" && (LAYOUTS as readonly string[]).includes(value) ? value : "all-small"),
    z.enum(LAYOUTS),
  ).default("all-small"),
  /** Hero / image cards shown as an auto-playing slideshow. */
  slideshow: z.boolean().default(false),
  slideSeconds: z.number().int().min(2).max(15).default(5),
  fullWidth: z.boolean().optional(),
  bannerHeight: z.number().int().min(0).max(1000).optional(),
  bannerHeightMobile: z.number().int().min(0).max(1000).optional(),
  promoCards: z.array(cardSchema).max(6).optional(),
}).refine((section) => section.type !== "products" || section.source !== "collection" || Boolean(section.collectionSlug), "Choose a collection");
export const homepageSchema = z.object({
  version: z.literal(1),
  sections: z.array(homepageSectionSchema).max(30)
    .refine((sections) => new Set(sections.map((section) => section.id)).size === sections.length, "Section IDs must be unique"),
});
const documentSchema = z.object({
  revision: z.number().int().min(0), draft: homepageSchema, published: homepageSchema, publishedAt: z.string().datetime().nullable(),
});
export const homepageWriteSchema = z.object({ revision: z.number().int().min(0), config: homepageSchema });
export type HomepageConfig = z.infer<typeof homepageSchema>;
export type HomepageDocument = z.infer<typeof documentSchema>;
type Banner = { id: string; eyebrow: string; title: string; subtitle: string; href: string; image: string };

function section(type: HomepageConfig["sections"][number]["type"], id: string, title: string) {
  const deals = type === "deals" || type === "promotion";
  return {
    id, type, enabled: true, title: deals ? "Best deals" : title, subtitle: "", eyebrow: "",
    href: type === "artists" ? "/artists" : type === "occasions" ? "/occasions" : deals ? "/deals" : "/shop",
    buttonLabel: deals ? "View all" : "See all", background: "#ffffff", textColor: "#252525", align: "left" as const,
    columns: deals ? 4 : 3, limit: type === "artists" ? 6 : deals ? 4 : 8, source: "trending" as const,
    selection: [], collectionSlug: "", cards: [], spacing: 40, layout: deals ? "one-big" as const : "all-small" as const,
    slideshow: false, slideSeconds: 5,
  };
}

const defaultDealCards = [
  { id: "deal-wall-art", title: "40% Off Wall Art", subtitle: "Prints, canvases and frames for every wall.", eyebrow: "Cyber deals", image: "/deals/wall-art.webp", href: "/shop" },
  { id: "deal-iphone", title: "40% Off Phone Cases", subtitle: "Artist cases that ship ready to gift.", eyebrow: "Cyber deals", image: "/deals/iphone-cases.jpg", href: "/shop" },
  { id: "deal-shower", title: "40% Off Shower Curtains", subtitle: "Turn the bath into a gallery wall.", eyebrow: "Cyber deals", image: "/deals/shower-curtains.jpg", href: "/shop" },
  { id: "deal-duvet", title: "60% Off Duvet Cover Sets & Sheet Sets", subtitle: "Soft sets for a full bedding refresh.", eyebrow: "Bedding", image: "/deals/duvet-sets.jpg", href: "/shop" },
].map((deal) => ({
  id: deal.id, eyebrow: deal.eyebrow, title: deal.title, subtitle: deal.subtitle, image: deal.image, mobileImage: "",
  alt: deal.title, href: deal.href, buttonLabel: "", showText: true, align: "left" as const, valign: "bottom" as const, split: "none" as const, panelColor: "#000000", panelTextColor: "#ffffff",
}));

export function defaultHomepage(banners: Banner[]): HomepageConfig {
  return {
    version: 1, sections: [
      { ...section("hero", "hero", "Hero banners"), spacing: 20, cards: banners.slice(0, 3).map((banner, index) => ({
        ...banner, image: index === 0 ? "/seasonal-home-banner.jpeg" : (banner.href === "/art/custom-print" || banner.href === "/custom-print") ? "/custom-photograph-banner.jpeg" : banner.image,
        mobileImage: "", alt: banner.title, buttonLabel: "", showText: index !== 0, align: "left" as const, valign: "middle" as const, split: "none" as const, panelColor: "#000000", panelTextColor: "#ffffff",
      })) },
      { ...section("links", "links", "Quick links"), limit: 7, spacing: 20 }, { ...section("products", "trending", "Trending now"), spacing: 32 },
      { ...section("rooms", "rooms", "Shop by room"), limit: 6 },
      { ...section("deals", "deals", "Best deals"), cards: defaultDealCards },
      section("artists", "artists", "Artists to follow"),
      { ...section("products", "newest", "Fresh from the studios"), source: "newest" },
      { ...section("colours", "colours", "Shop by colour"), limit: 6 }, { ...section("occasions", "occasions", "Shop by occasion"), limit: 7, columns: 4 },
      section("recent", "recent", "Recently viewed"),
    ],
  };
}

export async function loadHomepage(banners?: Banner[]): Promise<HomepageDocument> {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  if (row) {
    const document = documentSchema.parse(row.data);
    const images = (config: HomepageConfig): HomepageConfig => ({
      ...config, sections: config.sections.map((section) => ({
        ...section, cards: section.cards.map((card) => ({
          ...card, image: card.image ? canonicalMediaUrl(card.image) : "", mobileImage: card.mobileImage ? canonicalMediaUrl(card.mobileImage) : "",
        })),
      })),
    });
    return { ...document, draft: images(document.draft), published: images(document.published) };
  }
  const config = defaultHomepage(banners ?? await prisma.banner.findMany({ where: { active: true }, orderBy: { sort: "asc" }, take: 3 }));
  return { revision: 0, draft: config, published: config, publishedAt: null };
}

export async function saveHomepage(config: HomepageConfig, revision: number, publish: boolean): Promise<HomepageDocument> {
  const current = await loadHomepage();
  if (current.revision !== revision) throw conflict("Another editor saved changes. Reload before saving again.");
  const next: HomepageDocument = {
    revision: revision + 1, draft: config, published: publish ? config : current.published,
    publishedAt: publish ? new Date().toISOString() : current.publishedAt,
  };
  if (revision === 0) {
    try {
      await prisma.siteSetting.create({ data: { key: KEY, data: json(next) } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw conflict("Another editor saved changes. Reload before saving again.");
      throw error;
    }
  } else {
    const result = await prisma.siteSetting.updateMany({
      where: { key: KEY, data: { path: ["revision"], equals: revision } }, data: { data: json(next) },
    });
    if (result.count !== 1) throw conflict("Another editor saved changes. Reload before saving again.");
  }
  return next;
}
