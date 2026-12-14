CREATE TABLE IF NOT EXISTS "ArtistNotification" (
  "id" TEXT NOT NULL,
  "artistId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "href" TEXT NOT NULL DEFAULT '',
  "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ArtistNotification_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ArtistNotification_artistId_createdAt_idx" ON "ArtistNotification"("artistId", "createdAt");
ALTER TABLE "ArtistNotification" ADD CONSTRAINT "ArtistNotification_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "Deal" (
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "subtitle" TEXT NOT NULL DEFAULT '',
  "badge" TEXT NOT NULL DEFAULT '',
  "image" TEXT NOT NULL DEFAULT '',
  "href" TEXT NOT NULL DEFAULT '',
  "kind" TEXT NOT NULL DEFAULT 'deal',
  "startsAt" TIMESTAMP(3) NOT NULL,
  "endsAt" TIMESTAMP(3) NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "showOnHomepage" BOOLEAN NOT NULL DEFAULT false,
  "showInAnnouncement" BOOLEAN NOT NULL DEFAULT false,
  "showAsPopup" BOOLEAN NOT NULL DEFAULT false,
  "announcementText" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Deal_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "Deal_startsAt_endsAt_idx" ON "Deal"("startsAt", "endsAt");

CREATE TABLE IF NOT EXISTS "Contest" (
  "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "summary" TEXT NOT NULL DEFAULT '',
  "description" TEXT NOT NULL DEFAULT '',
  "bannerImage" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'draft',
  "opensAt" TIMESTAMP(3) NOT NULL,
  "closesAt" TIMESTAMP(3) NOT NULL,
  "resultsAt" TIMESTAMP(3),
  "entryFee" INTEGER NOT NULL DEFAULT 0,
  "paymentNote" TEXT NOT NULL DEFAULT '',
  "maxEntries" INTEGER NOT NULL DEFAULT 1,
  "requireKyc" BOOLEAN NOT NULL DEFAULT true,
  "minApprovedWorks" INTEGER NOT NULL DEFAULT 0,
  "termsText" TEXT NOT NULL DEFAULT '',
  "termsVersion" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Contest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "Contest_slug_key" ON "Contest"("slug");

CREATE TABLE IF NOT EXISTS "ContestPrize" (
  "id" TEXT NOT NULL,
  "contestId" TEXT NOT NULL,
  "rank" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'cash',
  "value" INTEGER NOT NULL DEFAULT 0,
  "description" TEXT NOT NULL DEFAULT '',
  "awardId" TEXT,
  CONSTRAINT "ContestPrize_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ContestPrize_contestId_rank_key" ON "ContestPrize"("contestId", "rank");
ALTER TABLE "ContestPrize" ADD CONSTRAINT "ContestPrize_contestId_fkey" FOREIGN KEY ("contestId") REFERENCES "Contest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "ContestEntry" (
  "id" TEXT NOT NULL,
  "contestId" TEXT NOT NULL,
  "artistId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "image" TEXT NOT NULL,
  "productId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'submitted',
  "feePaid" BOOLEAN NOT NULL DEFAULT false,
  "termsVersion" INTEGER NOT NULL,
  "termsAcceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "score" DOUBLE PRECISION,
  "judgeNote" TEXT NOT NULL DEFAULT '',
  "rank" INTEGER,
  "prizeStatus" TEXT NOT NULL DEFAULT 'none',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ContestEntry_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ContestEntry_contestId_idx" ON "ContestEntry"("contestId");
CREATE INDEX IF NOT EXISTS "ContestEntry_artistId_idx" ON "ContestEntry"("artistId");
ALTER TABLE "ContestEntry" ADD CONSTRAINT "ContestEntry_contestId_fkey" FOREIGN KEY ("contestId") REFERENCES "Contest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ContestEntry" ADD CONSTRAINT "ContestEntry_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id") ON DELETE CASCADE ON UPDATE CASCADE;
