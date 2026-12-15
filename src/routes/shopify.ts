import { Router } from "express";
import { prisma } from "../lib/db";
import { env } from "../lib/env";
import { parse, unauthorized } from "../lib/http";
import { actorLabel, needAdmin, staffGate } from "../lib/identity";
import { audit } from "../services/audit";
import { shopifyConfigured, verifyShopifyWebhookHmac } from "../services/shopify/client";
import { ensureIntrovartMetafields } from "../services/shopify/metafields";
import { ingestShopifyOrder, type ShopifyOrderWebhook } from "../services/shopify/ingest-order";
import { publishProductToShopify } from "../services/shopify/publish-product";
import { monitorFacets, monitorProducts } from "../services/shopify/product-monitor";
import { applyBulkDiscount } from "../services/shopify/bulk-discount";
import { z } from "zod";

export const shopifyWebhookRouter = Router();
export const shopifyAdminRouter = Router();

shopifyWebhookRouter.post("/webhooks/shopify/orders", async (req, res) => {
  const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
  const hmac = String(req.header("x-shopify-hmac-sha256") ?? "");
  if (!raw || !verifyShopifyWebhookHmac(raw, hmac)) throw unauthorized("Invalid Shopify webhook signature");

  const topic = String(req.header("x-shopify-topic") ?? "");
  if (!/^orders\//.test(topic)) return void res.json({ ok: true, ignored: topic });

  const order = await ingestShopifyOrder(req.body as ShopifyOrderWebhook);
  res.json({ ok: true, orderId: order.id, shopifyOrderId: order.shopifyOrderId, items: order.items.length });
});

shopifyAdminRouter.use(staffGate);

shopifyAdminRouter.get("/shopify/status", needAdmin(""), (_req, res) => {
  res.json({
    configured: shopifyConfigured(),
    shopDomain: env.shopify.shopDomain || null,
    apiVersion: env.shopify.apiVersion,
    currency: env.shopify.currency,
    authMode: env.shopify.adminAccessToken
      ? "static_token"
      : env.shopify.clientId && env.shopify.clientSecret
        ? "client_credentials"
        : "none",
    storefrontConfigured: Boolean(env.shopify.storefrontAccessToken),
    webhookPath: "/api/v1/webhooks/shopify/orders",
  });
});

shopifyAdminRouter.get("/shopify/products", needAdmin("catalogue"), async (req, res) => {
  const filters = parse(z.object({
    q: z.string().trim().max(120).default(""),
    status: z.enum(["all", "active", "draft", "archived"]).default("all"),
    vendor: z.string().trim().max(120).default(""),
    productType: z.string().trim().max(120).default(""),
    collection: z.string().trim().max(30).default(""),
    stock: z.enum(["all", "in", "out"]).default("all"),
    sort: z.enum(["updated", "created", "title", "inventory"]).default("updated"),
    cursor: z.string().max(400).default(""),
    limit: z.coerce.number().int().min(5).max(100).default(50),
  }), req.query);
  res.json(await monitorProducts(filters));
});

shopifyAdminRouter.get("/shopify/products/facets", needAdmin("catalogue"), async (_req, res) => {
  res.json(await monitorFacets());
});

shopifyAdminRouter.post("/shopify/products/bulk-discount", needAdmin("catalogue"), async (req, res) => {
  const input = parse(z.object({
    ids: z.array(z.string().regex(/^\d{5,20}$/)).min(1).max(50),
    percent: z.number().int().min(0).max(90),
  }), req.body);
  const ids = [...new Set(input.ids)];
  const results = await applyBulkDiscount(ids, input.percent);
  const done = results.filter((entry) => entry.ok).length;
  await audit(prisma, actorLabel(req), `${input.percent ? `Set ${input.percent}% off` : "Removed discount"} on ${done}/${ids.length} Shopify products`);
  res.json({ percent: input.percent, updated: done, failed: results.length - done, results });
});

shopifyAdminRouter.post("/shopify/ensure-metafields", needAdmin("catalogue"), async (req, res) => {
  const result = await ensureIntrovartMetafields();
  if (result.ok) await audit(prisma, actorLabel(req), "Ensured Shopify introvart metafield definitions");
  res.json(result);
});

shopifyAdminRouter.post("/products/:id/shopify-sync", needAdmin("moderation"), async (req, res) => {
  const result = await publishProductToShopify(String(req.params.id));
  if (!("skipped" in result && result.skipped)) {
    await audit(prisma, actorLabel(req), `Synced product ${req.params.id} to Shopify`);
  }
  res.json(result);
});
