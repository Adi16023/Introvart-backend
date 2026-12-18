import { loadOccasions } from "../services/occasions";
import { loadPublicFlashSale } from "../services/flashSale";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/db";
import { notFound, param, parse, uid } from "../lib/http";
import { canonicalMediaUrl } from "../lib/storage";
import { loadMenu } from "../services/menu";
import { loadAnnouncement } from "../services/announcement";
import { applyDealToPopup, applyDealsToAnnouncement } from "../services/deals";
import { loadSeo } from "../services/seo";
import { loadFooter, newsletterSchema, subscribeNewsletter } from "../services/footer";
import { loadCollectionsBanner } from "../services/collectionsBanner";
import { isInSchedule, loadPromoPopup } from "../services/promoPopup";
import { loadSearchSettings } from "../services/searchSettings";
import { cashfreeConfigured } from "../services/cashfree";
import { loadPaymentSettings } from "../services/paymentSettings";
import { productsByIds, listProducts, matches, present, type ProductWithArtist } from "../services/catalog";
import { resolveNeonProductId } from "../services/catalog-resolve";
import { balanceOf, issueGiftCard } from "../services/giftcards";
import { fromPrice, loadConfig, pincodeInfo, unitPrice } from "../services/pricing";
import { productInclude } from "../services/products";
import { selectedVariant } from "../services/product-variants";
import { loadStorefrontHome } from "../services/storefront";
import { shopifyConfigured } from "../services/shopify/client";
import { shopifyProductByHandle, shopifyListCollections, shopifyCollectionByHandle } from "../services/shopify/catalog-read";
import { listShopifyOffers } from "../services/shopify/discounts";
import { loadShopifyPolicies } from "../services/shopify/policies";
import { loadProductSections } from "../services/productSections";

export const publicRouter = Router();

publicRouter.get("/storefront/home", async (_req, res) => {
  const home = await loadStorefrontHome();
  // The process cache owns the TTL; do not extend stale data with another browser/CDN TTL.
  res.set("Cache-Control", "public, max-age=0, must-revalidate").json(home);
});

const bool = z.preprocess((value) => value === true || value === "true" || value === "1", z.boolean());

const catalogQuery = z.object({
  q: z.string().optional(),
  mode: z.enum(["all", "original", "collection", "occasion", "colour", "room"]).optional(),
  value: z.string().optional(),
  colour: z.string().optional(),
  colours: z.string().optional(),
  room: z.string().optional(),
  inStock: bool.optional(),
  availability: z.string().optional(),
  sort: z.enum(["featured", "price-asc", "price-desc", "rating", "newest"]).optional(),
  fulfilment: z.string().optional(),
  artist: z.string().optional(),
  artists: z.string().optional(),
  sizes: z.string().optional(),
  minPrice: z.coerce.number().finite().min(0).optional(),
  maxPrice: z.coerce.number().finite().min(0).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(48),
});

const artistSelect = { select: { id: true, slug: true, name: true, city: true, verified: true, boostedUntil: true } } as const;

// Public artist payload: no KYC, bank, PAN or contact details.
const publicArtist = (artist: {
  id: string; slug: string; name: string; city: string; bio: string; cover: string; portrait: string; verified: boolean;
  styles: string[]; social: string; commissionEnabled: boolean; mediums: string[]; priceFrom: number; turnaround: string; slots: number;
}) => ({
  id: artist.id, slug: artist.slug, name: artist.name, city: artist.city, bio: artist.bio,
  cover: artist.cover ? canonicalMediaUrl(artist.cover) : "",
  portrait: artist.portrait ? canonicalMediaUrl(artist.portrait) : "",
  verified: artist.verified, styles: artist.styles, social: artist.social, commissionEnabled: artist.commissionEnabled,
  mediums: artist.mediums, priceFrom: artist.priceFrom, turnaround: artist.turnaround, slots: artist.slots,
});

publicRouter.get("/config", async (_req, res) => {
  const config = await loadConfig();
  const { capacity: _c, holidays: _h, ...rest } = config;
  const payments = await loadPaymentSettings();
  res.json({ ...rest, codEnabled: payments.codEnabled, onlinePayments: cashfreeConfigured() });
});

publicRouter.get("/banners", async (_req, res) => {
  res.json(await prisma.banner.findMany({ where: { active: true }, orderBy: { sort: "asc" } }));
});

