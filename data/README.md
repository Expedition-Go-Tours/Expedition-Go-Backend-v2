# Ghana restaurant catalogue — 24 November 2026

`ghana-restaurants-2026-11-24.json` is the production import payload built from the supplied
`Ghana-Restaurant-Master-A-Z.xlsx` workbook and `Ghana-Restaurant-Photos-4K.zip` archive.

- 940 source rows; 909 unique listings after removing same-name/same-city duplicates.
- 76 destinations across 10 regions.
- 571 primary photos uploaded to Cloudinary under `restaurants/ghana/`.
- 908 listings have coordinates; one listing had no geocodable address.
- Tripadvisor ratings and review counts are stored only as attributed `TRIPADVISOR` external
  aggregates. They are never written into the Travio rating fields.
- No review text is imported. The workbook contains no review copy.

Import with the maintained importer:

```bash
node --env-file=.env scripts/import-restaurant-venues.js \
  --file data/ghana-restaurants-2026-11-24.json \
  --brand ghana
```

The import is idempotent by slug. Re-running it updates the same venues, listings and external
aggregates.

# Full photo galleries — 1 December 2026

The December crawl (`restaurant-photos-index-2026-12-01.csv`) carries every gallery photo per
listing: 7,014 JPEGs across 691 of the 940 source listings (249 listings have no matched photos),
upscaled to a 3,840px longest edge. Each row records the source page and image URL for
attribution (Tripadvisor and Google Maps photos are kept distinct).

Pipeline:

```bash
# 1. Upload every indexed JPEG to Cloudinary (resumable; manifest = restaurant-photo-uploads.jsonl)
node --env-file=.env scripts/upload-restaurant-photos.js \
  --photos-dir /path/to/ghana-rest-photos-merged

# 2. Rank the photos by looks (heuristics + optional CLIP cover-worthiness)
uv run --python 3.12 --with torch --with pillow \
  --with git+https://github.com/openai/CLIP.git \
  python utils/rank_restaurant_photos.py \
  --index data/restaurant-photos-index-2026-12-01.csv \
  --photos-dir /path/to/ghana-rest-photos-merged \
  --out data/restaurant-photo-ranks.json --clip

# 3. Rewrite the catalogue payload's photos/coverPhoto from the upload manifest,
#    ordered best-photo-first so the strongest photo becomes the cover
node scripts/build-restaurant-photo-payload.js \
  --order data/restaurant-photo-ranks.json \
  --out data/ghana-restaurants-2026-12-01.json

# 4. Apply (idempotent by slug — only the photo fields change)
node --env-file=.env scripts/import-restaurant-venues.js \
  --file data/ghana-restaurants-2026-12-01.json \
  --brand ghana
```

Photos upload under `restaurants/ghana/{listingId}-{photoId}.jpg`, versionless URLs so the
payload survives re-uploads. The builder matches venues to photos by Tripadvisor listing id
(`external[].productId`) with a name+city fallback for duplicate listings, and a venue with no
matched crawl photos keeps the ones it has.

# Place review collection — 14 December 2026

`place-reviews-238-2026-12-14.json` is the structured extract of the supplied
`TravioGhana-238-Reviews.pdf` (961 pages, 4,760 entries) and
`TravioGhana-238-Highlights.pdf` (89 pages, 238 selected accounts). Every
highlight is also one of its place's 20 reviews; the extract verifies that
identity and marks the matching row `highlight: true`.

- 238 places × 20 reviews = 4,760 entries.
- 283 published paraphrase reviews (278 Tripadvisor, 5 Google Maps) across 31
  places; 4,477 fictional samples across the other 207 places.
- 238 highlights (31 published, 207 fictional).
- 231 places map to catalogue slugs (via `place-abouts.json`'s `pdfTitle`,
  resolving Gallerie Saõk → `gallerie-sqok`); the 7 starred proposed additions
  are staged until a matching Attraction exists.

Production rules:

- Published entries are stored as `source = IMPORTED` with an explicit
  `externalSource`, shown on the place page as attributed "From around the
  web" reviews, and counted in the attraction's rating aggregate.
- Fictional entries are stored as `APPROVED` reviews with `isSample = true`,
  shown in a clearly labelled "Sample reviews" block, and counted in the
  rating aggregate like every other approved review.
- The import is idempotent by `externalKey` (`pdf238:<slug>:<order>`); an
  admin's later moderation status is preserved on re-run.

Apply the schema migration and import:

```bash
npx prisma migrate deploy
node --env-file=.env scripts/import-place-reviews.js \
  --file data/place-reviews-238-2026-12-14.json
```

Use `--dry-run` to check the mapping and counts without writing, and
`--prune-stale` to remove imported rows no longer present in the dataset.

# Restaurant review collection — 14 December 2026

`restaurant-reviews-909-2026-12-14.json` is the structured extract of the
supplied `TravioGhana-Restaurant-Reviews.pdf` (3,668 pages, 18,180 entries),
`TravioGhana-Restaurant-Guest-Comments.pdf` (250 pages, 1,242 saved quotes) and
`TravioGhana-Restaurant-Highlights.pdf` (335 pages, 909 selected entries).

- 909 restaurants × 20 entries = 18,180 entries.
- 1,242 saved guest excerpts (real quotes attributed to Tripadvisor / Google
  Maps) across 605 restaurants; 16,938 generated fictional samples.
- 909 highlights (605 guest, 304 fictional); every highlight is verified to be
  one of that restaurant's 20 entries.
- One saved guest excerpt carried no score (`rating = null`; the column is
  nullable for that row).
- Every restaurant maps to a `RestaurantVenue` slug (909/909).

