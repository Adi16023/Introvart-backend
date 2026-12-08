import { prisma, json } from "../../lib/db";
import { displayDate, uid } from "../../lib/http";

type ShopifyAddress = {
  name?: string;
  phone?: string;
  address1?: string;
  address2?: string;
  city?: string;
  province?: string;
  zip?: string;
};

type ShopifyLineItem = {
  id: number | string;
  product_id?: number | string | null;
  variant_id?: number | string | null;
  sku?: string | null;
  title?: string;
  name?: string;
  quantity: number;
  price?: string;
  vendor?: string | null;
  fulfillment_status?: string | null;
  properties?: { name: string; value: string }[];
};

export type ShopifyOrderWebhook = {
  id: number | string;
  name?: string;
  email?: string | null;
  created_at?: string;
  financial_status?: string | null;
  fulfillment_status?: string | null;
  gateway?: string | null;
  total_discounts?: string;
  total_shipping_price_set?: { shop_money?: { amount?: string } };
  total_tax?: string;
  total_price?: string;
  note_attributes?: { name: string; value: string }[];
  shipping_address?: ShopifyAddress | null;
  billing_address?: ShopifyAddress | null;
  customer?: { id?: number | string; first_name?: string; last_name?: string; email?: string; phone?: string } | null;
  line_items?: ShopifyLineItem[];
};

function paymentStatus(order: ShopifyOrderWebhook) {
  const status = (order.financial_status ?? "").toLowerCase();
  if (status === "paid") return "paid";
  if (status === "pending" && /cash|cod/i.test(order.gateway ?? "")) return "cod";
  if (status === "refunded") return "refunded";
  if (status === "voided") return "cancelled";
  if (status === "pending") return "pending";
  return status || "pending";
}

