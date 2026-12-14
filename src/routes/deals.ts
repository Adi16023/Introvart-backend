import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/db";
import { notFound, param, parse, uid } from "../lib/http";
import { actorLabel, needAdmin, staffGate } from "../lib/identity";
import { audit } from "../services/audit";
import { canonicalMediaUrl } from "../lib/storage";
import { dealStatus } from "../services/deals";
import { invalidateStorefrontHome } from "../services/storefront";

export const dealsRouter = Router();
dealsRouter.use(staffGate, needAdmin("promotions"));

const href = z.string().trim().max(500)
  .refine((value) => value === "" || /^\/(?!\/)/.test(value) || /^https:\/\//i.test(value), "Use a path such as /shop or an https:// link");

const dealBody = z.object({
  title: z.string().trim().min(2).max(80),
  subtitle: z.string().trim().max(200).default(""),
  badge: z.string().trim().max(30).default(""),
  image: z.string().trim().max(2000).default(""),
  href: href.default(""),
  kind: z.enum(["deal", "sale", "event"]).default("deal"),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  active: z.boolean().default(true),
  showOnHomepage: z.boolean().default(false),
  showInAnnouncement: z.boolean().default(false),
  showAsPopup: z.boolean().default(false),
  announcementText: z.string().trim().max(160).default(""),
}).superRefine((value, ctx) => {
  if (value.endsAt <= value.startsAt) ctx.addIssue({ code: "custom", path: ["endsAt"], message: "The end must be after the start" });
  if (value.showAsPopup && !value.image) ctx.addIssue({ code: "custom", path: ["image"], message: "A popup needs an image" });
});

function present(deal: Awaited<ReturnType<typeof prisma.deal.findFirstOrThrow>>) {
  return { ...deal, image: deal.image ? canonicalMediaUrl(deal.image) : "", status: dealStatus(deal) };
}

dealsRouter.get("/", async (_req, res) => {
  const deals = await prisma.deal.findMany({ orderBy: { startsAt: "desc" } });
  res.json(deals.map(present));
});

dealsRouter.post("/", async (req, res) => {
  const body = parse(dealBody, req.body);
  const deal = await prisma.deal.create({ data: { id: uid("DL"), ...body } });
  await audit(prisma, actorLabel(req), `Created deal ${deal.title}`);
  invalidateStorefrontHome();
  res.status(201).json(present(deal));
});

dealsRouter.patch("/:id", async (req, res) => {
  const id = param(req, "id");
  if (!(await prisma.deal.findUnique({ where: { id } }))) throw notFound("Deal not found");
  const body = parse(dealBody, req.body);
  const deal = await prisma.deal.update({ where: { id }, data: body });
  await audit(prisma, actorLabel(req), `Updated deal ${deal.title}`);
  invalidateStorefrontHome();
  res.json(present(deal));
});

dealsRouter.delete("/:id", async (req, res) => {
  const id = param(req, "id");
  const deal = await prisma.deal.findUnique({ where: { id } });
  if (!deal) throw notFound("Deal not found");
  await prisma.deal.delete({ where: { id } });
  await audit(prisma, actorLabel(req), `Deleted deal ${deal.title}`);
  invalidateStorefrontHome();
  res.status(204).end();
});

