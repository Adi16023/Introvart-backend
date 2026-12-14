import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/db";
import { badRequest, conflict, forbidden, notFound, param, parse, uid } from "../lib/http";
import { needCreator, staffGate } from "../lib/identity";
import { canonicalMediaUrl } from "../lib/storage";
import { phaseOf } from "../services/contests";
import { notificationsFor } from "../services/notifications";

export const creatorContestsRouter = Router();
creatorContestsRouter.use(staffGate, needCreator);

type Eligibility = { eligible: boolean; reason: string };

async function eligibility(artistId: string, contest: { requireKyc: boolean; minApprovedWorks: number }): Promise<Eligibility> {
  const artist = await prisma.artist.findUnique({ where: { id: artistId }, select: { kyc: true } });
  if (contest.requireKyc && artist?.kyc !== "verified") return { eligible: false, reason: "Your KYC must be verified to enter." };
  if (contest.minApprovedWorks > 0) {
    const approved = await prisma.product.count({ where: { artistId, status: "approved" } });
    if (approved < contest.minApprovedWorks) return { eligible: false, reason: `You need at least ${contest.minApprovedWorks} approved works (you have ${approved}).` };
  }
  return { eligible: true, reason: "" };
}

const publicContest = <T extends { bannerImage: string; status: string; opensAt: Date; closesAt: Date }>(contest: T) =>
  ({ ...contest, bannerImage: contest.bannerImage ? canonicalMediaUrl(contest.bannerImage) : "", phase: phaseOf(contest) });

creatorContestsRouter.get("/", async (req, res) => {
  const artistId = req.creatorId!;
  const contests = await prisma.contest.findMany({
    where: { status: { in: ["published", "completed"] } },
    orderBy: { closesAt: "desc" },
    include: { prizes: { orderBy: { rank: "asc" } }, entries: { where: { artistId }, select: { id: true, status: true, rank: true } } },
  });
  const rows = await Promise.all(contests.map(async ({ entries, termsText: _terms, ...contest }) => ({
    ...publicContest(contest),
    myEntries: entries,
    ...(await eligibility(artistId, contest)),
  })));
  res.json(rows);
});

creatorContestsRouter.get("/:id", async (req, res) => {
  const artistId = req.creatorId!;
  const contest = await prisma.contest.findFirst({
    where: { id: param(req, "id"), status: { in: ["published", "completed"] } },
    include: { prizes: { orderBy: { rank: "asc" } }, entries: { where: { artistId }, orderBy: { createdAt: "desc" } } },
  });
  if (!contest) throw notFound("Contest not found");
  const { entries, ...rest } = contest;
  const winners = contest.status === "completed"
    ? await prisma.contestEntry.findMany({ where: { contestId: contest.id, status: "winner" }, orderBy: { rank: "asc" }, include: { artist: { select: { name: true, slug: true } } } })
    : [];
  res.json({
    ...publicContest(rest),
    myEntries: entries.map((entry) => ({ ...entry, image: entry.image ? canonicalMediaUrl(entry.image) : "" })),
    winners: winners.map((entry) => ({ rank: entry.rank, title: entry.title, image: entry.image ? canonicalMediaUrl(entry.image) : "", artist: entry.artist })),
    ...(await eligibility(artistId, contest)),
  });
});

const entryBody = z.object({
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).default(""),
  image: z.string().trim().min(1, "Add an image of your work").max(2000),
  productId: z.string().trim().max(80).nullish(),
  acceptTerms: z.literal(true, { message: "Accept the terms and conditions to enter" }),
});

creatorContestsRouter.post("/:id/entries", async (req, res) => {
  const artistId = req.creatorId!;
  const contest = await prisma.contest.findFirst({ where: { id: param(req, "id"), status: "published" } });
  if (!contest) throw notFound("Contest not found");
  if (phaseOf(contest) !== "open") throw conflict("Entries are not open for this contest");
  const body = parse(entryBody, req.body);
  const check = await eligibility(artistId, contest);
  if (!check.eligible) throw forbidden(check.reason);
  const count = await prisma.contestEntry.count({ where: { contestId: contest.id, artistId, status: { notIn: ["rejected", "disqualified"] } } });
  if (count >= contest.maxEntries) throw conflict(`You can enter this contest ${contest.maxEntries === 1 ? "once" : `${contest.maxEntries} times`}`);
  if (body.productId && !(await prisma.product.findFirst({ where: { id: body.productId, artistId, status: "approved" } }))) throw badRequest("Pick one of your approved works");
  const entry = await prisma.contestEntry.create({
    data: {
      id: uid("CE"), contestId: contest.id, artistId, title: body.title, description: body.description, image: body.image, productId: body.productId ?? null,
      termsVersion: contest.termsVersion, status: contest.entryFee > 0 ? "awaiting_payment" : "submitted",
    },
  });
  res.status(201).json({ ...entry, image: canonicalMediaUrl(entry.image) });
});

creatorContestsRouter.delete("/:id/entries/:entryId", async (req, res) => {
  const entry = await prisma.contestEntry.findFirst({ where: { id: param(req, "entryId"), contestId: param(req, "id"), artistId: req.creatorId! }, include: { contest: true } });
  if (!entry) throw notFound("Entry not found");
  if (phaseOf(entry.contest) !== "open") throw conflict("Entries can only be withdrawn while the contest is open");
  if (entry.feePaid) throw conflict("This entry's fee has been paid. Contact support to withdraw it.");
  await prisma.contestEntry.delete({ where: { id: entry.id } });
  res.status(204).end();
});

// ───────── notifications ─────────

export const creatorNotificationsRouter = Router();
creatorNotificationsRouter.use(staffGate, needCreator);

creatorNotificationsRouter.get("/", async (req, res) => {
  res.json(await notificationsFor(req.creatorId!));
});

creatorNotificationsRouter.post("/read", async (req, res) => {
  const { ids } = parse(z.object({ ids: z.array(z.string()).max(100).optional() }), req.body ?? {});
  await prisma.artistNotification.updateMany({
    where: { artistId: req.creatorId!, readAt: null, ...(ids?.length ? { id: { in: ids } } : {}) },
    data: { readAt: new Date() },
  });
  res.json(await notificationsFor(req.creatorId!));
});
