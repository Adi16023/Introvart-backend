import { buildApp } from "./app";
import { expireSales } from "./services/product-sales";
import { env } from "./lib/env";
import { prisma } from "./lib/db";
import { evaluateAwards } from "./services/awards";
import { activateDueGiftCards } from "./services/giftcards";
import { reconcilePendingPayments } from "./services/payments";
import { reconcileShipping } from "./services/shipping";
import { velocityConfigured } from "./services/velocity";

const app = buildApp();
const server = app.listen(env.port, () => console.log(`Introvart API listening on :${env.port}`));

// Scheduled gift cards go live on their send date.
const timer = setInterval(() => {
  activateDueGiftCards().catch((error) => console.error("Gift card activation failed", error));
}, 60 * 60 * 1000);
timer.unref();

// Picks up payments whose webhook never arrived and releases stock held by abandoned checkouts.
const paymentTimer = setInterval(() => {
  reconcilePendingPayments().catch((error) => console.error("Payment reconciliation failed", error));
}, 5 * 60 * 1000);
paymentTimer.unref();

// Automatic awards are re-checked every few hours.
const awardTimer = setInterval(() => {
  evaluateAwards().catch((error) => console.error("Award evaluation failed", error));
}, 6 * 60 * 60 * 1000);
awardTimer.unref();

// Discounts end on their own at the time the artist chose.
const saleTimer = setInterval(() => {
  expireSales().catch((error) => console.error("Ending discounts failed", error));
}, 60 * 1000);
saleTimer.unref();

let shippingRunning = false;
const shippingTimer = setInterval(() => {
  if (!velocityConfigured() || shippingRunning) return;
  shippingRunning = true;
  reconcileShipping()
    .catch((error) => console.error("Shipping reconciliation failed", error))
    .finally(() => { shippingRunning = false; });
}, 5 * 60_000);
shippingTimer.unref();

async function shutdown() {
  clearInterval(timer);
  clearInterval(paymentTimer);
  clearInterval(shippingTimer);
  clearInterval(awardTimer);
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
