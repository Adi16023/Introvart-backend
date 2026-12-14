import { prisma } from "../lib/db";
import { creatorShare, ledgerFor } from "./earnings";

const DAY = 86_400_000;
const COUNTED_OUT = ["cancelled", "pending_payment"];
const RETURNED = ["refunded", "return_requested"];

const dayKey = (date: Date) => date.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const round = (value: number) => Math.round(value * 100) / 100;

type Totals = { revenue: number; units: number; orders: number; returned: number; earned: number };

/** Sales numbers for one artist, or for the whole shop when no artist is given. */
export async function salesMetrics(options: { artistId?: string; days: number }) {
  const days = Math.min(365, Math.max(1, Math.round(options.days)));
  const now = new Date();
  const from = new Date(now.getTime() - days * DAY);
  const previousFrom = new Date(from.getTime() - days * DAY);

  const items = await prisma.orderItem.findMany({
    where: {
      ...(options.artistId ? { creatorId: options.artistId } : { creatorId: { not: null } }),
      status: { notIn: COUNTED_OUT },
      order: { createdAt: { gte: previousFrom }, paymentStatus: { in: ["paid", "cod", "refunded"] } },
    },
    select: {
      orderId: true, productId: true, title: true, image: true, quantity: true, unitPrice: true, discount: true, status: true,
      fulfilment: true, creatorId: true, order: { select: { createdAt: true } },
    },
    take: 50_000,
  });
  const artists = await prisma.artist.findMany({
    where: options.artistId ? { id: options.artistId } : { id: { in: [...new Set(items.flatMap((item) => item.creatorId ? [item.creatorId] : []))] } },
    select: { id: true, name: true, royaltyRate: true, commissionRate: true },
  });
  const rates = new Map(artists.map((artist) => [artist.id, artist]));

  const empty = (): Totals => ({ revenue: 0, units: 0, orders: 0, returned: 0, earned: 0 });
  const current = empty();
  const previous = empty();
  const orderSets = { current: new Set<string>(), previous: new Set<string>() };
  const daily = new Map<string, { revenue: number; units: number }>();
  for (let index = days - 1; index >= 0; index -= 1) daily.set(dayKey(new Date(now.getTime() - index * DAY)), { revenue: 0, units: 0 });
  const works = new Map<string, { productId: string | null; title: string; image: string; units: number; revenue: number }>();
  const byArtist = new Map<string, { artistId: string; name: string; revenue: number; units: number; orders: Set<string> }>();

  for (const item of items) {
    const isCurrent = item.order.createdAt >= from;
    const bucket = isCurrent ? current : previous;
    const set = isCurrent ? orderSets.current : orderSets.previous;
    if (RETURNED.includes(item.status)) { bucket.returned += 1; continue; }
    const net = Math.max(0, item.unitPrice * item.quantity - item.discount);
    bucket.revenue += net;
    bucket.units += item.quantity;
    set.add(item.orderId);
    const artist = item.creatorId ? rates.get(item.creatorId) : undefined;
    if (artist) bucket.earned += creatorShare(item, artist);
    if (!isCurrent) continue;

    const slot = daily.get(dayKey(item.order.createdAt));
    if (slot) { slot.revenue += net; slot.units += item.quantity; }
    const key = item.productId ?? item.title;
    const work = works.get(key) ?? { productId: item.productId, title: item.title, image: item.image, units: 0, revenue: 0 };
    work.units += item.quantity;
    work.revenue += net;
    works.set(key, work);
    if (item.creatorId) {
      const row = byArtist.get(item.creatorId) ?? { artistId: item.creatorId, name: artist?.name ?? "Artist", revenue: 0, units: 0, orders: new Set<string>() };
      row.revenue += net; row.units += item.quantity; row.orders.add(item.orderId);
      byArtist.set(item.creatorId, row);
    }
  }
  current.orders = orderSets.current.size;
  previous.orders = orderSets.previous.size;

  const fix = (totals: Totals) => ({ ...totals, revenue: round(totals.revenue), earned: round(totals.earned) });
  const result = {
    range: { days, from: from.toISOString(), to: now.toISOString() },
    totals: fix(current),
    previous: fix(previous),
    daily: [...daily.entries()].map(([date, value]) => ({ date, revenue: round(value.revenue), units: value.units })),
    topWorks: [...works.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 5).map((work) => ({ ...work, revenue: round(work.revenue) })),
  };
  if (options.artistId) {
    const ledger = await ledgerFor(options.artistId);
    return { ...result, money: ledger?.totals ?? null };
  }
  return {
    ...result,
    artists: [...byArtist.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 10).map(({ orders, ...row }) => ({ ...row, revenue: round(row.revenue), orders: orders.size })),
  };
}