publicRouter.get("/home", async (_req, res) => {
  const config = await loadConfig();
  const [banners, collections, occasions, artists] = await Promise.all([
    prisma.banner.findMany({ where: { active: true }, orderBy: { sort: "asc" } }),
    prisma.collection.findMany({ orderBy: { sort: "asc" } }),
    loadOccasions(),
    prisma.artist.findMany({ where: { verified: true, suspended: false }, take: 6 }),
  ]);
  let trending: ReturnType<typeof present>[] = [];
  let newest: ReturnType<typeof present>[] = [];
  if (shopifyConfigured()) {
    const [featured, fresh] = await Promise.all([
      listProducts({ page: 1, limit: 8, mode: "all" }),
      listProducts({ page: 1, limit: 8, mode: "all", sort: "newest" }),
    ]);
    trending = featured.items as typeof trending;
    newest = fresh.items as typeof newest;
  } else {
    const [top, latest] = await Promise.all([
      prisma.product.findMany({ where: { status: "approved", fulfilment: { not: "commission" } }, orderBy: { rating: "desc" }, take: 8, include: { artist: artistSelect, ...productInclude } }),
      prisma.product.findMany({ where: { status: "approved", fulfilment: { not: "commission" } }, orderBy: { createdAt: "desc" }, take: 8, include: { artist: artistSelect, ...productInclude } }),
    ]);
    trending = (top as ProductWithArtist[]).map((a) => present(config, a));
    newest = (latest as ProductWithArtist[]).map((a) => present(config, a));
  }
  res.json({
    banners: banners.map((banner) => ({ ...banner, image: banner.image ? canonicalMediaUrl(banner.image) : "" })),
    collections: collections.map((collection) => ({
      ...collection,
      image: canonicalMediaUrl(collection.image),
      bannerImage: canonicalMediaUrl(collection.bannerImage),
    })),
    occasions,
    artists: artists.map(publicArtist),
    trending,
    newest,
  });
});

publicRouter.get("/offers", async (_req, res) => {
  // Code-only promo list for cart "View all" / offers UI (never automatic collection discounts).
  if (shopifyConfigured()) {
    try {
      const shopifyOffers = await listShopifyOffers();
      if (shopifyOffers.length) return void res.json(shopifyOffers);
    } catch {
      /* fall through to Neon mirrors when read_discounts is unavailable */
    }
  }
  const now = new Date();
  const coupons = await prisma.coupon.findMany({
    where: {
      active: true,
      artistId: null,
      AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
    },
    orderBy: { createdAt: "asc" },
  });
  res.json(
    coupons
      .filter((c) => c.usageLimit === null || c.used < c.usageLimit)
      .map(({ code, label, kind, value, min }) => ({ code, label, kind, value, min })),
  );
});

publicRouter.get(["/products", "/products"], async (req, res) => {
  res.json(await listProducts(parse(catalogQuery, req.query)));
});

publicRouter.get(["/products/:slug", "/products/:slug"], async (req, res) => {
  const config = await loadConfig();
  if (shopifyConfigured()) {
    // Only Shopify ACTIVE products are public — do not fall back to Neon approved drafts.
    const shopify = await shopifyProductByHandle(param(req, "slug"));
    if (!shopify) throw notFound("Product not found");
    const { artist, ...product } = shopify;
    return void res.json({
      ...product,
      productOptions: product.options,
      fromPrice: product.fromPrice,
      artist: publicArtist({
        ...artist,
        bio: "", cover: "", portrait: "", styles: [], social: "",
        commissionEnabled: false, mediums: [], priceFrom: product.fromPrice, turnaround: "", slots: 0,
      }),
      reviews: [],
      related: [],
      options: { sizes: config.sizes, materials: config.materials, frames: config.frames, personalizationFee: config.personalizationFee },
    });
  }
  const found = await prisma.product.findFirst({
    where: { OR: [{ slug: param(req, "slug") }, { id: param(req, "slug") }], status: "approved" },
    include: { artist: true, ...productInclude },
  });
  if (!found) throw notFound("Product not found");
  const [reviews, related] = await Promise.all([
    prisma.review.findMany({ where: { productId: found.id, status: "approved" }, orderBy: [{ helpful: "desc" }, { createdAt: "desc" }], take: 30 }),
    prisma.product.findMany({
      where: { status: "approved", id: { not: found.id }, fulfilment: { not: "commission" }, OR: [{ artistId: found.artistId }, { category: found.category }] },
      include: { artist: artistSelect, ...productInclude },
      take: 4,
    }),
  ]);
  const { artist, sourceRows: _source, ...product } = found;
  res.json({
    ...product,
    productOptions: product.options,
    fromPrice: fromPrice(config, product),
    artist: publicArtist(artist),
    reviews: reviews.map(({ ownerId: _o, ...review }) => review),
    related: (related as ProductWithArtist[]).map((a) => present(config, a)),
    options: { sizes: config.sizes, materials: config.materials, frames: config.frames, personalizationFee: config.personalizationFee },
  });
});