function addressFrom(order: ShopifyOrderWebhook) {
  const source = order.shipping_address ?? order.billing_address;
  return {
    id: uid("ADR"),
    name: source?.name || [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(" ") || "Customer",
    phone: source?.phone || order.customer?.phone || "",
    line: [source?.address1, source?.address2].filter(Boolean).join(", "),
    city: source?.city || "",
    state: source?.province || "",
    pincode: source?.zip || "",
    label: "shipping",
  };
}

async function resolveLine(item: ShopifyLineItem) {
  const shopifyVariantId = item.variant_id != null ? String(item.variant_id) : null;
  const shopifyProductId = item.product_id != null ? String(item.product_id) : null;

  let variant = shopifyVariantId
    ? await prisma.productVariant.findUnique({ where: { shopifyVariantId }, include: { product: { include: { artist: true } } } })
    : null;
  let product = variant?.product
    ?? (shopifyProductId
      ? await prisma.product.findUnique({ where: { shopifyProductId }, include: { artist: true, variants: true } })
      : null);

  if (!product && item.sku) {
    const bySku = await prisma.productVariant.findFirst({ where: { sku: item.sku }, include: { product: { include: { artist: true } } } });
    variant = bySku;
    product = bySku?.product ?? null;
  }

  if (!product && item.vendor) {
    const artist = await prisma.artist.findFirst({
      where: { name: { equals: item.vendor, mode: "insensitive" } },
    });
    if (artist) {
      // Last-resort: product not mirrored yet; still attribute earnings to the artist.
      return {
        productId: null as string | null,
        variantId: null as string | null,
        sku: item.sku || "",
        title: item.title || item.name || "Artwork",
        artistName: artist.name,
        image: "",
        fulfilment: "platform_pod",
        creatorId: artist.id,
        sizeLabel: "",
        materialLabel: "",
        frameLabel: "",
      };
    }
  }

  const artist = product?.artist;
  const optionLabel = variant?.optionValues?.join(" / ") || "";
  return {
    productId: product?.id ?? null,
    variantId: variant?.id ?? null,
    sku: variant?.sku || item.sku || "",
    title: item.title || product?.title || "Artwork",
    artistName: artist?.name || item.vendor || "",
    image: product?.image || "",
    fulfilment: product?.fulfilment || "platform_pod",
    creatorId: product?.artistId ?? artist?.id ?? null,
    sizeLabel: optionLabel,
    materialLabel: "",
    frameLabel: "",
  };
}

/** Upsert a Shopify order into Neon for Velocity + artist earnings. Shopify remains order SoR. */
export async function ingestShopifyOrder(payload: ShopifyOrderWebhook) {
  const shopifyOrderId = String(payload.id);
  const existing = await prisma.order.findUnique({ where: { shopifyOrderId }, include: { items: true } });
  const address = addressFrom(payload);
  const customerName =
    address.name
    || [payload.customer?.first_name, payload.customer?.last_name].filter(Boolean).join(" ")
    || "Customer";
  const email = payload.email || payload.customer?.email || "";
  const customerId = payload.customer?.id != null ? `shopify-${payload.customer.id}` : existing?.customerId || uid("CUS");

  if (payload.customer?.id != null) {
    await prisma.customer.upsert({
      where: { id: customerId },
      create: {
        id: customerId,
        name: customerName,
        email,
        phone: payload.customer.phone || address.phone || "",
        city: address.city,
      },
      update: {
        name: customerName,
        email: email || undefined,
        phone: payload.customer.phone || address.phone || undefined,
        city: address.city || undefined,
      },
    });
  }

  const lines = payload.line_items ?? [];
  const resolved = await Promise.all(lines.map(async (item) => ({ item, meta: await resolveLine(item) })));
  const discount = Math.round(Number(payload.total_discounts || 0));
  const shipping = Math.round(Number(payload.total_shipping_price_set?.shop_money?.amount || 0));
  const gst = Math.round(Number(payload.total_tax || 0));
  const payable = Number(payload.total_price || 0);
  const subtotal = Math.max(0, payable - shipping + discount);

  const orderId = existing?.id ?? uid("ORD");
  await prisma.$transaction(async (tx) => {
    if (!existing) {
      await tx.order.create({
        data: {
          id: orderId,
          ownerId: customerId,
          customerId,
          customerName,
          email,
          placedAt: displayDate(payload.created_at ? new Date(payload.created_at) : new Date()),
          address: json(address),
          delivery: "standard",
          paymentMethod: payload.gateway || "shopify",
          paymentStatus: paymentStatus(payload),
          discount,
          shipping,
          giftCardAmount: 0,
          creditUsed: 0,
          subtotal,
          gst,
          payable,
          gstInvoice: true,
          shopifyOrderId,
          shopifyOrderName: payload.name || null,
        },
      });
    } else {
      await tx.order.update({
        where: { id: existing.id },
        data: {
          paymentStatus: paymentStatus(payload),
          customerName,
          email,
          address: json(address),
          discount,
          shipping,
          gst,
          payable,
          subtotal,
          shopifyOrderName: payload.name || existing.shopifyOrderName,
        },
      });
    }

    for (const { item, meta } of resolved) {
      const shopifyLineItemId = String(item.id);
      const unitPrice = Number(item.price || 0);
      const found = existing?.items.find((row) => row.shopifyLineItemId === shopifyLineItemId);
      const status = item.fulfillment_status === "fulfilled" ? "shipped" : paymentStatus(payload) === "paid" || paymentStatus(payload) === "cod" ? "confirmed" : "pending_payment";
      if (found) {
        await tx.orderItem.update({
          where: { id: found.id },
          data: {
            quantity: item.quantity,
            unitPrice,
            status,
            creatorId: meta.creatorId,
            title: meta.title,
            artistName: meta.artistName,
            sku: meta.sku,
          },
        });
      } else {
        await tx.orderItem.create({
          data: {
            id: uid("ITM"),
            orderId,
            productId: meta.productId,
            variantId: meta.variantId,
            sku: meta.sku,
            title: meta.title,
            artistName: meta.artistName,
            image: meta.image,
            fulfilment: meta.fulfilment,
            sizeLabel: meta.sizeLabel || "—",
            materialLabel: meta.materialLabel || "—",
            frameLabel: meta.frameLabel || "—",
            quantity: item.quantity,
            unitPrice,
            status,
            gift: false,
            giftMessage: "",
            creatorId: meta.creatorId,
            shopifyLineItemId,
          },
        });
      }
    }
  });

  return prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
}

