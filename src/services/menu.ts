import type { Request } from "express";
import { z } from "zod";
import { json, prisma } from "../lib/db";
import { resolveCmsImage } from "../lib/media";
import { canonicalMediaUrl } from "../lib/storage";

const tabIds = ["shop", "collections", "help"] as const;
const categoryIds = ["new-arrivals", "featured", "artwork-gifts", "all-artwork"] as const;
const isBuiltin = (list: readonly string[], id: string) => list.includes(id);

const text = (max: number) => z.string().trim().min(1).max(max);
const href = z.string().trim().min(1).max(500)
  .refine((value) => /^\/(?!\/)/.test(value) || /^https:\/\//i.test(value), "Use a path such as /shop or an https:// link");
const image = z.string().trim().max(2000).default("");
const customId = z.string().trim().regex(/^custom-[A-Za-z0-9-]{1,60}$/, "Invalid item id");
const linkSchema = z.object({ title: text(40), href });

const bannerSchema = z.object({
  id: z.string().trim().min(1).max(80),
  active: z.boolean().default(true),
  eyebrow: z.string().trim().max(60).default(""),
  title: text(80),
  buttonLabel: z.string().trim().max(30).default(""),
  href,
  image,
});

export const menuSchema = z.object({
  // Built-in menus keep their fixed ids; anything else is a custom link menu with its own href.
  tabs: z.array(z.object({
    id: z.union([z.enum(tabIds), customId]),
    label: text(30),
    visible: z.boolean(),
    href: href.optional(),
  })).min(3).max(8),
  shop: z.object({
    // Custom headings list their own links in place of collections.
    categories: z.array(z.object({
      id: z.union([z.enum(categoryIds), customId]),
      title: text(40),
      href,
      visible: z.boolean(),
      links: z.array(linkSchema).max(12).optional(),
    })).min(4).max(12),
    banners: z.array(bannerSchema).max(3),
  }),
  collections: z.object({
    heading: text(60),
    banners: z.array(bannerSchema).max(3),
    extraLinks: z.array(linkSchema).max(10).default([]),
  }),
  help: z.object({
    headline: text(120),
    tiles: z.array(z.object({ title: text(40), href, image })).max(3),
    links: z.array(linkSchema).max(10),
  }),
}).superRefine((menu, context) => {
  const ids = menu.tabs.map((tab) => tab.id);
  if (new Set(ids).size !== ids.length || !tabIds.every((id) => ids.includes(id))) {
    context.addIssue({ code: "custom", path: ["tabs"], message: "Keep each built-in menu once, with no duplicates" });
  }
  if (menu.tabs.some((tab) => !isBuiltin(tabIds, tab.id) && !tab.href)) {
    context.addIssue({ code: "custom", path: ["tabs"], message: "Every custom menu needs a link" });
  }
  if (!menu.tabs.some((tab) => tab.visible)) {
    context.addIssue({ code: "custom", path: ["tabs"], message: "Keep at least one header menu visible" });
  }
  const categories = menu.shop.categories.map((category) => category.id);
  if (new Set(categories).size !== categories.length || !categoryIds.every((id) => categories.includes(id))) {
    context.addIssue({ code: "custom", path: ["shop", "categories"], message: "Keep each built-in shop heading once, with no duplicates" });
  }
});


export type MenuConfig = z.infer<typeof menuSchema>;

export const DEFAULT_MENU: MenuConfig = {
  tabs: [
    { id: "shop", label: "Shop", visible: true, href: "/shop" },
    { id: "collections", label: "Collections", visible: true, href: "/shop" },
    { id: "help", label: "Help", visible: true, href: "/about" },
  ],
  shop: {
    categories: [
      { id: "new-arrivals", title: "New arrivals", href: "/shop?sort=newest", visible: true },
      { id: "featured", title: "Featured", href: "/shop?sort=featured", visible: true },
      { id: "artwork-gifts", title: "Artwork gifts", href: "/occasions", visible: true },
      { id: "all-artwork", title: "All artwork", href: "/shop", visible: true },
    ],
    banners: [],
  },
  collections: { heading: "All collections", banners: [], extraLinks: [] },
  help: {
    headline: "Here to help you find your next favourite piece.",
    tiles: [
      { title: "Our Story", href: "/about", image: "/rooms/living-room.webp" },
      { title: "Our blogs", href: "/blog", image: "/rooms/office-room.webp" },
      { title: "Our Services", href: "/about", image: "/rooms/hallway-room.webp" },
    ],
    links: [
      { title: "About us", href: "/about" },
      { title: "Contact us", href: "/contact" },
      { title: "Blogs", href: "/blog" },
      { title: "FAQs", href: "/faq" },
    ],
  },
};

const mapImages = (menu: MenuConfig, convert: (ref: string) => string): MenuConfig => ({
  ...menu,
  shop: { ...menu.shop, banners: menu.shop.banners.map((banner) => ({ ...banner, image: convert(banner.image) })) },
  collections: { ...menu.collections, banners: menu.collections.banners.map((banner) => ({ ...banner, image: convert(banner.image) })) },
  help: { ...menu.help, tiles: menu.help.tiles.map((tile) => ({ ...tile, image: convert(tile.image) })) },
});

/**
 * Older saved menus and footers pointed FAQs and Contact at the About page and called the blog "Journal".
 * Correct those by name so help links always land on the right page; saving the menu in admin stores the fix.
 */
export function repairHelpLink<T extends { title: string; href: string }>(link: T): T {
  const name = link.title.trim().toLowerCase().replace(/^our\s+/, "");
  if (name === "faq" || name === "faqs") return { ...link, href: "/faq" };
  if (name === "contact" || name === "contact us") return { ...link, href: "/contact" };
  if (name === "about us" || name === "story") return { ...link, href: "/about" };
  if (name === "journal" || name === "blog" || name === "blogs") {
    return { ...link, title: /^our\s/i.test(link.title.trim()) ? "Our blogs" : "Blogs", href: "/blog" };
  }
  return link;
}

const repairMenu = (menu: MenuConfig): MenuConfig => ({
  ...menu,
  help: { ...menu.help, tiles: menu.help.tiles.map(repairHelpLink), links: menu.help.links.map(repairHelpLink) },
});

export async function loadMenu(): Promise<MenuConfig> {
  const row = await prisma.menuConfig.findUnique({ where: { id: 1 } });
  const parsed = menuSchema.safeParse(row?.data);
  return mapImages(repairMenu(parsed.success ? parsed.data : DEFAULT_MENU), (ref) => (ref ? canonicalMediaUrl(ref) : ""));
}

export async function saveMenu(req: Request, input: MenuConfig): Promise<MenuConfig> {
  const shopBanners = await Promise.all(input.shop.banners.map(async (banner) => ({ ...banner, image: await resolveCmsImage(req, banner.image, "Shop banner image") })));
  const collectionBanners = await Promise.all(input.collections.banners.map(async (banner) => ({ ...banner, image: await resolveCmsImage(req, banner.image, "Collections banner image") })));
  const tiles = await Promise.all(input.help.tiles.map(async (tile) => ({ ...tile, image: await resolveCmsImage(req, tile.image, "Help tile image") })));
  const data: MenuConfig = {
    ...input,
    shop: { ...input.shop, banners: shopBanners },
    collections: { ...input.collections, banners: collectionBanners },
    help: { ...input.help, tiles },
  };
  await prisma.menuConfig.upsert({ where: { id: 1 }, update: { data: json(data) }, create: { id: 1, data: json(data) } });
  return mapImages(data, (ref) => (ref ? canonicalMediaUrl(ref) : ""));
}
