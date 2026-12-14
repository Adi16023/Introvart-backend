import { Router } from "express";
import { z } from "zod";
import { parse } from "../lib/http";
import { needAdmin, staffGate } from "../lib/identity";
import { salesMetrics } from "../services/sales-metrics";

export const adminSalesRouter = Router();
adminSalesRouter.use(staffGate, needAdmin("sales"));

adminSalesRouter.get("/", async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
  res.json(await salesMetrics({ days }));
});
