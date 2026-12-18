import { loadOccasions } from "./occasions";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import { loadAnnouncement } from "./announcement";
import { applyDealToPopup, applyDealsToAnnouncement, homepageDeals } from "./deals";
import { loadFooter } from "./footer";
import { loadMenu } from "./menu";
import { fromPrice, loadConfig, type PricingConfig } from "./pricing";
import { productImageSchema } from "./products";
import { loadSearchSettings } from "./searchSettings";
import { isInSchedule, loadPromoPopup } from "./promoPopup";
import { loadPaymentSettings } from "./paymentSettings";
import { cashfreeConfigured } from "./cashfree";
import { loadHomepage, type HomepageConfig } from "./homepage";
import { shopifyConfigured } from "./shopify/client";
import { soldOutProductIds } from "./shopify/inventory";
import { shopifyListProducts, shopifyListCollections, shopifyProductsInCollection } from "./shopify/catalog-read";

const cardSelect = {
  id: true, slug: true, title: true, image: true, images: true,
  fulfilment: true, basePrice: true, priceFactor: true, stock: true,
  rating: true, reviewCount: true, giftCard: true, createdAt: true,
  personalization: true,
  artist: { select: { id: true, name: true } },
  variants: { select: { id: true, price: true, compareAtPrice: true }, orderBy: { price: "asc" }, take: 1 },
} satisfies Prisma.ProductSelect;

const visibleProducts = { status: "approved", fulfilment: { not: "commission" }, artist: { suspended: false } } satisfies Prisma.ProductWhereInput;

function card(config: PricingConfig, product: Prisma.ProductGetPayload<{ select: typeof cardSelect }>) {
  const { variants, basePrice: _base, priceFactor: _factor, images, personalization, ...summary } = product;
  const fields = Array.isArray(personalization) ? personalization : [];
  const selling = fromPrice(config, product);
  const rawCompareAt = variants[0]?.compareAtPrice;
  // Null → shopfront applies the default 20% offer; a value replaces it.
  const compareAtFromPrice =
    rawCompareAt != null && Number.isFinite(rawCompareAt) && rawCompareAt > selling
      ? Math.round(rawCompareAt)
      : null;
  return {
    ...summary,
    image: summary.image ? canonicalMediaUrl(summary.image) : "",
    images: productImageSchema.array().parse(images).slice(0, 2).map((image) => ({
      ...image,
      src: canonicalMediaUrl(image.src),
    })),
    fromPrice: selling,
    /** True only when variants are priced differently, so the card says "From". */
    priceVaries: variants.some((variant) => variant.price !== selling),
    compareAtFromPrice,
    defaultVariantId: variants[0]?.id,
    needsPersonalization: fields.length > 0 || product.fulfilment === "personalized",
  };
}

