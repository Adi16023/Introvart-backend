-- AlterTable
ALTER TABLE "Products" ADD COLUMN IF NOT EXISTS "shopifyProductId" TEXT,
ADD COLUMN IF NOT EXISTS "shopifySyncedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "shopifySyncError" TEXT;

-- AlterTable
ALTER TABLE "ProductVariant" ADD COLUMN IF NOT EXISTS "shopifyVariantId" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "shopifyOrderId" TEXT,
ADD COLUMN IF NOT EXISTS "shopifyOrderName" TEXT;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "shopifyLineItemId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Products_shopifyProductId_key" ON "Products"("shopifyProductId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ProductVariant_shopifyVariantId_key" ON "ProductVariant"("shopifyVariantId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Order_shopifyOrderId_key" ON "Order"("shopifyOrderId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "OrderItem_orderId_shopifyLineItemId_key" ON "OrderItem"("orderId", "shopifyLineItemId");
