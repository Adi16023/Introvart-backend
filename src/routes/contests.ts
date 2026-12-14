import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/db";
import { badRequest, conflict, notFound, param, parse, slugify, uid } from "../lib/http";
import { actorLabel, needAdmin, staffGate } from "../lib/identity";
import { canonicalMediaUrl } from "../lib/storage";
import { audit } from "../services/audit";
import { phaseOf } from "../services/contests";
import { notifyArtist, notifyArtists } from "../services/notifications";

export const contestsRouter = Router();
contestsRouter.use(staffGate, needAdmin("contests"));

const prizeBody = z.object({
  rank: z.coerce.number().int().min(1).max(20),
  title: z.string().trim().min(1).max(80),
  kind: z.enum(["cash", "credit", "boost", "badge", "other"]).default("cash"),
  value: z.coerce.number().int().min(0).max(10_000_000).default(0),
  description: z.string().trim().max(300).default(""),
  awardId: z.string().trim().max(60).nullish(),
});

const contestBody = z.object({
  title: z.string().trim().min(3).max(100),
  summary: z.string().trim().max(240).default(""),
  description: z.string().trim().max(8000).default(""),
  bannerImage: z.string().trim().max(2000).default(""),
  opensAt: z.coerce.date(),
  closesAt: z.coerce.date(),
  resultsAt: z.coerce.date().nullish(),
  entryFee: z.coerce.number().int().min(0).max(100000).default(0),
  paymentNote: z.string().trim().max(500).default(""),
  maxEntries: z.coerce.number().int().min(1).max(20).default(1),
  requireKyc: z.boolean().default(true),
  minApprovedWorks: z.coerce.number().int().min(0).max(1000).default(0),
  termsText: z.string().trim().max(20000).default(""),
  prizes: z.array(prizeBody).max(20).default([]),
}).superRefine((value, ctx) => {
  if (value.closesAt <= value.opensAt) ctx.addIssue({ code: "custom", path: ["closesAt"], message: "Entries must close after they open" });
  if (value.resultsAt && value.resultsAt < value.closesAt) ctx.addIssue({ code: "custom", path: ["resultsAt"], message: "Results cannot be before entries close" });
  const ranks = value.prizes.map((prize) => prize.rank);
  if (new Set(ranks).size !== ranks.length) ctx.addIssue({ code: "custom", path: ["prizes"], message: "Each prize needs its own rank" });
  if (value.entryFee > 0 && !value.paymentNote.trim()) ctx.addIssue({ code: "custom", path: ["paymentNote"], message: "Say how artists should pay the entry fee" });
});

function present<T extends { bannerImage: string; status: string; opensAt: Date; closesAt: Date }>(contest: T) {
  return { ...contest, bannerImage: contest.bannerImage ? canonicalMediaUrl(contest.bannerImage) : "", phase: phaseOf(contest) };
}

async function uniqueSlug(title: string, ignoreId?: string) {
  const base = slugify(title) || "contest";
  let slug = base;
  for (let n = 2; ; n += 1) {
    const clash = await prisma.contest.findUnique({ where: { slug } });
    if (!clash || clash.id === ignoreId) return slug;
    slug = `${base}-${n}`;
  }
}

contestsRouter.get("/", async (_req, res) => {
  const contests = await prisma.contest.findMany({
    orderBy: { createdAt: "desc" },
    include: { prizes: { orderBy: { rank: "asc" } }, _count: { select: { entries: true } } },
  });
  const unreviewed = await prisma.contestEntry.groupBy({ by: ["contestId"], where: { OR: [{ status: "awaiting_payment" }, { score: null, status: "submitted" }] }, _count: { _all: true } });
  const waiting = new Map(unreviewed.map((row) => [row.contestId, row._count._all]));
  res.json(contests.map(({ _count, ...contest }) => ({ ...present(contest), entries: _count.entries, needsReview: waiting.get(contest.id) ?? 0 })));
});

contestsRouter.get("/:id", async (req, res) => {
  const contest = await prisma.contest.findUnique({
    where: { id: param(req, "id") },
    include: {
      prizes: { orderBy: { rank: "asc" } },
      entries: { orderBy: [{ rank: "asc" }, { score: "desc" }, { createdAt: "asc" }], include: { artist: { select: { id: true, name: true, slug: true, city: true, portrait: true, kyc: true } } } },
    },
  });
  if (!contest) throw notFound("Contest not found");
  res.json({ ...present(contest), entries: contest.entries.map((entry) => ({ ...entry, image: entry.image ? canonicalMediaUrl(entry.image) : "" })) });
});