async function buildStorefrontHome() {
  const [settings, banners, collections, occasions, artists, trending, newest, menu, announcement, footer, searchSettings, promoPopup, deals, payments] = await Promise.all([
    loadConfig(),
    prisma.banner.findMany({ where: { active: true }, orderBy: { sort: "asc" }, take: 3 }),
    prisma.collection.findMany({
      orderBy: { sort: "asc" },
      select: {
        slug: true, title: true, lede: true, image: true, menuPlacement: true, createdAt: true,
        pageSectionMode: true, bannerEyebrow: true, bannerTitle: true, bannerSubtitle: true,
        bannerHref: true, bannerButtonLabel: true, bannerImage: true, relatedTitle: true, relatedCollectionSlugs: true,
      },
    }),
    loadOccasions(),
    prisma.artist.findMany({
      where: { verified: true, suspended: false }, orderBy: { name: "asc" }, take: 6,
      select: { id: true, slug: true, name: true, city: true, portrait: true, cover: true },
    }),
    prisma.product.findMany({ where: visibleProducts, orderBy: [{ reviewCount: "desc" }, { id: "asc" }], take: 8, select: cardSelect }),
    prisma.product.findMany({ where: visibleProducts, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 8, select: cardSelect }),
    loadMenu(),
    loadAnnouncement().then(applyDealsToAnnouncement),
    loadFooter(),
    loadSearchSettings(),
    loadPromoPopup().then(applyDealToPopup).then((popup) => (isInSchedule(popup) ? popup : { ...popup, enabled: false })),
    homepageDeals(),
    loadPaymentSettings(),
  ]);
  const { published: homepage } = await loadHomepage(banners);
  const roomLimit = Math.max(6, ...homepage.sections.filter((section) => section.enabled && section.type === "rooms").map((section) => section.limit));
  const rooms = settings.rooms.slice(0, roomLimit);
  const roomRows = rooms.length ? await prisma.$queryRaw<{ name: string; count: number; image: string }[]>(Prisma.sql`
    SELECT room.name, COUNT(DISTINCT p.id)::integer AS count,
      MIN(COALESCE(NULLIF(p."roomImage", ''), p.image)) AS image
    FROM "Products" p
    JOIN "Artist" a ON a.id = p."artistId"
    CROSS JOIN LATERAL unnest(p.rooms) AS room(name)
    WHERE p.status = 'approved' AND p.fulfilment <> 'commission' AND NOT a.suspended
      AND room.name IN (${Prisma.join(rooms)})
    GROUP BY room.name
  `) : [];
  const { capacity: _capacity, holidays: _holidays, colours, rooms: allRooms, partnerName, ...config } = settings;
  const content = await loadHomepageContent(homepage, settings);

  let collectionCards = collections.map((item) => ({ ...item, image: canonicalMediaUrl(item.image), bannerImage: canonicalMediaUrl(item.bannerImage) }));
  let trendingCards = trending.map((product) => card(config, product));
  let newestCards = newest.map((product) => card(config, product));

  if (shopifyConfigured()) {
    try {
      const [shopifyNewest, shopifyFeatured, shopifyCollections] = await Promise.all([
        shopifyListProducts({ page: 1, limit: 8, sort: "newest" }),
        shopifyListProducts({ page: 1, limit: 8, sort: "featured" }),
        shopifyListCollections(),
      ]);
      if (shopifyCollections?.length) {
        collectionCards = shopifyCollections.map((collection) => ({
          slug: collection.slug,
          title: collection.title,
          lede: collection.lede,
          image: collection.image,
          menuPlacement: collection.menuPlacement,
          createdAt: new Date(collection.createdAt),
          pageSectionMode: collection.pageSectionMode,
          bannerEyebrow: collection.bannerEyebrow,
          bannerTitle: collection.bannerTitle,
          bannerSubtitle: collection.bannerSubtitle,
          bannerHref: collection.bannerHref,
          bannerButtonLabel: collection.bannerButtonLabel,
          bannerImage: collection.bannerImage,
          relatedTitle: collection.relatedTitle,
          relatedCollectionSlugs: collection.relatedCollectionSlugs,
        }));
      }
      const toHomeCard = (product: NonNullable<typeof shopifyNewest>["items"][number]) => ({
        id: String(product.id),
        slug: product.slug,
        title: product.title,
        image: product.image,
        images: product.images,
        fulfilment: product.fulfilment,
        stock: product.stock,
        rating: product.rating,
        reviewCount: product.reviewCount,
        giftCard: product.giftCard,
        createdAt: new Date(product.createdAt || Date.now()),
        fromPrice: product.fromPrice,
        priceVaries: product.priceVaries,
        compareAtFromPrice: product.compareAtFromPrice ?? null,
        defaultVariantId: "",
        needsPersonalization: product.fulfilment === "personalized",
        artist: { id: product.artist.id, name: product.artist.name },
      });
      // When Shopify is configured, never leave Neon-approved drafts on the homepage rails.
      trendingCards = (shopifyFeatured?.items ?? []).map(toHomeCard);
      newestCards = (shopifyNewest?.items ?? []).map(toHomeCard);
    } catch {
      trendingCards = [];
      newestCards = [];
    }
  }

  return {
    config: { ...config, codEnabled: payments.codEnabled, onlinePayments: cashfreeConfigured() },
    colours, rooms: allRooms, partnerName,
    banners: banners.map((banner) => ({ ...banner, image: banner.image ? canonicalMediaUrl(banner.image) : "" })),
    collections: collectionCards,
    occasions,
    artists: artists.map((artist) => ({
      ...artist,
      portrait: artist.portrait ? canonicalMediaUrl(artist.portrait) : "",
      cover: artist.cover ? canonicalMediaUrl(artist.cover) : "",
    })),
    trending: trendingCards,
    newest: newestCards,
    roomHighlights: rooms.map((name) => {
      const row = roomRows.find((room) => room.name === name) ?? { name, count: 0, image: "" };
      return { ...row, image: row.image ? canonicalMediaUrl(row.image) : "" };
    }),
    menu, announcement, footer, searchSettings, promoPopup, deals, homepage, ...content,
  };
}

