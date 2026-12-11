-- The storefront's place page links out to the Tripadvisor listing ("Read on
-- Tripadvisor"). The rating and review count already live here; the URL did
-- not, so the external score block had nothing to link to.
ALTER TABLE "AttractionVisitInfo" ADD COLUMN "tripadvisorUrl" TEXT;