const quoteBody = z.object({
  productId: z.string().optional(),
  variantId: z.string().optional(),
  fulfilment: z.string().optional(),
  sizeId: z.string().default("a3"),
  materialId: z.string().default("matte"),
  frameId: z.string().default("none"),
  quantity: z.coerce.number().int().min(1).max(50).default(1),
});

publicRouter.post("/pricing/quote", async (req, res) => {
  const body = parse(quoteBody, req.body);
  const config = await loadConfig();
  const neonProductId = body.productId ? await resolveNeonProductId(body.productId) : null;
  const product = neonProductId
    ? await prisma.product.findUnique({ where: { id: neonProductId }, include: { variants: true } })
    : null;
  if (body.productId && !product) throw notFound("Product not found");
  const variant = selectedVariant(product?.variants ?? [], body.variantId);
  const price = variant?.price ?? unitPrice(config, {
    fulfilment: product?.fulfilment ?? body.fulfilment ?? "custom_print",
    basePrice: product?.basePrice ?? 0,
    priceFactor: product?.priceFactor ?? 1,
    sizeId: body.sizeId,
    materialId: body.materialId,
    frameId: body.frameId,
  });
  res.json({ unitPrice: price, quantity: body.quantity, total: Math.round(price * body.quantity * 100) / 100 });
});

publicRouter.get("/pincode/:pin", (req, res) => {
  const info = pincodeInfo(param(req, "pin"));
  res.json({ pincode: param(req, "pin"), serviceable: info.ok, remote: info.remote, eta: info.eta, codAvailable: info.ok && !info.remote });
});

// ───────── artists ─────────

publicRouter.get("/artists", async (req, res) => {
  const { commission, medium } = parse(z.object({ commission: bool.optional(), medium: z.string().optional() }), req.query);
  const artists = await prisma.artist.findMany({
    where: { suspended: false, verified: true, ...(commission ? { commissionEnabled: true } : {}), ...(medium ? { mediums: { has: medium } } : {}) },
    orderBy: { name: "asc" },
  });
  res.json(artists.map(publicArtist));
});

publicRouter.get("/artists/:slug", async (req, res) => {
  const artist = await prisma.artist.findFirst({ where: { slug: param(req, "slug"), suspended: false } });
  if (!artist) throw notFound("Artist not found");
  const works = await listProducts({ artist: artist.slug, page: 1, limit: 100, mode: "all" });
  res.json({ ...publicArtist(artist), products: works.items });
});

// ───────── curation ─────────

publicRouter.get("/menu", async (_req, res) => {
  res.json(await loadMenu());
});

publicRouter.get("/announcement", async (_req, res) => {
  res.json(await applyDealsToAnnouncement(await loadAnnouncement()));
});

publicRouter.get("/collections-banner", async (_req, res) => {
  res.json(await loadCollectionsBanner());
});

publicRouter.get("/product-sections", async (_req, res) => {
  res.json(await loadProductSections());
});

publicRouter.get("/seo", async (_req, res) => {
  res.set("Cache-Control", "public, max-age=30");
  res.json(await loadSeo());
});

publicRouter.get("/footer", async (_req, res) => {
  res.json(await loadFooter());
});

publicRouter.post("/newsletter", async (req, res) => {
  const { email } = parse(newsletterSchema, req.body);
  res.status(201).json(await subscribeNewsletter(email));
});

publicRouter.get("/flash-sale", async (_req, res) => {
  res.set("Cache-Control", "public, max-age=30");
  res.json(await loadPublicFlashSale());
});

publicRouter.get("/promo-popup", async (_req, res) => {
  const popup = await applyDealToPopup(await loadPromoPopup());
  res.json(isInSchedule(popup) ? popup : { ...popup, enabled: false });
});

publicRouter.get("/search/settings", async (_req, res) => {
  res.json(await loadSearchSettings());
});