contestsRouter.post("/", async (req, res) => {
  const { prizes, ...body } = parse(contestBody, req.body);
  const contest = await prisma.contest.create({
    data: { id: uid("CT"), slug: await uniqueSlug(body.title), ...body, prizes: { create: prizes.map((prize) => ({ id: uid("CP"), ...prize, awardId: prize.awardId || null })) } },
    include: { prizes: true },
  });
  await audit(prisma, actorLabel(req), `Created contest ${contest.title}`);
  res.status(201).json(present(contest));
});

contestsRouter.patch("/:id", async (req, res) => {
  const id = param(req, "id");
  const existing = await prisma.contest.findUnique({ where: { id } });
  if (!existing) throw notFound("Contest not found");
  if (["completed", "cancelled"].includes(existing.status)) throw conflict("This contest is finished and can no longer be edited");
  const { prizes, ...body } = parse(contestBody, req.body);
  const termsChanged = body.termsText !== existing.termsText;
  const contest = await prisma.$transaction(async (tx) => {
    await tx.contestPrize.deleteMany({ where: { contestId: id } });
    return tx.contest.update({
      where: { id },
      data: {
        ...body,
        slug: body.title !== existing.title ? await uniqueSlug(body.title, id) : existing.slug,
        termsVersion: termsChanged ? existing.termsVersion + 1 : existing.termsVersion,
        prizes: { create: prizes.map((prize) => ({ id: uid("CP"), ...prize, awardId: prize.awardId || null })) },
      },
      include: { prizes: true },
    });
  });
  await audit(prisma, actorLabel(req), `Updated contest ${contest.title}`);
  res.json(present(contest));
});

contestsRouter.delete("/:id", async (req, res) => {
  const id = param(req, "id");
  const contest = await prisma.contest.findUnique({ where: { id }, include: { _count: { select: { entries: true } } } });
  if (!contest) throw notFound("Contest not found");
  if (contest.status !== "draft" && contest._count.entries) throw conflict("This contest has entries. Cancel it instead of deleting it.");
  await prisma.contest.delete({ where: { id } });
  await audit(prisma, actorLabel(req), `Deleted contest ${contest.title}`);
  res.status(204).end();
});

contestsRouter.post("/:id/publish", async (req, res) => {
  const id = param(req, "id");
  const contest = await prisma.contest.findUnique({ where: { id }, include: { prizes: true } });
  if (!contest) throw notFound("Contest not found");
  if (contest.status !== "draft") throw conflict("This contest is already published");
  if (!contest.termsText.trim()) throw badRequest("Add the terms and conditions before publishing");
  if (!contest.prizes.length) throw badRequest("Add at least one prize before publishing");
  if (contest.closesAt <= new Date()) throw badRequest("The closing date is in the past");
  const updated = await prisma.contest.update({ where: { id }, data: { status: "published" } });
  const artists = await prisma.artist.findMany({ where: { suspended: false }, select: { id: true } });
  await notifyArtists(artists.map((artist) => artist.id), {
    kind: "contest", title: `New contest: ${contest.title}`,
    body: contest.summary || "Enter your work for a chance to win.", href: "/artist/studio/contests",
  });
  await audit(prisma, actorLabel(req), `Published contest ${contest.title}`);
  res.json(present(updated));
});

contestsRouter.post("/:id/cancel", async (req, res) => {
  const id = param(req, "id");
  const contest = await prisma.contest.findUnique({ where: { id } });
  if (!contest) throw notFound("Contest not found");
  if (["completed", "cancelled"].includes(contest.status)) throw conflict("This contest is already finished");
  const updated = await prisma.contest.update({ where: { id }, data: { status: "cancelled" } });
  const entrants = await prisma.contestEntry.findMany({ where: { contestId: id }, select: { artistId: true }, distinct: ["artistId"] });
  await notifyArtists(entrants.map((entry) => entry.artistId), { kind: "contest", title: `“${contest.title}” was cancelled`, body: "We are sorry. Any entry fee you paid will be refunded.", href: "/artist/studio/contests" });
  await audit(prisma, actorLabel(req), `Cancelled contest ${contest.title}`);
  res.json(present(updated));
});

const entryPatch = z.object({
  status: z.enum(["awaiting_payment", "submitted", "rejected", "disqualified"]).optional(),
  score: z.coerce.number().min(0).max(100).nullish(),
  judgeNote: z.string().trim().max(500).optional(),
  rank: z.coerce.number().int().min(1).max(20).nullish(),
  feePaid: z.boolean().optional(),
  prizeStatus: z.enum(["none", "pending", "paid"]).optional(),
});

