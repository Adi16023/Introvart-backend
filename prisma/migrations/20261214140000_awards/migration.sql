CREATE TABLE IF NOT EXISTS "Award" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "icon" TEXT NOT NULL DEFAULT '🏆',
  "mode" TEXT NOT NULL DEFAULT 'manual',
  "metric" TEXT,
  "threshold" DOUBLE PRECISION,
  "periodDays" INTEGER,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Award_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ArtistAward" (
  "id" TEXT NOT NULL,
  "awardId" TEXT NOT NULL,
  "artistId" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'manual',
  "note" TEXT NOT NULL DEFAULT '',
  "awardedBy" TEXT NOT NULL DEFAULT '',
  "awardedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "ArtistAward_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ArtistAward_awardId_artistId_key" ON "ArtistAward"("awardId", "artistId");
CREATE INDEX IF NOT EXISTS "ArtistAward_artistId_idx" ON "ArtistAward"("artistId");

ALTER TABLE "ArtistAward" ADD CONSTRAINT "ArtistAward_awardId_fkey" FOREIGN KEY ("awardId") REFERENCES "Award"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ArtistAward" ADD CONSTRAINT "ArtistAward_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id") ON DELETE CASCADE ON UPDATE CASCADE;
