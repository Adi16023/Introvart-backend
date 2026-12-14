import { z } from "zod";
import { json, prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import { cardSchema } from "./homepage";

const KEY = "collections-banner";

export const collectionsBannerSchema = z.object({
  enabled: z.boolean().default(false),
  slideshow: z.boolean().default(false),
  slideSeconds: z.number().int().min(2).max(15).default(5),
  fullWidth: z.boolean().default(false),
  cards: z.array(cardSchema).max(8).default([]),
});

export type CollectionsBanner = z.infer<typeof collectionsBannerSchema>;

const EMPTY: CollectionsBanner = { enabled: false, slideshow: false, slideSeconds: 5, fullWidth: false, cards: [] };

function present(value: CollectionsBanner): CollectionsBanner {
  return {
    ...value,
    cards: value.cards.map((card) => ({
      ...card,
      image: card.image ? canonicalMediaUrl(card.image) : "",
      mobileImage: card.mobileImage ? canonicalMediaUrl(card.mobileImage) : "",
    })),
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