Production rules mirror the place collection:

- Saved guest excerpts are `source = IMPORTED` with `externalSource`, public in
  the attributed "From around the web" block on the restaurant page, and
  counted in the venue's rating aggregate and cross-venue feed.
- Fictional entries are `APPROVED` with `isSample = true`, public in the
  labelled "Sample reviews" block, and counted like every other approved
  review.
- Idempotent by `externalKey` (`rpdf909:<slug>:<order>`); admin moderation
  status is preserved on re-run.

```bash
npx prisma migrate deploy
node --env-file=.env scripts/import-restaurant-reviews.js \
  --file data/restaurant-reviews-909-2026-12-14.json
```

# Place photo collection — 14 December 2026

`place-photo-collection-68-2026-12-14.csv` is the manifest for the 68 places
that had 0 or 1 image in the catalogue report (43 with none, 25 with one). The
folder `TravioGhana-68-Places/` supplied 461 images: 368 sourced (attributed to
their source page) and 93 AI concept illustrations for places with no sourced
photo (credited as `AI-generated illustration — Illustrative only`).

Import (two-step so uploads can run locally, DB apply against production):

```bash
node scripts/import-place-photo-collection.js --dir=/path/to/TravioGhana-68-Places --upload
node scripts/import-place-photo-collection.js --dir=/path/to/TravioGhana-68-Places --apply
```

The apply step creates matched `PlaceMedia` library rows (sourced first, AI
concepts after), sets `heroImage` on the 43 places that had none, and preserves
the existing hero on the 25 that had one. Uploads are idempotent by publicId.

# Ghana business directory — 15 December 2026

`ghana-business-directory-356-2026-12-15.csv` is the supplied 356-business
directory. It maps to the 231 live places (including the two renamed rows:
Cape Three Points and lighthouse → `cape-three-points`, Gallerie Saõk →
`gallerie-sqok`) and adds 125 records. Proposed and future-opening entries are
stored as `INACTIVE` so the public Places catalogue lists 348 active places
(356 total rows). Contact, hours, socials and notes are merged into
`AttractionVisitInfo`; existing curated core fields are preserved.

```bash
node --env-file=.env scripts/import-ghana-business-directory.js \
  --file=data/ghana-business-directory-356-2026-12-15.csv --apply
```

Active places missing coordinates are resolved with:

```bash
node --env-file=.env scripts/backfill-attraction-coords.js --apply
```

# Original photo collection — 15 December 2026

`place-photo-coverage-118-2026-12-15.csv` covers the 118 new directory places
outside the 7 proposed entries. 69 places have 417 original public-gallery
photos; 49 have no photos yet. The original ZIP was supplied as
`TravioGhana-Original-Photos.zip`; `Photo-sources.csv` records each source page
and `Readme.txt` requires rights/credit review before publication.

`place-photo-collection-118-2026-12-15.csv` is the upload manifest built from
`Photo-sources.csv` and the new place slugs. Photos are credited to the source
hostname with `rightsStatus = review` (the same posture as the 68-place batch).
The 49 uncovered places keep the storefront "Photo coming soon" placeholder.

```bash
node --env-file=.env scripts/import-place-photo-collection.js \
  --dir=/path/to/extracted/TravioGhana-Original-Photos \
  --manifest=data/place-photo-collection-118-2026-12-15.csv \
  --uploads=data/place-photo-collection-118-uploads.jsonl \
  --collection=118 --upload
node --env-file=.env scripts/import-place-photo-collection.js \
  --dir=/path/to/extracted/TravioGhana-Original-Photos \
  --manifest=data/place-photo-collection-118-2026-12-15.csv \
  --uploads=data/place-photo-collection-118-uploads.jsonl \
  --collection=118 --apply
```

# Restaurant photo-gap collection — 16 December 2026

`restaurant-photo-collection-667-2026-12-16.csv` is the deduplicated merge of
`TravioGhana-Six-Plus.zip` and `TravioGhana-Additional-Photos.zip`: **667 unique
JPEGs across 56 restaurants** from the 280-listing photo-gaps report. The ZIPs
overlap heavily (86 byte-identical duplicate paths); Additional contributes
only four unique files for Monte Karlo (3) and Ola's Pizza & Shawarma (1).
All 56 restaurants had 0 live photos (44) or 1 live photo (12).

Photos upload to Cloudinary under `restaurants/ghana/{slug}-{number}.jpg`
with versionless URLs. Source page, source image URL, dimensions and review
notes are preserved per file in the manifest.

`utils/rank_restaurant_photos.py` scores the collection with Pillow
(sharpness, exposure, contrast, saturation, landscape aspect and textiness);
new photos are appended best-first. Existing live photos stay first and their
cover is preserved. Restaurants with no existing cover get the top-ranked
photo as `coverPhoto`.

```bash
node --env-file=.env scripts/upload-restaurant-photos.js \
  --photos-dir /path/to/extracted/TravioGhana-photo-gap-collection \
  --index data/restaurant-photo-collection-667-2026-12-16.csv \
  --manifest data/restaurant-photo-collection-667-uploads.jsonl \
  --concurrency 8
node scripts/import-restaurant-photo-collection.js
node --env-file=.env scripts/import-restaurant-photo-collection.js --apply
```

Applied result: 667 photos added across 56 venues (679 total including the 12
preserved existing photos), 44 covers set and 12 covers kept; view-all
storefront coverages changed from 280 restaurants with 0–1 photos to 225
(181 with none, 44 with one). Upload/apply are idempotent; the apply step
writes a backup under `data/backups/` and clears `rv:*` caches.
