-- Cart countdown timer and saved free-shipping checkpoints (admin configurable).
ALTER TABLE "Config"
  ADD COLUMN "cartTimerEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "cartTimerMinutes" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN "cartTimerMessage" TEXT NOT NULL DEFAULT 'Hurry! Your cart is waiting!',
  ADD COLUMN "cartTimerBanner" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "freeShippingMilestones" JSONB;
