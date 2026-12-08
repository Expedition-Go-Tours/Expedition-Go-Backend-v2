PLACE MEDIA IMPORT PACKAGE
Generated 2026-12-03

FILES
- places-import-review.csv        194 researched places, reviewed match decisions
- places-gallery-import.csv       3,461 Cloudinary assets with current Attraction matches
- place-media-uploads.jsonl       3,461 uploaded assets (publicId, URL, sourceFile, bytes)
- place-media-import-README.txt   this file

COUNTS
- Total assets: 3,461 (77 heroes + 3,384 library images)
- Heroes already linked on storefront: 77 (places/ghana/heroes)
- Gallery assets with exact name/slug match: 855 images across 116 Attraction rows
- Gallery assets needing review: 2,529 (no exact match or ambiguous)
- Current DB: 1,371 Attraction rows, 121 with heroImage, 77 with heroImageSource='places-media'

RECOMMENDED IMPORT
- Add a PlaceMedia table; do NOT overwrite Attraction.heroImage.
- Import only rows where action = "link" (855 images / 116 places).
- Skip rows where action = "hero-already-linked" (already on Attraction.heroImage).
- Do NOT import action = "review" rows (no exact match).
- Preserve credit, license, rightsStatus from places-gallery-import.csv.
- Do not render rightsStatus='unresolved' images on the storefront until rights are cleared.

SUGGESTED PLACE_MEDIA SCHEMA
model PlaceMedia {
  id           String   @id @default(cuid())
  attractionId String
  attraction   Attraction @relation(fields: [attractionId], references: [id], onDelete: Cascade)
  publicId     String   @unique
  url          String
  sourceFile   String?
  kind         String   @default("library")
  credit       String?
  license      String?
  rightsStatus String?
  sortOrder    Int      @default(0)
  createdAt    DateTime @default(now())
  @@index([attractionId])
  @@index([kind])
}
Add `media PlaceMedia[]` to Attraction.

RIGHTS
- Previously-Collected photos: CC licenses; attribution required (rightsStatus=cc-attribution-required).
- Additional/Tripadvisor photos: reuse permission unresolved (rightsStatus=unresolved).
- The gallery table can store unresolved assets, but the storefront must not display them until cleared.
