import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/db";
import { conflict, notFound, param, parse, uid } from "../lib/http";
import { actorLabel, needAdmin, staffGate } from "../lib/identity";
import { audit } from "../services/audit";
import { AWARD_METRICS, evaluateAwards } from "../services/awards";

export const awardsRouter = Router();
awardsRouter.use(staffGate, needAdmin("awards"));

const awardBody = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).default(""),
  icon: z.string().trim().min(1).max(500).refine((value) => !/^https?:\/\//i.test(value) || /^https?:\/\/\S+$/i.test(value), "Badge image URL looks wrong").default("🏆"),
  mode: z.enum(["manual", "automatic"]),
  metric: z.enum(AWARD_METRICS).nullish(),
  threshold: z.coerce.number().min(0).nullish(),
  periodDays: z.coerce.number().int().min(1).max(3650).nullish(),
  active: z.boolean().default(true),
}).superRefine((value, ctx) => {
  if (value.mode !== "automatic") return;
  if (!value.metric) ctx.addIssue({ code: "custom", path: ["metric"], message: "Choose what the award is based on" });
  if (value.threshold == null) ctx.addIssue({ code: "custom", path: ["threshold"], message: "Set the target to reach" });
});

function rule(body: z.infer<typeof awardBody>) {
  const auto = body.mode === "automatic";
  const timed = auto && (body.metric === "units_sold" || body.metric === "revenue");
  return { metric: auto ? body.metric ?? null : null, threshold: auto ? body.threshold ?? null : null, periodDays: timed ? body.periodDays ?? null : null };
}

awardsRouter.get("/", async (_req, res) => {
  const [awards, counts] = await Promise.all([
    prisma.award.findMany({ orderBy: { createdAt: "desc" } }),
    prisma.artistAward.groupBy({ by: ["awardId"], where: { revokedAt: null }, _count: { _all: true } }),
  ]);
  const byAward = new Map(counts.map((row) => [row.awardId, row._count._all]));
  res.json(awards.map((award) => ({ ...award, recipients: byAward.get(award.id) ?? 0 })));
});

awardsRouter.post("/", async (req, res) => {
  const body = parse(awardBody, req.body);
  const award = await prisma.award.create({
    data: { id: uid("AWD"), name: body.name, description: body.description, icon: body.icon, mode: body.mode, active: body.active, ...rule(body) },
  });
  await audit(prisma, actorLabel(req), `Created award ${award.name}`);
  const granted = award.mode === "automatic" && award.active ? (await evaluateAwards(award.id))[0]?.granted ?? 0 : 0;
  res.status(201).json({ ...award, recipients: granted, granted });
});

awardsRouter.patch("/:id", async (req, res) => {
  const id = param(req, "id");
  if (!(await prisma.award.findUnique({ where: { id } }))) throw notFound("Award not found");
  const body = parse(awardBody, req.body);
  const award = await prisma.award.update({
    where: { id },
    data: { name: body.name, description: body.description, icon: body.icon, mode: body.mode, active: body.active, ...rule(body) },
  });
  await audit(prisma, actorLabel(req), `Updated award ${award.name}`);
  const granted = award.mode === "automatic" && award.active ? (await evaluateAwards(award.id))[0]?.granted ?? 0 : 0;
  res.json({ ...award, granted });
});

awardsRouter.delete("/:id", async (req, res) => {
  const id = param(req, "id");
  const award = await prisma.award.findUnique({ where: { id } });
  if (!award) throw notFound("Award not found");
  await prisma.award.delete({ where: { id } });
  await audit(prisma, actorLabel(req), `Deleted award ${award.name}`);
  res.status(204).end();
});

awardsRouter.post("/evaluate", async (req, res) => {
  const results = await evaluateAwards();
  await audit(prisma, actorLabel(req), `Ran automatic awards (${results.reduce((sum, row) => sum + row.granted, 0)} granted)`);
  res.json({ results, granted: results.reduce((sum, row) => sum + row.granted, 0) });
});

awardsRouter.get("/by-artist/:artistId", async (req, res) => {
  const rows = await prisma.artistAward.findMany({
    where: { artistId: param(req, "artistId"), revokedAt: null },
    include: { award: true },
    orderBy: { awardedAt: "desc" },
  });
  res.json(rows.map((row) => ({ id: row.id, awardId: row.awardId, name: row.award.name, icon: row.award.icon, description: row.award.description, source: row.source, note: row.note, awardedAt: row.awardedAt })));
});

awardsRouter.get("/:id/grants", async (req, res) => {
  const rows = await prisma.artistAward.findMany({
    where: { awardId: param(req, "id"), revokedAt: null },
    include: { artist: { select: { id: true, name: true, slug: true, city: true, portrait: true } } },
    orderBy: { awardedAt: "desc" },
  });
  res.json(rows.map((row) => ({ id: row.id, artist: row.artist, source: row.source, note: row.note, awardedBy: row.awardedBy, awardedAt: row.awardedAt })));
});

awardsRouter.post("/:id/grants", async (req, res) => {
  const id = param(req, "id");
  const award = await prisma.award.findUnique({ where: { id } });
  if (!award) throw notFound("Award not found");
  const { artistIds, note } = parse(z.object({ artistIds: z.array(z.string()).min(1).max(100), note: z.string().trim().max(200).default("") }), req.body);
  const artists = await prisma.artist.findMany({ where: { id: { in: artistIds } }, select: { id: true } });
  if (!artists.length) throw notFound("No matching artists");
  const actor = actorLabel(req);
  let granted = 0;
  for (const { id: artistId } of artists) {
    const existing = await prisma.artistAward.findUnique({ where: { awardId_artistId: { awardId: id, artistId } } });
    if (existing && !existing.revokedAt) continue;
    if (existing) {
      await prisma.artistAward.update({ where: { id: existing.id }, data: { revokedAt: null, source: "manual", note, awardedBy: actor, awardedAt: new Date() } });
    } else {
      await prisma.artistAward.create({ data: { id: uid("AG"), awardId: id, artistId, source: "manual", note, awardedBy: actor } });
    }
    granted += 1;
  }
  if (!granted) throw conflict("Those artists already have this award");
  await audit(prisma, actor, `Awarded ${award.name} to ${granted} artist${granted === 1 ? "" : "s"}`);
  res.status(201).json({ granted });
});

awardsRouter.delete("/:id/grants/:artistId", async (req, res) => {
  const awardId = param(req, "id");
  const artistId = param(req, "artistId");
  const row = await prisma.artistAward.findUnique({ where: { awardId_artistId: { awardId, artistId } }, include: { award: true, artist: true } });
  if (!row || row.revokedAt) throw notFound("This artist does not have that award");
  await prisma.artistAward.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
  await audit(prisma, actorLabel(req), `Revoked ${row.award.name} from ${row.artist.name}`);
  res.status(204).end();
});
