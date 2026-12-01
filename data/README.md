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

# 2. Rewrite the catalogue payload's photos/coverPhoto from the upload manifest
node scripts/build-restaurant-photo-payload.js \
  --out data/ghana-restaurants-2026-12-01.json

# 3. Apply (idempotent by slug — only the photo fields change)
node --env-file=.env scripts/import-restaurant-venues.js \
  --file data/ghana-restaurants-2026-12-01.json \
  --brand ghana
```

Photos upload under `restaurants/ghana/{listingId}-{photoId}.jpg`, versionless URLs so the
payload survives re-uploads. The builder matches venues to photos by Tripadvisor listing id
(`external[].productId`) with a name+city fallback for duplicate listings, and a venue with no
matched crawl photos keeps the ones it has.