contestsRouter.patch("/:id/entries/:entryId", async (req, res) => {
  const contestId = param(req, "id");
  const entry = await prisma.contestEntry.findFirst({ where: { id: param(req, "entryId"), contestId }, include: { contest: { include: { prizes: true } } } });
  if (!entry) throw notFound("Entry not found");
  const body = parse(entryPatch, req.body);
  const data: Record<string, unknown> = {};
  if (body.score !== undefined) data.score = body.score;
  if (body.judgeNote !== undefined) data.judgeNote = body.judgeNote;
  if (body.prizeStatus !== undefined) data.prizeStatus = body.prizeStatus;
  if (body.rank !== undefined) {
    if (body.rank !== null) {
      if (!entry.contest.prizes.some((prize) => prize.rank === body.rank)) throw badRequest(`There is no prize for rank ${body.rank}`);
      const taken = await prisma.contestEntry.findFirst({ where: { contestId, rank: body.rank, id: { not: entry.id } } });
      if (taken) throw conflict(`Rank ${body.rank} is already given to another entry`);
    }
    data.rank = body.rank;
  }
  let notice: { title: string; body: string } | null = null;
  if (body.feePaid !== undefined) {
    data.feePaid = body.feePaid;
    if (body.feePaid && entry.status === "awaiting_payment") {
      data.status = "submitted";
      notice = { title: "Entry fee received", body: `Your entry “${entry.title}” is now in.` };
    }
  }
  if (body.status && body.status !== entry.status) {
    data.status = body.status;
    if (body.status === "rejected" || body.status === "disqualified") {
      data.rank = null;
      notice = { title: `Your entry “${entry.title}” was ${body.status}`, body: body.judgeNote ?? entry.judgeNote };
    }
  }
  const updated = await prisma.contestEntry.update({ where: { id: entry.id }, data });
  if (notice) await notifyArtist(entry.artistId, { kind: "contest", href: "/artist/studio/contests", ...notice });
  res.json(updated);
});

contestsRouter.post("/:id/announce", async (req, res) => {
  const id = param(req, "id");
  const contest = await prisma.contest.findUnique({ where: { id }, include: { prizes: true, entries: true } });
  if (!contest) throw notFound("Contest not found");
  if (contest.status !== "published") throw conflict("Only a published contest can announce winners");
  if (contest.closesAt > new Date()) throw conflict("Entries are still open. Announce winners after the closing date.");
  const winners = contest.entries.filter((entry) => entry.rank !== null && ["submitted", "winner"].includes(entry.status));
  if (!winners.length) throw badRequest("Give at least one entry a rank first");
  const prizeByRank = new Map(contest.prizes.map((prize) => [prize.rank, prize]));

  await prisma.$transaction(async (tx) => {
    for (const entry of winners) {
      const prize = prizeByRank.get(entry.rank!);
      await tx.contestEntry.update({ where: { id: entry.id }, data: { status: "winner", prizeStatus: prize && prize.kind !== "badge" ? "pending" : "none" } });
      if (prize?.awardId && await tx.award.findUnique({ where: { id: prize.awardId } })) {
        await tx.artistAward.upsert({
          where: { awardId_artistId: { awardId: prize.awardId, artistId: entry.artistId } },
          update: { revokedAt: null, source: "manual", note: `Won ${contest.title}`, awardedBy: actorLabel(req), awardedAt: new Date() },
          create: { id: uid("AG"), awardId: prize.awardId, artistId: entry.artistId, source: "manual", note: `Won ${contest.title}`, awardedBy: actorLabel(req) },
        });
      }
    }
    await tx.contest.update({ where: { id }, data: { status: "completed", resultsAt: new Date() } });
  });

  for (const entry of winners) {
    const prize = prizeByRank.get(entry.rank!);
    await notifyArtist(entry.artistId, { kind: "contest", title: `You won ${prize?.title ?? "a prize"} in ${contest.title}!`, body: "Congratulations. We will be in touch about your prize.", href: "/artist/studio/contests" });
  }
  const winnerArtists = new Set(winners.map((entry) => entry.artistId));
  const others = [...new Set(contest.entries.filter((entry) => !["rejected", "disqualified"].includes(entry.status)).map((entry) => entry.artistId))].filter((artistId) => !winnerArtists.has(artistId));
  await notifyArtists(others, { kind: "contest", title: `Results are in for ${contest.title}`, body: "Thank you for entering. See who won.", href: "/artist/studio/contests" });
  await audit(prisma, actorLabel(req), `Announced winners of ${contest.title}`);
  res.json({ winners: winners.length });
});
