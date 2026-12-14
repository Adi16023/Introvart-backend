import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/db";
import { badRequest } from "../lib/http";
import { needCreator, staffGate } from "../lib/identity";
import { parse } from "../lib/http";
import { audit } from "../services/audit";
import { applySale, endSales, MAX_SALE_PRODUCTS } from "../services/product-sales";

export const creatorDiscountsRouter = Router();
creatorDiscountsRouter.use(staffGate, needCreator);

creatorDiscountsRouter.get("/", async (req, res) => {
  const sales = await prisma.productSale.findMany({ where: { artistId: req.creatorId!, status: "active" } });
  res.json(sales.map((sale) => ({ productId: sale.productId, percent: sale.percent, endsAt: sale.endsAt, startsAt: sale.startsAt })));
});

const ids = z.array(z.string().min(1)).min(1, "Select at least one work").max(MAX_SALE_PRODUCTS, `You can select up to ${MAX_SALE_PRODUCTS} works at once`);

creatorDiscountsRouter.post("/", async (req, res) => {
  const body = parse(z.object({
    productIds: ids,
    percent: z.coerce.number().int().min(1, "Choose at least 1%").max(90, "The most you can take off is 90%"),
    endsAt: z.coerce.date().nullish(),
  }), req.body);
  const endsAt = body.endsAt ?? null;
  if (endsAt && endsAt.getTime() <= Date.now() + 60_000) throw badRequest("Choose an end time in the future");
  const results = await applySale(req.creatorId!, [...new Set(body.productIds)], body.percent, endsAt);
  const ok = results.filter((result) => result.ok).length;
  if (ok) await audit(prisma, `Artist ${req.creatorId}`, `Put ${body.percent}% off ${ok} work${ok === 1 ? "" : "s"}`);
  res.json({ results, applied: ok });
});

creatorDiscountsRouter.post("/remove", async (req, res) => {
  const body = parse(z.object({ productIds: ids }), req.body);
  const sales = await prisma.productSale.findMany({ where: { artistId: req.creatorId!, productId: { in: body.productIds }, status: "active" }, select: { id: true } });
  const results = await endSales(sales.map((sale) => sale.id));
  const ok = results.filter((result) => result.ok).length;
  if (ok) await audit(prisma, `Artist ${req.creatorId}`, `Removed the discount from ${ok} work${ok === 1 ? "" : "s"}`);
  res.json({ results, removed: ok });
});