publicRouter.get("/collections", async (_req, res) => {
  if (shopifyConfigured()) {
    const shopify = await shopifyListCollections();
    if (shopify) return void res.json(shopify);
  }
  const collections = await prisma.collection.findMany({ orderBy: { sort: "asc" } });
  res.json(collections.map((collection) => ({
    ...collection,
    image: canonicalMediaUrl(collection.image),
    bannerImage: canonicalMediaUrl(collection.bannerImage),
  })));
});

publicRouter.get("/collections/:slug", async (req, res) => {
  if (shopifyConfigured()) {
    const collection = await shopifyCollectionByHandle(param(req, "slug"));
    if (collection) {
      // Strict membership: only products Shopify attached to this collection.
      return void res.json(collection);
    }
  }
  const collection = await prisma.collection.findUnique({ where: { slug: param(req, "slug") } });
  if (!collection) throw notFound("Collection not found");
  const items = (await productsByIds(collection.ids)).filter((a) => a.status === "approved");
  res.json({
    ...collection,
    image: canonicalMediaUrl(collection.image),
    bannerImage: canonicalMediaUrl(collection.bannerImage),
    products: items,
  });
});

publicRouter.get("/occasions", async (_req, res) => {
  res.json(await loadOccasions());
});

publicRouter.get("/occasions/:slug", async (req, res) => {
  const occasion = (await loadOccasions()).find((item) => item.slug === param(req, "slug"));
  if (!occasion) throw notFound("Occasion not found");
  const works = await listProducts({ mode: "occasion", value: occasion.slug, page: 1, limit: 100 });
  res.json({ ...occasion, products: works.items });
});

publicRouter.get("/colours", async (_req, res) => res.json((await loadConfig()).colours));
publicRouter.get("/rooms", async (_req, res) => res.json((await loadConfig()).rooms));
publicRouter.get("/frames", async (_req, res) => res.json((await loadConfig()).frames));

// ───────── search ─────────

publicRouter.get("/search", async (req, res) => {
  const query = parse(catalogQuery.extend({ log: bool.default(true) }), req.query);
  const result = await listProducts({ ...query, mode: query.mode ?? "all" });
  if (query.q?.trim() && query.log) {
    await prisma.searchHistory.create({ data: { ownerId: req.ownerId, query: query.q.trim().slice(0, 120), results: result.total } });
  }
  res.json(result);
});

