import type { Deal } from "@prisma/client";
import { prisma } from "../lib/db";
import { canonicalMediaUrl } from "../lib/storage";
import type { Announcement } from "./announcement";
import type { PromoPopup } from "./promoPopup";

export type DealStatus = "paused" | "scheduled" | "live" | "ended";

export function dealStatus(deal: Pick<Deal, "active" | "startsAt" | "endsAt">, now = new Date()): DealStatus {
  if (!deal.active) return "paused";
  if (deal.endsAt <= now) return "ended";
  if (deal.startsAt > now) return "scheduled";
  return "live";
}

/** Deals that are live right now, newest first. */
export function liveDeals(now = new Date()) {
  return prisma.deal.findMany({ where: { active: true, startsAt: { lte: now }, endsAt: { gt: now } }, orderBy: { startsAt: "desc" } });
}

/** A live deal's message goes first in the announcement bar, ahead of the regular messages. */
export async function applyDealsToAnnouncement(announcement: Announcement): Promise<Announcement> {
  const deals = (await liveDeals()).filter((deal) => deal.showInAnnouncement);
  if (!deals.length) return announcement;
  const messages = deals.map((deal) => ({
    id: `deal-${deal.id}`,
    text: (deal.announcementText.trim() || [deal.badge, deal.title].filter(Boolean).join(" · ")).slice(0, 160),
    href: deal.href,
    icon: (deal.kind === "sale" ? "percent" : "tag") as Announcement["messages"][number]["icon"],
  }));
  return { ...announcement, enabled: true, messages: [...messages, ...announcement.messages].slice(0, 10) };
}

/** A live deal marked as popup replaces the manual promo popup. The version changes whenever the deal is edited. */
export async function applyDealToPopup(popup: PromoPopup): Promise<PromoPopup> {
  const deal = (await liveDeals()).find((entry) => entry.showAsPopup && entry.image);
  if (!deal) return popup;
  return {
    ...popup,
    enabled: true,
    kind: "image",
    placement: "center",
    image: canonicalMediaUrl(deal.image),
    href: deal.href || "/shop",
    alt: deal.title,
    contentVersion: Math.max(1, Math.floor(deal.updatedAt.getTime() / 1000)),
  };
}

export async function homepageDeals() {
  const deals = (await liveDeals()).filter((deal) => deal.showOnHomepage);
  return deals.map((deal) => ({
    id: deal.id, title: deal.title, subtitle: deal.subtitle, badge: deal.badge, kind: deal.kind,
    image: deal.image ? canonicalMediaUrl(deal.image) : "", href: deal.href, endsAt: deal.endsAt.toISOString(),
  }));
}
