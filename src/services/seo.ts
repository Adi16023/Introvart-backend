import { z } from "zod";
import { json, prisma } from "../lib/db";

const KEY = "seo";

/** Sections of the site that must never be given a custom address. */
const RESERVED = ["/admin", "/api", "/artist", "/creator", "/fulfil", "/checkout", "/cart", "/account", "/_next", "/sign-in", "/enter"];

const pagePath = z.string().trim().min(1).max(160).regex(/^\/[A-Za-z0-9\-_/.]*$/, "Use a path such as /about");
const customUrl = z
  .string()
  .trim()
  .max(120)
  .regex(/^\/[a-z0-9]+(?:[-/][a-z0-9]+)*$/, "Use lowercase letters, numbers and dashes, like /our-story")
  .refine((value) => !RESERVED.some((prefix) => value === prefix || value.startsWith(`${prefix}/`)), "That address is reserved");

const entry = z.object({
  title: z.string().trim().max(120).optional(),
  description: z.string().trim().max(320).optional(),
  url: z.union([customUrl, z.literal("")]).optional(),
});

const template = z.object({
  title: z.string().trim().max(160).optional(),
  description: z.string().trim().max(320).optional(),
});

export const TEMPLATE_KEYS = ["product", "collection", "blog"] as const;

export const seoSchema = z
  .object({
    pages: z.record(pagePath, entry).default({}),
    templates: z.object({ product: template.optional(), collection: template.optional(), blog: template.optional() }).default({}),
  })
  .superRefine((value, context) => {
    const seen = new Map<string, string>();
    for (const [path, page] of Object.entries(value.pages)) {
      if (!page.url) continue;
      if (page.url === path) {
        context.addIssue({ code: "custom", path: ["pages", path, "url"], message: "That is already this page's address" });
        continue;
      }
      if (value.pages[page.url] !== undefined || seen.has(page.url)) {
        context.addIssue({ code: "custom", path: ["pages", path, "url"], message: `${page.url} is already used by another page` });
      }
      seen.set(page.url, path);
    }
  });

export type SeoConfig = z.infer<typeof seoSchema>;

export const DEFAULT_SEO: SeoConfig = { pages: {}, templates: {} };

/** Drop empty fields so only real overrides are stored. */
function clean(config: SeoConfig): SeoConfig {
  const pages: SeoConfig["pages"] = {};
  for (const [path, page] of Object.entries(config.pages)) {
    const next = { ...(page.title ? { title: page.title } : {}), ...(page.description ? { description: page.description } : {}), ...(page.url ? { url: page.url } : {}) };
    if (Object.keys(next).length) pages[path] = next;
  }
  const templates: SeoConfig["templates"] = {};
  for (const key of TEMPLATE_KEYS) {
    const item = config.templates[key];
    if (!item) continue;
    const next = { ...(item.title ? { title: item.title } : {}), ...(item.description ? { description: item.description } : {}) };
    if (Object.keys(next).length) templates[key] = next;
  }
  return { pages, templates };
}

export async function loadSeo(): Promise<SeoConfig> {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  const parsed = seoSchema.safeParse(row?.data);
  return parsed.success ? clean(parsed.data) : DEFAULT_SEO;
}

export async function saveSeo(input: SeoConfig): Promise<SeoConfig> {
  const saved = clean(seoSchema.parse(input));
  await prisma.siteSetting.upsert({
    where: { key: KEY },
    update: { data: json(saved) },
    create: { key: KEY, data: json(saved) },
  });
  return saved;
}
