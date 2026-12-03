#!/usr/bin/env node
/**
 * Demo data for the Places vertical.
 *
 * The storefront's Places index and detail pages need a few curated rows with
 * a slug, an "about" blurb, a hero image and coordinates. The real catalogue
 * is imported from the attractions spreadsheet; this script exists so the UI
 * can be built and reviewed before that import runs.
 *
 * It also links the seeded demo tours to these places (Tour.attractions), so
 * "Tours that include this place" has something real to show.
 *
 * Idempotent: rows are matched by name and updated in place.
 *
 * Usage:
 *   node scripts/seed-places-demo.js --dry-run
 *   node scripts/seed-places-demo.js --apply
 */

'use strict';

const APPLY = process.argv.includes('--apply');

const img = (id) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=1400&q=80`;
// Wikimedia Commons keeps the heritage shots accurate; Unsplash fills the rest.
const wiki = (file) => `https://commons.wikimedia.org/wiki/Special:FilePath/${file}?width=1400`;

const PLACES = [
  // ── Cities and towns ─────────────────────────────────────────────────
  {
    name: 'Accra', slug: 'accra', town: 'Accra', region: 'Greater Accra',
    category: 'City / Town', placeType: 'Major City', lat: 5.6037, lng: -0.187,
    priority: 'Very High', featured: true,
    about: "Ghana's capital and busiest gateway, where Atlantic beaches, Makola Market and the Kwame Nkrumah Memorial Park sit within a few kilometres of each other.",
    image: img('photo-1519501025264-65ba15a82390'),
  },
  {
    name: 'Kumasi', slug: 'kumasi', town: 'Kumasi', region: 'Ashanti',
    category: 'City / Town', placeType: 'Major City', lat: 6.6885, lng: -1.6244,
    priority: 'High', featured: true,
    about: 'The seat of the Ashanti Kingdom and Ghana\'s cultural capital, home to Manhyia Palace, Kejetia Market and the lakeside town of Abono.',
    image: img('photo-1516026672322-bc52d61a55d5'),
  },
  {
    name: 'Cape Coast', slug: 'cape-coast', town: 'Cape Coast', region: 'Central',
    category: 'City / Town', placeType: 'Major City', lat: 5.1053, lng: -1.2466,
    priority: 'High', featured: true,
    about: 'A coastal university town built around one of West Africa\'s most consequential castles, with the rainforest canopy at Kakum half an hour inland.',
    image: wiki('Cape_Coast_Castle.jpg'),
  },
  {
    name: 'Ho', slug: 'ho', town: 'Ho', region: 'Volta',
    category: 'City / Town', placeType: 'Major City', lat: 6.6009, lng: 0.4713,
    priority: 'Medium',
    about: 'The Volta Region capital, used as a base for Wli Falls, Afadjato and the mountain villages along the Togo border.',
    image: img('photo-1501785888041-af3ef285b470'),
  },
  {
    name: 'Tamale', slug: 'tamale', town: 'Tamale', region: 'Northern',
    category: 'City / Town', placeType: 'Major City', lat: 9.4008, lng: -0.8393,
    priority: 'Medium',
    about: 'The largest city in northern Ghana and the practical starting point for Mole National Park and the savannah routes beyond it.',
    image: img('photo-1516426122078-c23e76319801'),
  },
  {
    name: 'Takoradi', slug: 'takoradi', town: 'Takoradi', region: 'Western',
    category: 'City / Town', placeType: 'Major City', lat: 4.9016, lng: -1.7831,
    priority: 'Medium',
    about: 'The Western Region\'s port city, close to the forts at Dixcove and the beaches around Busua.',
    image: img('photo-1507525428034-b723cf961d3e'),
  },
  {
    name: 'Koforidua', slug: 'koforidua', town: 'Koforidua', region: 'Eastern',
    category: 'City / Town', placeType: 'Major City', lat: 6.094, lng: -0.2591,
    priority: 'Medium',
    about: 'A garden city in the Eastern Region, within reach of Boti Falls, Aburi and the Akuapem Ridge.',
    image: img('photo-1441974231531-c6227db76b6e'),
  },
  {
    name: 'Bolgatanga', slug: 'bolgatanga', town: 'Bolgatanga', region: 'Upper East',
    category: 'City / Town', placeType: 'Major City', lat: 10.7856, lng: -0.8514,
    priority: 'Standard',
    about: 'The Upper East capital known for its straw baskets and as the gateway to the Paga crocodile ponds and the Burkina Faso border.',
    image: img('photo-1500530855697-b586d89ba3ee'),
  },

  // ── Attractions ──────────────────────────────────────────────────────
  {
    name: 'Kwame Nkrumah Memorial Park', slug: 'kwame-nkrumah-memorial-park',
    town: 'Accra', region: 'Greater Accra', category: 'Heritage & History',
    placeType: 'Attraction', lat: 5.5486, lng: -0.2065, priority: 'Very High', featured: true,
    about: "A memorial garden and museum dedicated to Ghana's founding president, built on the site where he declared independence in 1957.",
    image: wiki('Kwame_Nkrumah_Memorial_Park.jpg'),
  },
  {
    name: 'Cape Coast Castle', slug: 'cape-coast-castle',
    town: 'Cape Coast', region: 'Central', category: 'Heritage & History',
    placeType: 'Attraction', lat: 5.1036, lng: -1.2412, priority: 'Very High', featured: true,
    about: 'A UNESCO-listed castle and former slave-trade fort whose dungeons and Door of No Return anchor Ghana\'s Atlantic heritage trail.',
    image: wiki('Cape_Coast_Castle.jpg'),
  },
  {
    name: 'Elmina Castle', slug: 'elmina-castle',
    town: 'Elmina', region: 'Central', category: 'Heritage & History',
    placeType: 'Attraction', lat: 5.0838, lng: -1.3481, priority: 'Very High', featured: true,
    about: 'St. George\'s Castle, first raised by the Portuguese in 1482 and the oldest European building in sub-Saharan Africa.',
    image: wiki('Elmina_Castle.jpg'),
  },
  {
    name: 'Kakum National Park', slug: 'kakum-national-park',
    town: 'Cape Coast', region: 'Central', category: 'Nature & Wildlife',
    placeType: 'Attraction', lat: 5.35, lng: -1.3833, priority: 'Very High', featured: true,
    about: 'A coastal rainforest reserve best known for its 350-metre canopy walkway, with forest elephants and more than 250 bird species below.',
    image: wiki('Kakum_National_Park.jpg'),
  },
  {
    name: 'Mole National Park', slug: 'mole-national-park',
    town: 'Damongo', region: 'Savannah', category: 'Nature & Wildlife',
    placeType: 'Attraction', lat: 9.2667, lng: -1.9333, priority: 'High', featured: true,
    about: 'Ghana\'s largest national park, with walking safaris past elephants, antelope and the escarpment pools at Motel Mole.',
    image: wiki('Mole_National_Park.jpg'),
  },
  {
    name: 'Wli Waterfalls', slug: 'wli-waterfalls',
    town: 'Hohoe', region: 'Volta', category: 'Nature & Wildlife',
    placeType: 'Attraction', lat: 7.1333, lng: 0.5833, priority: 'High', featured: true,
    about: 'The tallest waterfall in West Africa, reached by a forest walk from the village of Wli Agorviefe.',
    image: img('photo-1501785888041-af3ef285b470'),
  },
  {
    name: 'Boti Falls', slug: 'boti-falls',
    town: 'Boti', region: 'Eastern', category: 'Nature & Wildlife',
    placeType: 'Attraction', lat: 6.1833, lng: -0.2833, priority: 'Medium',
    about: 'Twin falls in the Eastern Region that merge into one after heavy rain, with a short descent of around 250 steps.',
    image: img('photo-1501785888041-af3ef285b470'),
  },
  {
    name: 'Aburi Botanical Gardens', slug: 'aburi-botanical-gardens',
    town: 'Aburi', region: 'Eastern', category: 'Nature & Parks',
    placeType: 'Attraction', lat: 5.85, lng: -0.1833, priority: 'Medium',
    about: 'A cool ridge-top garden laid out in 1890, with century-old trees, palms and a easy loop walk above the Accra plains.',
    image: img('photo-1441974231531-c6227db76b6e'),
  },
  {
    name: 'Lake Bosomtwe', slug: 'lake-bosomtwe',
    town: 'Abono', region: 'Ashanti', category: 'Nature & Wildlife',
    placeType: 'Attraction', lat: 6.5, lng: -1.4167, priority: 'Medium',
    about: 'A meteorite crater lake ringed by Ashanti villages, popular for quiet lakeside stays and canoe trips at Abono.',
    image: img('photo-1507525428034-b723cf961d3e'),
  },
  {
    name: 'Makola Market', slug: 'makola-market',
    town: 'Accra', region: 'Greater Accra', category: 'Shopping',
    placeType: 'Attraction', lat: 5.5462, lng: -0.2076, priority: 'High',
    about: 'Accra\'s vast open-air market, where cloth, produce, beads and household goods spill through lanes just north of the CBD.',
    image: img('photo-1519501025264-65ba15a82390'),
  },
  {
    name: 'Manhyia Palace', slug: 'manhyia-palace',
    town: 'Kumasi', region: 'Ashanti', category: 'Heritage & History',
    placeType: 'Attraction', lat: 6.7, lng: -1.6167, priority: 'High',
    about: 'The seat of the Asantehene, with a museum covering the kingdom\'s history, regalia and the legacies of Yaa Asantewaa and Prempeh I.',
    image: img('photo-1516026672322-bc52d61a55d5'),
  },
  {
    name: 'Independence Square', slug: 'independence-square',
    town: 'Accra', region: 'Greater Accra', category: 'Sights & Landmarks',
    placeType: 'Attraction', lat: 5.5487, lng: -0.1928, priority: 'High',
    about: 'Accra\'s ceremonial seafront square, with the Independence Arch, the Black Star Gate and the Eternal Flame.',
    image: img('photo-1519501025264-65ba15a82390'),
  },
  {
    name: 'Larabanga Mosque', slug: 'larabanga-mosque',
    town: 'Larabanga', region: 'Savannah', category: 'Heritage & History',
    placeType: 'Attraction', lat: 9.2167, lng: -1.8167, priority: 'Medium',
    about: 'A 15th-century Sudano-Sahelian mosque of mud and timber, said to be the oldest in Ghana and a stop on the route to Mole.',
    image: img('photo-1500530855697-b586d89ba3ee'),
  },
  {
    name: 'Paga Crocodile Ponds', slug: 'paga-crocodile-ponds',
    town: 'Paga', region: 'Upper East', category: 'Nature & Wildlife',
    placeType: 'Attraction', lat: 10.9833, lng: -0.8, priority: 'Standard',
    about: 'Sacred ponds where Nile crocodiles are considered guardians of the community, a short drive from the Burkina Faso border.',
    image: img('photo-1549366021-9f761d450615'),
  },
  {
    name: 'Mount Afadja (Afadjato)', slug: 'mount-afadja',
    town: 'Gbledi', region: 'Volta', category: 'Nature & Wildlife',
    placeType: 'Attraction', lat: 7.0167, lng: 0.6, priority: 'Medium',
    about: 'Ghana\'s highest peak at 885 metres, climbed on a steep forest trail from Gbledi Gbogame in around two hours.',
    image: img('photo-1506905925346-21bda4d32df4'),
  },
];

