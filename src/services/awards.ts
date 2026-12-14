import { prisma } from "../lib/db";
import { uid } from "../lib/http";

export const AWARD_METRICS = ["units_sold", "revenue", "approved_works", "reviews", "avg_rating"] as const;
export type AwardMetric = (typeof AWARD_METRICS)[number];

type RuleAward = { id: string; name: string; metric: string | null; threshold: number | null; periodDays: number | null };

/** Value of one metric for every artist, keyed by artist id. */
async function metricByArtist(metric: AwardMetric, periodDays: number | null): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const add = (id: string, value: number) => out.set(id, (out.get(id) ?? 0) + value);

  if (metric === "units_sold" || metric === "revenue") {
    const since = periodDays ? new Date(Date.now() - periodDays * 86_400_000) : null;
    const items = await prisma.orderItem.findMany({
      where: {
        creatorId: { not: null },
        status: { notIn: ["cancelled", "pending_payment", "refunded"] },
        ...(since ? { order: { createdAt: { gte: since } } } : {}),
      },
      select: { creatorId: true, quantity: true, unitPrice: true },
    });
    for (const item of items) add(item.creatorId!, metric === "units_sold" ? item.quantity : item.quantity * item.unitPrice);
    return out;
  }

  if (metric === "approved_works") {
    const rows = await prisma.product.groupBy({ by: ["artistId"], where: { status: "approved" }, _count: { _all: true } });
    for (const row of rows) add(row.artistId, row._count._all);
    return out;
  }

  const products = await prisma.product.findMany({
    where: { status: "approved", reviewCount: { gt: 0 } },
    select: { artistId: true, rating: true, reviewCount: true },
  });
  if (metric === "reviews") {
    for (const product of products) add(product.artistId, product.reviewCount);
    return out;
  }
  // avg_rating: review-weighted average across the artist's approved works.
  const totals = new Map<string, { weighted: number; reviews: number }>();
  for (const product of products) {
    const entry = totals.get(product.artistId) ?? { weighted: 0, reviews: 0 };
    entry.weighted += product.rating * product.reviewCount;
    entry.reviews += product.reviewCount;
    totals.set(product.artistId, entry);
  }
  for (const [artistId, entry] of totals) out.set(artistId, entry.weighted / entry.reviews);
  return out;
}

/** Artists that meet an automatic award's rule right now. */
export async function qualifyingArtists(award: RuleAward) {
  if (!award.metric || award.threshold == null) return [];
  const values = await metricByArtist(award.metric as AwardMetric, award.periodDays);
  return [...values].filter(([, value]) => value >= award.threshold!).map(([artistId, value]) => ({ artistId, value }));
}

/**
 * Grants every active automatic award to the artists who now qualify.
 * An award an admin revoked stays revoked — the unique row remembers it.
 */
export async function evaluateAwards(awardId?: string) {
  const awards = await prisma.award.findMany({
    where: { mode: "automatic", active: true, ...(awardId ? { id: awardId } : {}) },
  });
  const suspended = new Set((await prisma.artist.findMany({ where: { suspended: true }, select: { id: true } })).map((artist) => artist.id));
  const results: { awardId: string; name: string; granted: number }[] = [];

  for (const award of awards) {
    const qualifying = (await qualifyingArtists(award)).filter(({ artistId }) => !suspended.has(artistId));
    const existing = new Set((await prisma.artistAward.findMany({ where: { awardId: award.id }, select: { artistId: true } })).map((row) => row.artistId));
    const fresh = qualifying.filter(({ artistId }) => !existing.has(artistId));
    if (fresh.length) {
      await prisma.artistAward.createMany({
        data: fresh.map(({ artistId, value }) => ({
          id: uid("AG"),
          awardId: award.id,
          artistId,
          source: "auto",
          note: `Qualified automatically (${Math.round(value * 100) / 100} ${award.metric?.replaceAll("_", " ")})`,
          awardedBy: "System",
        })),
        skipDuplicates: true,
      });
    }
    results.push({ awardId: award.id, name: award.name, granted: fresh.length });
  }
  return results;
}
