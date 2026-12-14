CREATE TABLE IF NOT EXISTS "ProductSale" (
  "id" TEXT NOT NULL,
  "artistId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "percent" INTEGER NOT NULL,
  "startsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endsAt" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'active',
  "variants" JSONB NOT NULL,
  "endedAt" TIMESTAMP(3),
  CONSTRAINT "ProductSale_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ProductSale_artistId_status_idx" ON "ProductSale"("artistId", "status");
CREATE INDEX IF NOT EXISTS "ProductSale_productId_status_idx" ON "ProductSale"("productId", "status");
CREATE INDEX IF NOT EXISTS "ProductSale_status_endsAt_idx" ON "ProductSale"("status", "endsAt");
