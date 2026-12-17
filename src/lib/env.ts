import "dotenv/config";

const nodeEnv = process.env.NODE_ENV ?? "development";
const port = Number(process.env.PORT ?? 4000);
const configuredPublicUrl = process.env.API_PUBLIC_URL?.replace(/\/$/, "");
const renderExternalUrl = process.env.RENDER_EXTERNAL_URL?.replace(/\/$/, "");
const isLoopbackUrl = (value: string) => /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0)(?::|\/|$)/i.test(value);
const publicUrl = (
  nodeEnv === "production" && configuredPublicUrl && isLoopbackUrl(configuredPublicUrl)
    ? renderExternalUrl
    : configuredPublicUrl
) ?? renderExternalUrl ?? `http://localhost:${port}`;

/**
 * When CORS_ORIGINS is set it is a strict allow-list. FRONTEND_URL and its www/apex twin are always allowed too,
 * so moving the storefront to a new domain cannot lock the site out of the API. An empty list still means "allow all".
 */
function withFrontendOrigins(listed: string[], frontendUrl: string) {
  if (!listed.length) return listed;
  const extra: string[] = [];
  try {
    const url = new URL(frontendUrl);
    const host = url.hostname;
    const twin = host.startsWith("www.") ? host.slice(4) : `www.${host}`;
    extra.push(url.origin, `${url.protocol}//${twin}${url.port ? `:${url.port}` : ""}`);
    // The admin and artist portals run on subdomains of the shop's domain.
    const apex = host.replace(/^www\./, "");
    for (const sub of ["admin", "artist", "creator", "fulfil"]) extra.push(`${url.protocol}//${sub}.${apex}${url.port ? `:${url.port}` : ""}`);
  } catch {
    // FRONTEND_URL not set or not a URL: nothing to add.
  }
  return [...new Set([...listed, ...extra])];
}

export const env = {
  nodeEnv,
  port,
  corsOrigins: withFrontendOrigins(
    (process.env.CORS_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean),
    (process.env.FRONTEND_URL ?? "").replace(/\/$/, ""),
  ),
  returnWindowDays: Number(process.env.RETURN_WINDOW_DAYS ?? 7),
  publicUrl,
  // Public address of the storefront, used to send shoppers back to their order after a payment.
  frontendUrl: (process.env.FRONTEND_URL ?? "").replace(/\/$/, ""),
  velocity: {
    apiKey: process.env.VELOCITY_API_KEY ?? "",
    baseUrl: (process.env.VELOCITY_API_BASE_URL ?? "https://shazam.velocity.in").replace(/\/+$/, ""),
  },
  cashfree: {
    appId: process.env.CASHFREE_APP_ID ?? "",
    secretKey: process.env.CASHFREE_SECRET_KEY ?? "",
    environment: (process.env.CASHFREE_ENV ?? "sandbox").toLowerCase() === "production" ? ("production" as const) : ("sandbox" as const),
    apiVersion: process.env.CASHFREE_API_VERSION ?? "2025-01-01",
  },
  shopify: {
    shopDomain: (process.env.SHOPIFY_SHOP_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/$/, "").split("/")[0],
    clientId: process.env.SHOPIFY_CLIENT_ID ?? "",
    clientSecret: process.env.SHOPIFY_CLIENT_SECRET ?? "",
    adminAccessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN ?? "",
    apiVersion: process.env.SHOPIFY_API_VERSION ?? "2025-01",
    webhookSecret: process.env.SHOPIFY_WEBHOOK_SECRET ?? "",
    storefrontAccessToken: process.env.SHOPIFY_STOREFRONT_ACCESS_TOKEN ?? "",
    // Branded checkout address (e.g. checkout.introvart.com) connected to the Shopify store; used for plain cart links.
    checkoutDomain: (process.env.SHOPIFY_CHECKOUT_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/$/, "").split("/")[0],
    currency: (process.env.SHOPIFY_CURRENCY ?? "INR").toUpperCase(),
  },
  s3: {
    bucket: process.env.S3_BUCKET ?? "",
    endpoint: process.env.AWS_ENDPOINT_URL_S3 ?? "",
    region: process.env.AWS_REGION ?? "us-east-1",
  },
};

if (nodeEnv === "production") {
  if (!env.s3.bucket || !env.s3.endpoint) throw new Error("S3_BUCKET and AWS_ENDPOINT_URL_S3 must be set in production");
  if (isLoopbackUrl(env.publicUrl)) throw new Error("API_PUBLIC_URL must be publicly reachable in production");
}