/**
 * Link the existing demo tours to the places they visit. Keys are tour titles;
 * values are seeded place names.
 */
const TOUR_META = {
  'Volta Waterfall Hike': {
    places: ['Wli Waterfalls', 'Mount Afadja (Afadjato)'],
    price: 95, rating: 4.8, reviews: 34, durationMinutes: 480,
    image: 'photo-1501785888041-af3ef285b470',
  },
  'Accra City Highlights Tour': {
    places: ['Kwame Nkrumah Memorial Park', 'Makola Market', 'Independence Square'],
    price: 75, rating: 4.7, reviews: 51, durationMinutes: 300,
    image: 'photo-1519501025264-65ba15a82390',
  },
  'Kakum Canopy Walk Adventure': {
    places: ['Kakum National Park', 'Cape Coast Castle'],
    price: 110, rating: 4.9, reviews: 88, durationMinutes: 420,
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Canopy_walkway_in_Kakum_National_Park.jpg?width=1400',
    photo2: 'https://commons.wikimedia.org/wiki/Special:FilePath/Kakum_National_Park.jpg?width=1400',
  },
  'Aburi Botanical Gardens Escape': {
    places: ['Aburi Botanical Gardens'],
    price: 65, rating: 4.6, reviews: 22, durationMinutes: 240,
    image: 'photo-1506466010722-395aa2bef877',
  },
  'Kumasi Cultural Weekend': {
    places: ['Manhyia Palace', 'Lake Bosomtwe'],
    price: 240, rating: 4.8, reviews: 41, durationMinutes: 2880,
    image: 'photo-1516026672322-bc52d61a55d5',
  },
  'Cape Coast Castle Day Trip': {
    places: ['Cape Coast Castle', 'Elmina Castle'],
    price: 120, rating: 4.9, reviews: 63, durationMinutes: 540,
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Cape_Coast_Castle.jpg?width=1400',
    photo2: 'https://commons.wikimedia.org/wiki/Special:FilePath/Elmina_Castle.jpg?width=1400',
  },
};