export async function loadHomepageContent(homepage: HomepageConfig, config?: PricingConfig) {
  const pricing = config ?? await loadConfig();
  const sectionProducts: Record<string, ReturnType<typeof card>[]> = {};
  const sectionArtists: Record<string, { id: string; slug: string; name: string; city: string; portrait: string; cover?: string }[]> = {};
  await Promise.all(homepage.sections.filter((section) => section.enabled).map(async (section) => {
    if (section.type === "products" && (["selected", "collection"].includes(section.source) || section.limit > 8)) {
      const toHomeCard = (product: Awaited<ReturnType<typeof shopifyProductsInCollection>>["items"][number]) => ({
        id: String(product.id),
        slug: product.slug,
        title: product.title,
        image: product.image,
        images: product.images,
        fulfilment: product.fulfilment,
        stock: product.stock,
        rating: product.rating,
        reviewCount: product.reviewCount,
        giftCard: product.giftCard,
        createdAt: new Date(product.createdAt || Date.now()),
        fromPrice: product.fromPrice,
        priceVaries: product.priceVaries,
        compareAtFromPrice: product.compareAtFromPrice ?? null,
        defaultVariantId: "",
        needsPersonalization: product.fulfilment === "personalized",
        artist: { id: product.artist.id, name: product.artist.name },
      });
      if (shopifyConfigured() && (section.source === "trending" || section.source === "newest")) {
        const fromShopify = await shopifyListProducts({
          page: 1,
          limit: section.limit,
          sort: section.source === "newest" ? "newest" : "featured",
        });
        sectionProducts[section.id] = (fromShopify?.items ?? []).map(toHomeCard);
        return;
      }
      if (section.source === "trending" || section.source === "newest") {
        const products = await prisma.product.findMany({
          where: visibleProducts, orderBy: section.source === "newest" ? [{ createdAt: "desc" }, { id: "asc" }] : [{ reviewCount: "desc" }, { id: "asc" }],
          select: cardSelect, take: section.limit,
        });
        sectionProducts[section.id] = products.map((product) => card(pricing, product));
        return;
      }
      if (section.source === "collection" && shopifyConfigured() && section.collectionSlug) {
        const fromShopify = await shopifyProductsInCollection(section.collectionSlug, {
          page: 1,
          limit: section.limit,
        });
        sectionProducts[section.id] = fromShopify.items.slice(0, section.limit).map(toHomeCard);
        return;
      }
      if (section.source === "selected" && shopifyConfigured() && section.selection.length) {
        const selected = await prisma.product.findMany({
          where: { id: { in: section.selection } },
          select: { id: true, slug: true },
        });
        const byId = new Map(selected.map((row) => [row.id, row.slug]));
        const active = await shopifyListProducts({ page: 1, limit: 250 });
        const bySlug = new Map((active?.items ?? []).map((product) => [product.slug, product]));
        sectionProducts[section.id] = section.selection.flatMap((id) => {
          const slug = byId.get(id);
          const product = slug ? bySlug.get(slug) : undefined;
          return product ? [toHomeCard(product)] : [];
        }).slice(0, section.limit);
        return;
      }
      const ids = section.source === "collection"
        ? (await prisma.collection.findUnique({ where: { slug: section.collectionSlug }, select: { ids: true } }))?.ids ?? []
        : section.selection;
      const products = ids.length ? await prisma.product.findMany({
        where: { ...visibleProducts, id: { in: ids } }, select: cardSelect,
      }) : [];
      sectionProducts[section.id] = ids.flatMap((id) => {
        const product = products.find((entry) => entry.id === id);
        return product ? [card(pricing, product)] : [];
      }).slice(0, section.limit);
    }
    if (section.type === "artists" && (section.selection.length || section.limit > 6)) {
      const artists = await prisma.artist.findMany({
        where: { ...(section.selection.length ? { id: { in: section.selection } } : {}), verified: true, suspended: false },
        orderBy: { name: "asc" }, take: section.selection.length ? undefined : section.limit,
        select: { id: true, slug: true, name: true, city: true, portrait: true, cover: true },
      });
      const presented = artists.map((artist) => ({
        ...artist,
        portrait: artist.portrait ? canonicalMediaUrl(artist.portrait) : "",
        cover: artist.cover ? canonicalMediaUrl(artist.cover) : "",
      }));
      sectionArtists[section.id] = (section.selection.length ? section.selection.flatMap((id) => presented.filter((artist) => artist.id === id)) : presented).slice(0, section.limit);
    }
  }));
  return { sectionProducts, sectionArtists };
}

