import { prisma } from "../lib/db";
import { uid } from "../lib/http";

export type NotificationItem = {
  id: string;
  source: "pending" | "event";
  kind: string;
  title: string;
  body: string;
  href: string;
  urgent: boolean;
  read: boolean;
  createdAt: string;
};

type Draft = { kind: string; title: string; body?: string; href?: string };

/** Saves an in-app notice for one artist. Never throws: a failed notice must not break the action that caused it. */
export async function notifyArtist(artistId: string, draft: Draft) {
  try {
    await prisma.artistNotification.create({
      data: { id: uid("NT"), artistId, kind: draft.kind, title: draft.title, body: draft.body ?? "", href: draft.href ?? "" },
    });
  } catch (error) {
    console.error("Could not save artist notification", error);
  }
}

export async function notifyArtists(artistIds: string[], draft: Draft) {
  if (!artistIds.length) return;
  try {
    await prisma.artistNotification.createMany({
      data: artistIds.map((artistId) => ({ id: uid("NT"), artistId, kind: draft.kind, title: draft.title, body: draft.body ?? "", href: draft.href ?? "" })),
    });
  } catch (error) {
    console.error("Could not save artist notifications", error);
  }
}

const STUDIO = "/artist/studio";
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Things that are waiting on the artist right now. They disappear on their own once resolved. */
export async function pendingItems(artistId: string): Promise<NotificationItem[]> {
  const now = new Date();
  const soon = new Date(now.getTime() + 3 * 86_400_000);
  const [artist, toAccept, toDispatch, quotes, flagged, closing, mine] = await Promise.all([
    prisma.artist.findUnique({ where: { id: artistId }, select: { kyc: true, pan: true, bank: true, accountHolder: true, verified: true } }),
    prisma.orderItem.count({ where: { creatorId: artistId, status: "confirmed", fulfilment: { in: ["original", "seller_fulfilled"] } } }),
    prisma.orderItem.count({ where: { creatorId: artistId, status: "accepted", fulfilment: { in: ["original", "seller_fulfilled"] } } }),
    prisma.commission.count({ where: { artistId, status: "requested" } }),
    prisma.product.findMany({ where: { artistId, status: { in: ["changes_required", "rejected"] } }, select: { id: true, title: true, status: true, moderatorNote: true, updatedAt: true }, take: 10 }),
    prisma.contest.findMany({ where: { status: "published", opensAt: { lte: now }, closesAt: { gt: now, lte: soon } }, select: { id: true, title: true, closesAt: true } }),
    prisma.contestEntry.findMany({ where: { artistId }, select: { contestId: true } }),
  ]);
  const entered = new Set(mine.map((entry) => entry.contestId));
  const items: NotificationItem[] = [];
  const add = (item: Omit<NotificationItem, "source" | "read" | "createdAt"> & { createdAt?: Date }) =>
    items.push({ ...item, source: "pending", read: false, createdAt: (item.createdAt ?? now).toISOString() });

  if (toAccept) add({ id: "pending:accept", kind: "order", urgent: true, title: `${plural(toAccept, "order")} waiting for you to accept`, body: "Accept them so the buyer knows you are on it.", href: `${STUDIO}/orders` });
  if (toDispatch) add({ id: "pending:dispatch", kind: "order", urgent: true, title: `${plural(toDispatch, "order")} ready to dispatch`, body: "Book the parcel and mark it as shipped.", href: `${STUDIO}/orders` });
  if (quotes) add({ id: "pending:quotes", kind: "commission", urgent: true, title: `${plural(quotes, "commission request")} need a quote`, body: "Buyers are waiting on your price.", href: `${STUDIO}/commissions` });
  for (const product of flagged) {
    add({
      id: `pending:product:${product.id}`, kind: "product", urgent: false,
      title: product.status === "rejected" ? `“${product.title}” was rejected` : `Changes needed on “${product.title}”`,
      body: product.moderatorNote ?? "", href: `${STUDIO}/products/${encodeURIComponent(product.id)}`, createdAt: product.updatedAt,
    });
  }
  if (artist) {
    if (!artist.pan || !artist.bank || !artist.accountHolder) add({ id: "pending:kyc", kind: "kyc", urgent: false, title: "Add your KYC and bank details", body: "Payouts stay on hold until they are verified.", href: `${STUDIO}/profile` });
    else if (artist.kyc === "expired") add({ id: "pending:kyc", kind: "kyc", urgent: true, title: "Your KYC has expired", body: "Resubmit your details to keep receiving payouts.", href: `${STUDIO}/profile` });
  }
  for (const contest of closing) {
    if (entered.has(contest.id)) continue;
    const days = Math.max(1, Math.ceil((contest.closesAt.getTime() - now.getTime()) / 86_400_000));
    add({ id: `pending:contest:${contest.id}`, kind: "contest", urgent: false, title: `“${contest.title}” closes in ${plural(days, "day")}`, body: "Enter before entries close.", href: `${STUDIO}/contests` });
  }
  return items;
}

export async function notificationsFor(artistId: string) {
  const [pending, events] = await Promise.all([
    pendingItems(artistId),
    prisma.artistNotification.findMany({ where: { artistId }, orderBy: { createdAt: "desc" }, take: 30 }),
  ]);
  const eventItems: NotificationItem[] = events.map((event) => ({
    id: event.id, source: "event", kind: event.kind, title: event.title, body: event.body, href: event.href,
    urgent: false, read: Boolean(event.readAt), createdAt: event.createdAt.toISOString(),
  }));
  const unread = pending.length + eventItems.filter((item) => !item.read).length;
  return { unread, pending: pending.length, items: [...pending, ...eventItems] };
}
