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
  discount_allocations?: { amount?: string }[];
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
  cancelled_at?: string | null;
  total_refunded?: string;
  refunds?: { refund_line_items?: { line_item_id?: number | string; quantity?: number }[] }[];
  note_attributes?: { name: string; value: string }[];
  shipping_address?: ShopifyAddress | null;
  billing_address?: ShopifyAddress | null;
  customer?: { id?: number | string; first_name?: string; last_name?: string; email?: string; phone?: string } | null;
  line_items?: ShopifyLineItem[];
};

function paymentStatus(order: ShopifyOrderWebhook) {
  const status = (order.financial_status ?? "").toLowerCase();
  if (order.cancelled_at) return "cancelled";
  if (status === "partially_refunded") return "paid";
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

function readProperties(properties: { name: string; value: string }[] | undefined) {
  const personalization: Record<string, string> = {};
  const gift = { gift: false, message: "" };
  for (const property of properties ?? []) {
    if (!property?.name || property.name.startsWith("_")) continue;
    if (property.name === "Gift") { gift.gift = /^(yes|true)$/i.test(property.value); continue; }
    if (property.name === "Gift message") { gift.message = property.value; continue; }
    personalization[property.name.replace(/^Personalisation:\s*/, "")] = property.value;
  }
  return { personalization: Object.keys(personalization).length ? personalization : null, gift };
}

const noteAttribute = (order: ShopifyOrderWebhook, name: string) =>
  order.note_attributes?.find((attribute) => attribute.name === name)?.value || "";

/** How many units of a line were refunded in total. */
function refundedUnits(order: ShopifyOrderWebhook, lineId: string) {
  let units = 0;
  for (const refund of order.refunds ?? []) {
    for (const row of refund.refund_line_items ?? []) if (String(row.line_item_id) === lineId) units += Number(row.quantity || 0);
  }
  return units;
}

// A line only moves forward. A repeated or late webhook must not undo work the artist or warehouse has already done.
const PROGRESS = ["pending_payment", "confirmed", "accepted", "in_production", "qc", "packed", "shipped", "delivered"];
function nextStatus(current: string | undefined, incoming: string) {
  if (!current) return incoming;
  if (["cancelled", "refunded"].includes(incoming)) return incoming;
  if (["cancelled", "refunded", "return_requested"].includes(current)) return current;
  return PROGRESS.indexOf(incoming) > PROGRESS.indexOf(current) ? incoming : current;
}

/** Upsert a Shopify order into Neon for Velocity + artist earnings. Shopify remains order SoR. */
async function ingestOnce(payload: ShopifyOrderWebhook) {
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

  const ownerId = noteAttribute(payload, "introvart_owner") || existing?.ownerId || customerId;
  const linkedCustomer = noteAttribute(payload, "introvart_customer");
  const refunded = Math.round(Number(payload.total_refunded || 0) * 100) / 100;

  const orderId = existing?.id ?? uid("ORD");
  await prisma.$transaction(async (tx) => {
    if (!existing) {
      await tx.order.create({
        data: {
          id: orderId,
          ownerId,
          customerId: linkedCustomer || customerId,
          refunded,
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
          refunded,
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
      const { personalization, gift } = readProperties(item.properties);
      const lineDiscount = Math.round((item.discount_allocations ?? []).reduce((sum, row) => sum + Number(row.amount || 0), 0) * 100) / 100;
      const orderStatus = paymentStatus(payload);
      const refundedQty = refundedUnits(payload, shopifyLineItemId);
      const incoming = orderStatus === "cancelled" ? "cancelled"
        : orderStatus === "refunded" || (refundedQty > 0 && refundedQty >= item.quantity) ? "refunded"
        : item.fulfillment_status === "fulfilled" ? "shipped"
        : orderStatus === "paid" || orderStatus === "cod" ? "confirmed" : "pending_payment";
      const status = nextStatus(found?.status, incoming);
      if (found) {
        await tx.orderItem.update({
          where: { id: found.id },
          data: {
            quantity: item.quantity,
            unitPrice,
            discount: lineDiscount,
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
            discount: lineDiscount,
            status,
            gift: gift.gift,
            giftMessage: gift.message,
            personalization: personalization ? json(personalization) : undefined,
            creatorId: meta.creatorId,
            shopifyLineItemId,
          },
        });
      }
    }
  });

  // The shopper has paid, so the cart they checked out from is done with.
  const status = paymentStatus(payload);
  const cartOwner = noteAttribute(payload, "introvart_owner");
  if (cartOwner && (status === "paid" || status === "cod")) await prisma.cartItem.deleteMany({ where: { ownerId: cartOwner } });

  return prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
}

/** Shopify may deliver the same order twice at once. The second delivery retries as an update. */
export async function ingestShopifyOrder(payload: ShopifyOrderWebhook) {
  try {
    return await ingestOnce(payload);
  } catch (error) {
    if ((error as { code?: string })?.code === "P2002") return ingestOnce(payload);
    throw error;
  }
}

