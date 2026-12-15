import { z } from "zod";
import { json, prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import { cardSchema } from "./homepage";

const KEY = "collections-banner";

const bannerSchema = z.object({
  enabled: z.boolean().default(false),
  slideshow: z.boolean().default(false),
  slideSeconds: z.number().int().min(2).max(15).default(5),
  fullWidth: z.boolean().default(false),
  cards: z.array(cardSchema).max(8).default([]),
});

/** The /collections index banner, plus one optional banner per collection page (keyed by slug). */
export const collectionsBannerSchema = bannerSchema.extend({
  /** How the /collections index lists collections: image cards or the bordered tile grid. */
  view: z.enum(["cards", "tiles"]).default("cards"),
  byCollection: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/), bannerSchema).default({}),
});

export type CollectionsBanner = z.infer<typeof collectionsBannerSchema>;

const EMPTY: CollectionsBanner = { view: "cards", enabled: false, slideshow: false, slideSeconds: 5, fullWidth: false, cards: [], byCollection: {} };

type Banner = z.infer<typeof bannerSchema>;

function presentBanner<T extends Banner>(value: T): T {
  return {
    ...value,
    cards: value.cards.map((card) => ({
      ...card,
      image: card.image ? canonicalMediaUrl(card.image) : "",
      mobileImage: card.mobileImage ? canonicalMediaUrl(card.mobileImage) : "",
    })),
  };
}

function present(value: CollectionsBanner): CollectionsBanner {
  return {
    ...presentBanner(value),
    byCollection: Object.fromEntries(Object.entries(value.byCollection).map(([slug, banner]) => [slug, presentBanner(banner)])),
  };
}

export async function loadCollectionsBanner(): Promise<CollectionsBanner> {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  const parsed = collectionsBannerSchema.safeParse(row?.data);
  return present(parsed.success ? parsed.data : EMPTY);
}

export async function saveCollectionsBanner(input: CollectionsBanner): Promise<CollectionsBanner> {
  const saved = collectionsBannerSchema.parse(input);
  await prisma.siteSetting.upsert({ where: { key: KEY }, update: { data: json(saved) }, create: { key: KEY, data: json(saved) } });
  return present(saved);
}