const CACHE_MS = 60_000;
let cached: { data: Awaited<ReturnType<typeof buildStorefrontHome>>; expiresAt: number } | undefined;
let pending: Promise<Awaited<ReturnType<typeof buildStorefrontHome>>> | undefined;
let generation = 0;

export function invalidateStorefrontHome() {
  generation += 1;
  cached = undefined;
  pending = undefined;
}

export async function loadStorefrontHome() {
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  if (!pending) {
    const started = generation;
    const build = buildStorefrontHome().then((data) => {
      if (started === generation) cached = { data, expiresAt: Date.now() + CACHE_MS };
      return data;
    }).finally(() => { if (pending === build) pending = undefined; });
    pending = build;
  }
  return pending;
}

export async function loadStorefrontSession(ownerId: string, customerId?: string) {
  const [customer, cart, wishlist, follows, recent, searches] = await Promise.all([
    customerId ? prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, name: true, email: true, phone: true, city: true, risk: true, credit: true, referral: true },
    }) : null,
    prisma.cartItem.aggregate({ where: { ownerId }, _sum: { quantity: true } }),
    prisma.wishlistItem.findMany({ where: { ownerId }, select: { productId: true }, orderBy: { createdAt: "desc" } }),
    prisma.follow.findMany({ where: { ownerId }, select: { artistId: true } }),
    prisma.recentView.findMany({ where: { ownerId }, select: { productId: true }, orderBy: { at: "desc" }, take: 8 }),
    prisma.searchHistory.findMany({ where: { ownerId }, select: { query: true }, orderBy: { createdAt: "desc" }, take: 40 }),
  ]);
  const ids = recent.map((item) => item.productId);
  const [config, products] = ids.length ? await Promise.all([
    loadConfig(),
    prisma.product.findMany({ where: { ...visibleProducts, id: { in: ids } }, select: cardSelect }),
  ]) : [null, []];
  const soldOut = await soldOutProductIds(products.map((item) => item.id));
  // Products that live in Shopify are listed by their Shopify id until someone saves or buys them, so the heart
  // must also match that id once the wish is stored under our own.
  const wishIds = wishlist.map((item) => item.productId);
  const bridged = wishIds.length ? await prisma.product.findMany({ where: { id: { in: wishIds }, shopifyProductId: { not: null } }, select: { shopifyProductId: true } }) : [];
  return {
    customer, cartCount: cart._sum.quantity ?? 0,
    wishlist: [...wishIds, ...bridged.flatMap((item) => (item.shopifyProductId ? [item.shopifyProductId] : []))],
    follows: follows.map((item) => item.artistId),
    recent: config ? ids.flatMap((id) => {
      const product = products.find((item) => item.id === id);
      return product ? [soldOut.has(product.id) ? { ...card(config, product), stock: 0 } : card(config, product)] : [];
    }) : [],
    recentSearches: [...new Set(searches.map((item) => item.query))].slice(0, 6),
  };
}