function tourImage(value) {
  return value.startsWith('http')
    ? value
    : `https://images.unsplash.com/${value}?auto=format&fit=crop&w=1400&q=80`;
}

/** The storefront card reads price/rating off the tour blob, not the columns. */
function pricingFor(price) {
  return {
    travelerDetails: {
      pricingModel: 'perPerson',
      pricingApproach: 'dependsOnAge',
      pricingCategories: [
        { name: 'Adult', price },
        { name: 'Child', price: Math.round(price * 0.6) },
      ],
    },
    pricingSchedules: { currency: 'USD' },
  };
}

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function rowFor(place) {
  return {
    name: place.name,
    slug: place.slug || slugify(place.name),
    town: place.town,
    region: place.region,
    category: place.category,
    placeType: place.placeType,
    about: place.about,
    latitude: place.lat,
    longitude: place.lng,
    heroImage: place.image,
    heroImageSource: 'manual',
    priority: place.priority || 'Standard',
    isFeatured: !!place.featured,
    status: 'ACTIVE',
  };
}

async function main() {
  console.log('=== Places demo seed ===');
  console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`);
  console.log(`Places: ${PLACES.length} (${PLACES.filter((p) => p.placeType === 'Attraction').length} attractions)`);

  const prisma = require('../src/core/services/prismaClient');
  const { cheapestRetailPrice } = require('../src/core/services/tourHelpers');

  let created = 0;
  let updated = 0;

  for (const place of PLACES) {
    let data = rowFor(place);
    // Match by slug first: the live catalogue can hold the same slug under a
    // different display name, and a blind create would trip the unique index.
    let existing = await prisma.attraction.findFirst({
      where: { slug: place.slug },
      select: { id: true },
    });
    if (!existing) {
      existing = await prisma.attraction.findFirst({
        where: { name: place.name },
        select: { id: true },
      });
      // Matched by name only: keep the row's existing slug so this update
      // cannot collide with another place that already owns the demo slug.
      if (existing) {
        const { slug, ...rest } = data;
        data = rest;
      }
    }
    if (APPLY) {
      if (existing) {
        await prisma.attraction.update({ where: { id: existing.id }, data });
        updated++;
      } else {
        console.log(`  + create ${place.name} (${place.slug})`);
        await prisma.attraction.create({ data });
        created++;
      }
    } else {
      existing ? updated++ : created++;
    }
  }

  console.log(`  Attractions ${APPLY ? 'written' : 'would be written'}: ${created} created, ${updated} updated`);

  // Link demo tours → places.
  let linked = 0;
  for (const [title, meta] of Object.entries(TOUR_META)) {
    const tour = await prisma.tour.findFirst({ where: { title }, select: { id: true, attractions: true } });
    if (!tour) {
      console.log(`  ! tour not found: ${title}`);
      continue;
    }
    if (APPLY) {
      await prisma.tour.update({
        where: { id: tour.id },
        data: {
          attractions: meta.places,
          coverPhoto: tourImage(meta.image),
          photos: [
            tourImage(meta.image),
            tourImage(meta.photo2 || 'photo-1507525428034-b723cf961d3e'),
          ],
          schedulesAndPricing: pricingFor(meta.price),
          averageRating: meta.rating,
          reviewCount: meta.reviews,
          durationMinutes: meta.durationMinutes,
        },
      });
    }
    linked++;
  }
  console.log(`  Tours ${APPLY ? 'linked' : 'would be linked'}: ${linked}`);

  // Recompute the cached Place stats from the live tours.
  if (APPLY) {
    for (const place of PLACES) {
      const tours = await prisma.tour.findMany({
        where: {
          status: 'ACTIVE',
          OR: [
            { attractions: { has: place.name } },
            ...(place.placeType === 'Major City' ? [{ city: { equals: place.town, mode: 'insensitive' } }] : []),
          ],
        },
        select: { averageRating: true, reviewCount: true, totalBookings: true, schedulesAndPricing: true },
      });
      const count = tours.length;
      const rated = tours.filter((t) => t.averageRating != null);
      const avgRating = rated.length
        ? Math.round((rated.reduce((sum, t) => sum + Number(t.averageRating), 0) / rated.length) * 10) / 10
        : null;
      const totalBookings = tours.reduce((sum, t) => sum + (t.totalBookings || 0), 0);
      const prices = tours
        .map((t) => cheapestRetailPrice(t.schedulesAndPricing))
        .filter((p) => p != null);
      const startingPrice = prices.length ? Math.min(...prices) : null;
      await prisma.attraction.updateMany({
        where: { OR: [{ name: place.name }, { slug: place.slug }] },
        data: { tourCount: count, avgRating, totalBookings, startingPrice, lastComputedAt: new Date() },
      });
    }
    console.log('  Stats recomputed from live tours');
  }

  if (!APPLY) console.log('\n(dry run — nothing written)');
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
