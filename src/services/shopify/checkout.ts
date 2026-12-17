import { env } from "../../lib/env";
import { badRequest, HttpError } from "../../lib/http";
import type { PricedLine } from "../cart";

type CheckoutInput = {
  lines: PricedLine[];
  ownerId: string;
  customerId?: string;
  email?: string;
  phone?: string;
  coupon?: string;
  returnUrl?: string;
};

const VARIANT_GID = "gid://shopify/ProductVariant/";
const gid = (id: string) => (id.startsWith("gid://") ? id : `${VARIANT_GID}${id}`);
const numeric = (id: string) => id.replace(/^gid:\/\/shopify\/ProductVariant\//, "");

/** Line attributes that must travel with the order: personalisation and gift details. */
function lineAttributes(line: PricedLine) {
  const attributes: { key: string; value: string }[] = [];
  const personalization = line.personalization as Record<string, unknown> | null;
  if (personalization && typeof personalization === "object") {
    for (const [key, value] of Object.entries(personalization)) {
      if (value === null || value === undefined || value === "") continue;
      attributes.push({ key: `Personalisation: ${key}`.slice(0, 60), value: String(typeof value === "object" ? JSON.stringify(value) : value).slice(0, 500) });
    }
  }
  if (line.note) attributes.push({ key: "Note", value: line.note.slice(0, 500) });
  if (line.gift) {
    attributes.push({ key: "Gift", value: "Yes" });
    if (line.giftMessage) attributes.push({ key: "Gift message", value: line.giftMessage.slice(0, 500) });
  }
  return attributes;
}

/** Sends the shopper's cart to Shopify and returns the hosted checkout address. */
export async function createShopifyCheckout(input: CheckoutInput): Promise<{ checkoutUrl: string }> {
  const { shopDomain, storefrontAccessToken, apiVersion, checkoutDomain } = env.shopify;
  if (!shopDomain) throw new HttpError(503, "Checkout is not available right now");
  if (!input.lines.length) throw badRequest("Your cart is empty");

  const problem = input.lines.find((line) => line.problem);
  if (problem?.problem) throw badRequest(problem.problem);
  const missing = input.lines.find((line) => !line.variant?.shopifyVariantId);
  if (missing) throw badRequest(`${missing.title} is not available for checkout yet. Remove it from your cart to continue.`);

  const withAttributes = input.lines.some((line) => lineAttributes(line).length > 0);

  // Without a Storefront token a plain cart link still works, but it cannot carry personalisation.
  if (!storefrontAccessToken) {
    if (withAttributes) throw new HttpError(503, "Checkout for personalised items is not set up yet.");
    const path = input.lines.map((line) => `${numeric(line.variant!.shopifyVariantId!)}:${line.quantity}`).join(",");
    const query = new URLSearchParams();
    if (input.email) query.set("checkout[email]", input.email);
    if (input.coupon) query.set("discount", input.coupon);
    query.set("attributes[introvart_owner]", input.ownerId);
    if (input.customerId) query.set("attributes[introvart_customer]", input.customerId);
    return { checkoutUrl: `https://${checkoutDomain || shopDomain}/cart/${path}?${query.toString()}` };
  }

  const attributes = [{ key: "introvart_owner", value: input.ownerId }, ...(input.customerId ? [{ key: "introvart_customer", value: input.customerId }] : [])];
  const response = await fetch(`https://${shopDomain}/api/${apiVersion}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Storefront-Access-Token": storefrontAccessToken },
    body: JSON.stringify({
      query: `mutation CartCreate($input: CartInput!) {
        cartCreate(input: $input) {
          cart { checkoutUrl }
          userErrors { field message }
        }
      }`,
      variables: {
        input: {
          lines: input.lines.map((line) => ({ merchandiseId: gid(line.variant!.shopifyVariantId!), quantity: line.quantity, attributes: lineAttributes(line) })),
          attributes,
          ...(input.coupon ? { discountCodes: [input.coupon] } : {}),
          ...(input.email || input.phone ? { buyerIdentity: { ...(input.email ? { email: input.email } : {}), ...(input.phone ? { phone: input.phone } : {}) } } : {}),
        },
      },
    }),
  });
  if (!response.ok) throw new HttpError(502, `Shopify checkout is unavailable (${response.status})`);
  const payload = (await response.json()) as {
    data?: { cartCreate?: { cart?: { checkoutUrl?: string } | null; userErrors?: { message: string }[] } };
    errors?: { message: string }[];
  };
  const errors = [...(payload.errors ?? []), ...(payload.data?.cartCreate?.userErrors ?? [])];
  const checkoutUrl = payload.data?.cartCreate?.cart?.checkoutUrl;
  if (errors.length || !checkoutUrl) throw badRequest(errors[0]?.message ?? "Shopify could not start the checkout");
  return { checkoutUrl };
}
