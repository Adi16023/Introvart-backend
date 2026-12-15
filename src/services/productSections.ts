import { z } from "zod";
import { json, prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";

const KEY = "product-sections";

const text = (max: number, fallback: string) => z.string().trim().max(max).default(fallback);
const list = (fallback: string[]) => z.array(z.string().trim().min(1).max(160)).max(8).default(fallback);

const finishSection = (defaults: { label: string; headline: string; body: string; listTitle: string; items: string[] }) =>
  z.object({
    enabled: z.boolean().default(true),
    image: z.string().trim().max(1000).default(""),
    label: text(60, defaults.label),
    headline: text(120, defaults.headline),
    body: text(1200, defaults.body),
    listTitle: text(80, defaults.listTitle),
    items: list(defaults.items),
  });

const DEFAULTS = {
  print: {
    label: "The art & print",
    headline: "A good artwork deserves a good finish",
    body: "Every artwork has its own character. The colours, composition and smallest details are what make it special. We pay attention to how each piece is presented, bringing together considered printing and a refined finish that lets the artwork speak for itself.",
    listTitle: "What makes the finish special",
    items: [
      "Carefully reproduced artwork details",
      "Rich, balanced colour reproduction",
      "Clean and refined print finish",
      "Quality materials selected for presentation",
    ],
  },
  presentation: {
    label: "The presentation",
    headline: "Good art, beautifully presented",
    body: "The way artwork is presented matters just as much as the artwork itself. From the proportions of the print to the finishing touches, every detail contributes to how it comes together on your wall.",
    listTitle: "The details",
    items: [
      "Considered proportions and presentation",
      "Minimal, contemporary aesthetic",
      "Finishing that complements the artwork",
      "Designed to work across different spaces",
    ],
  },
  story: {
    label: "The Introvart story",
    headline: "Art that says something",
    intro: [
      "We believe art should do more than fill an empty wall. It should create a feeling, express a point of view and make a space feel distinctly yours.",
      "Introvart brings together a considered collection of contemporary wall art, graphic compositions and expressive visual ideas for people who see their spaces as an extension of themselves.",
    ],
    columns: [
      {
        title: "Curated with a point of view",
        body: "We look beyond the ordinary to bring together artwork with character. From striking typography and bold compositions to understated visual expressions, every collection offers something worth looking at twice.",
      },
      {
        title: "A world of different expressions",
        body: "No two spaces are the same. That's why our collections explore different styles, moods, colours and creative directions. Find the artwork that connects with your taste, rather than simply following a trend.",
      },
      {
        title: "Made for the spaces you call yours",
        body: "A quiet corner, a creative workspace or a wall that needs to make a statement. We believe the right artwork can change how a space looks and feels.",
      },
    ],
    closing: "Because the best spaces don't just look good. They say something about you",
  },
};

export const productSectionsSchema = z.object({
  enabled: z.boolean().default(true),
  print: finishSection(DEFAULTS.print).prefault({}),
  presentation: finishSection(DEFAULTS.presentation).prefault({}),
  story: z.object({
    enabled: z.boolean().default(true),
    image: z.string().trim().max(1000).default(""),
    label: text(60, DEFAULTS.story.label),
    headline: text(120, DEFAULTS.story.headline),
    intro: z.array(z.string().trim().min(1).max(600)).max(4).default(DEFAULTS.story.intro),
    columns: z.array(z.object({ title: z.string().trim().max(80).default(""), body: z.string().trim().max(600).default("") })).max(4).default(DEFAULTS.story.columns),
    closing: text(200, DEFAULTS.story.closing),
  }).prefault({}),
});

export type ProductSections = z.infer<typeof productSectionsSchema>;

function present(value: ProductSections): ProductSections {
  const url = (image: string) => (image ? canonicalMediaUrl(image) : "");
  return {
    ...value,
    print: { ...value.print, image: url(value.print.image) },
    presentation: { ...value.presentation, image: url(value.presentation.image) },
    story: { ...value.story, image: url(value.story.image) },
  };
}

export async function loadProductSections(): Promise<ProductSections> {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  const parsed = productSectionsSchema.safeParse(row?.data ?? {});
  return present(parsed.success ? parsed.data : productSectionsSchema.parse({}));
}

export async function saveProductSections(input: ProductSections): Promise<ProductSections> {
  const saved = productSectionsSchema.parse(input);
  await prisma.siteSetting.upsert({ where: { key: KEY }, update: { data: json(saved) }, create: { key: KEY, data: json(saved) } });
  return present(saved);
}
