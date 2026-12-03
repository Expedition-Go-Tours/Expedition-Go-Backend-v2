-- CreateTable
CREATE TABLE "PlaceMedia" (
    "id" TEXT NOT NULL,
    "attractionId" TEXT NOT NULL,
    "publicId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "sourceFile" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'library',
    "credit" TEXT,
    "license" TEXT,
    "rightsStatus" TEXT,
    "bytes" INTEGER,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlaceMedia_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlaceMedia_publicId_key" ON "PlaceMedia"("publicId");

-- CreateIndex
CREATE INDEX "PlaceMedia_attractionId_idx" ON "PlaceMedia"("attractionId");

-- CreateIndex
CREATE INDEX "PlaceMedia_kind_idx" ON "PlaceMedia"("kind");

-- AddForeignKey
ALTER TABLE "PlaceMedia" ADD CONSTRAINT "PlaceMedia_attractionId_fkey" FOREIGN KEY ("attractionId") REFERENCES "Attraction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