publicRouter.get("/search/suggest", async (req, res) => {
  const { q, limit } = parse(z.object({
    q: z.string().trim().min(1).max(60),
    limit: z.coerce.number().int().min(1).max(8).default(5),
  }), req.query);
  const needle = q.toLowerCase();
  const artists = await prisma.artist.findMany({ where: { suspended: false, verified: true }, select: { slug: true, name: true } });

  if (shopifyConfigured()) {
    const shopify = await listProducts({ q, page: 1, limit: Math.max(limit * 4, 20), mode: "all" });
    const rank = (product: { title: string; artist: { name: string }; category: string; tags: string[] }) => {
      const title = product.title.toLowerCase();
      if (title.startsWith(needle)) return 0;
      if (title.split(/\W+/).some((word) => word.startsWith(needle))) return 1;
      if (title.includes(needle)) return 2;
      if (product.artist.name.toLowerCase().includes(needle) || product.category.toLowerCase().includes(needle) || product.tags.some((tag) => tag.toLowerCase().includes(needle))) return 3;
      return -1;
    };
    const ranked = shopify.items
      .map((product) => ({ product, score: rank(product) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => a.score - b.score)
      .slice(0, limit);
    return void res.json({
      products: ranked.map(({ product }) => ({
        id: product.id, slug: product.slug, title: product.title, artist: product.artist.name,
        category: product.category, image: product.image, price: product.fromPrice,
      })),
      artists: artists.filter((artist) => artist.name.toLowerCase().includes(needle)).slice(0, 4),
    });
  }

  const [config, products] = await Promise.all([
    loadConfig(),
    prisma.product.findMany({
      where: { status: "approved", fulfilment: { not: "commission" }, artist: { suspended: false } },
      include: { artist: artistSelect, ...productInclude },
    }),
  ]);
  // Rank by letters typed: title prefix, then a word prefix, then anywhere in the title, then artist/category/tags.
  // Short queries skip the loose full-text match so one or two letters stay relevant.
  const rank = (product: ProductWithArtist) => {
    const title = product.title.toLowerCase();
    if (title.startsWith(needle)) return 0;
    if (title.split(/\W+/).some((word) => word.startsWith(needle))) return 1;
    if (title.includes(needle)) return 2;
    if (product.artist.name.toLowerCase().includes(needle) || product.category.toLowerCase().includes(needle) || product.tags.some((tag) => tag.toLowerCase().includes(needle))) return 3;
    return needle.length >= 3 && matches(q, product, product.artist.name) ? 4 : -1;
  };
  const scored = (products as ProductWithArtist[])
    .map((product) => ({ product, score: rank(product) }))
    .filter((entry) => entry.score >= 0);
  // Loose matches only fill in when nothing matches the typed letters directly (e.g. a typo).
  const direct = scored.some((entry) => entry.score <= 3);
  const ranked = scored
    .filter((entry) => !direct || entry.score <= 3)
    .sort((a, b) => a.score - b.score || b.product.rating - a.product.rating)
    .slice(0, limit);
  res.json({
    products: ranked.map(({ product }) => ({
      id: product.id, slug: product.slug, title: product.title, artist: product.artist.name,
      category: product.category, image: product.image, price: fromPrice(config, product),
    })),
    artists: artists.filter((artist) => artist.name.toLowerCase().includes(needle)).slice(0, 4),
  });
});

// ───────── content ─────────

publicRouter.get("/blog", async (_req, res) => {
  res.json(await prisma.blog.findMany({ where: { published: true }, orderBy: { createdAt: "desc" } }));
});

publicRouter.get("/blog/:slug", async (req, res) => {
  const post = await prisma.blog.findFirst({ where: { slug: param(req, "slug"), published: true } });
  if (!post) throw notFound("Post not found");
  res.json(post);
});

publicRouter.get("/policies", async (_req, res) => res.json(await prisma.policy.findMany()));

// Legal pages kept in Shopify (privacy, returns/refunds, shipping, terms). 404 when Shopify has none, so the storefront falls back to its own copy.
publicRouter.get("/policies/shopify/:slug", async (req, res) => {
  const policy = (await loadShopifyPolicies())[param(req, "slug")];
  if (!policy) throw notFound("Policy not found");
  res.json(policy);
});

publicRouter.get("/policies/:slug", async (req, res) => {
  const policy = await prisma.policy.findUnique({ where: { slug: param(req, "slug") } });
  if (!policy) throw notFound("Policy not found");
  res.json(policy);
});

// ───────── forms ─────────

const ticketBody = z.object({
  name: z.string().min(1).max(80).optional(),
  subject: z.string().min(2).max(160),
  body: z.string().min(2).max(4000),
  orderId: z.string().optional(),
});

publicRouter.post("/support/tickets", async (req, res) => {
  const body = parse(ticketBody, req.body);
  const customer = req.customerId ? await prisma.customer.findUnique({ where: { id: req.customerId } }) : null;
  const ticket = await prisma.ticket.create({
    data: {
      id: uid("T"),
      ownerId: req.ownerId,
      from: customer?.name ?? body.name ?? "Guest",
      subject: body.subject,
      orderId: body.orderId,
      body: body.body,
      channel: "Site",
    },
  });
  res.status(201).json(ticket);
});

const leadBody = z.object({
  company: z.string().min(1).max(120),
  contact: z.string().min(1).max(80),
  email: z.string().email().optional(),
  city: z.string().min(1).max(60),
  brief: z.string().min(2).max(2000),
  quantity: z.coerce.number().int().min(1).max(100000),
  budget: z.coerce.number().int().min(0).max(100000000),
});

publicRouter.post("/b2b/leads", async (req, res) => {
  const body = parse(leadBody, req.body);
  res.status(201).json(await prisma.bulkOrder.create({ data: { id: uid("B2B"), ...body } }));
});

const giftBody = z.object({
  amount: z.coerce.number().int().min(100).max(100000),
  from: z.string().min(1).max(80),
  to: z.string().min(1).max(80),
  email: z.string().email(),
  message: z.string().max(500).optional(),
  theme: z.string().min(1).max(40),
  sendOn: z.string().max(40).optional(),
});

publicRouter.post("/gift-cards", async (req, res) => {
  const card = await issueGiftCard(parse(giftBody, req.body));
  res.status(201).json(card);
});

publicRouter.get("/gift-cards/balance", async (req, res) => {
  const { code } = parse(z.object({ code: z.string().min(3) }), req.query);
  res.json(await balanceOf(code));
});
