#!/usr/bin/env node
/**
 * Import the TravioGhana 356-business directory CSV into Attraction +
 * AttractionVisitInfo.
 *
 * - Matches the 231 live places by name, with explicit aliases for the two
 *   directory rows whose names changed (Cape Three Points and lighthouse,
 *   Gallerie Saõk -> Gallerie Sqok).
 * - Creates the 125 remaining directory rows. Proposed / future-opening
 *   entries are stored as INACTIVE so the public Places API never lists them.
 * - Populates contact, hours, socials and editorial notes from the directory.
 * - Preserves existing curated name/slug/category/about on the live places.
 *
 * Dry run by default. Apply with --apply (writes a backup first).
 *
 * Usage:
 *   node --env-file=.env scripts/import-ghana-business-directory.js \
 *     --file=data/ghana-business-directory-356-2026-12-15.csv --apply
 */

const fs = require('fs')
const path = require('path')
const dotenv = require('dotenv')
dotenv.config({ path: path.resolve(__dirname, '../.env') })

const prisma = require('../src/core/services/prismaClient')
const cache = require('../src/core/services/cacheHelper')

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'ghana-business-directory-356-2026-12-15.csv')

const REGIONS = [
  'Greater Accra', 'Ashanti', 'Central', 'Eastern', 'Western', 'Western North',
  'Volta', 'Oti', 'Bono', 'Bono East', 'Ahafo', 'Northern', 'Savannah',
  'North East', 'Upper East', 'Upper West',
]
const REGION_PRIORITY = {
  'Greater Accra': 'Very High', Ashanti: 'High', Central: 'High',
  Western: 'Medium', Eastern: 'Medium', Volta: 'Medium', Bono: 'Medium',
  Northern: 'Medium', Oti: 'Medium', 'Bono East': 'Medium',
  Ahafo: 'Standard', Savannah: 'Standard', 'North East': 'Standard',
  'Upper East': 'Standard', 'Upper West': 'Standard', 'Western North': 'Standard',
}
const INACTIVE_STATUSES = new Set(['Proposed', 'Future opening'])

// Existing places whose directory label changed between exports.
const ALIAS_SLUG_BY_DIRECTORY_ID = {
  88: 'cape-three-points',
  133: 'gallerie-sqok',
}

const SLUG_OVERRIDES = {
  'Sankɔfa Gallery (Sankofa Gallery)': 'sankofa-gallery',
  'Game It Up • Takoradi Mall': 'game-it-up-takoradi-mall',
  'Game It Up • Atlantic Mall': 'game-it-up-atlantic-mall',
  '2027 watchlist • XSpace Centre': 'xspace-centre',
}

const CITY_REGION = {
  accra: 'Greater Accra', 'east legon': 'Greater Accra', osu: 'Greater Accra',
  labone: 'Greater Accra', cantonments: 'Greater Accra', spintex: 'Greater Accra',
  madina: 'Greater Accra', tema: 'Greater Accra', legon: 'Greater Accra',
  achimota: 'Greater Accra', gbawe: 'Greater Accra', weija: 'Greater Accra',
  pokuase: 'Greater Accra', kokrobite: 'Greater Accra', bortianor: 'Greater Accra',
  afienya: 'Greater Accra', adenta: 'Greater Accra', nima: 'Greater Accra',
  kaneshie: 'Greater Accra', 'atomic junction': 'Greater Accra',
  shiashie: 'Greater Accra', sakumono: 'Greater Accra', teshie: 'Greater Accra',
  kumasi: 'Ashanti', 'cape coast': 'Central', elmina: 'Central',
  aburi: 'Eastern', akosombo: 'Eastern', koforidua: 'Eastern',
  takoradi: 'Western', 'sekondi-takoradi': 'Western', busua: 'Western',
  ho: 'Volta', wa: 'Upper West', tamale: 'Northern', bolgatanga: 'Upper East',
  sunyani: 'Bono', techiman: 'Bono East', winneba: 'Central',
}

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1 } else inQuotes = false
      } else field += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      row.push(field); field = ''
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
    } else field += ch
  }
  row.push(field)
  if (row.length > 1 || row[0] !== '') rows.push(row)
  if (rows.length === 0) return []
  const header = rows[0].map((h) => h.trim())
  return rows.slice(1).map((cells) => {
    const record = {}
    header.forEach((key, index) => { record[key] = (cells[index] || '').trim() })
    return record
  })
}

function clean(value) {
  const text = String(value ?? '').trim()
  return text || null
}

function normName(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ɔ/g, 'o')
    .replace(/ɛ/g, 'e')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function slugify(name) {
  if (SLUG_OVERRIDES[name]) return SLUG_OVERRIDES[name]
  return String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ɔ/g, 'o')
    .replace(/ɛ/g, 'e')
    .replace(/[’']/g, '')
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' plus ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function titleCaseCategory(value) {
  return value
    .split(/\s+/)
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
    .join(' ')
}

function mapCategory(rawCategory, name, notes = '') {
  const raw = String(rawCategory || '').toLowerCase()
  const nameLower = String(name || '').toLowerCase()
  const notesLower = String(notes || '').toLowerCase()
  const text = `${raw} ${nameLower}`
  const has = (re) => re.test(text) || re.test(notesLower)
  if (/beach|coast|waterfront|lagoon|harbour|harbor|working port|port authority|island/.test(raw)
    || /surface beach|sakumono beach|fishing harbour|port of /.test(nameLower)) return 'Beaches & Waterfronts'
  if (has(/museum|historical landmark|historic|heritage|fort|castle|palace|mosque|church|cathedral|basilica|shrine|memorial|monument|mausoleum|government|parliament|supreme court|post office|lighthouse|slave|statue|\barch\b|prayer/)) return 'Heritage & History'
  if (has(/art gallery|art dealer|art center|art centre|cultural center|cultural centre|\bcraft\b|souvenir|design studio|fashion|chocolate|gallery|\bstudios?\b|\barts?\b|perfume workshop|artist/)) return 'Arts, Crafts & Culture'
  if (has(/\bmarket\b/)) return 'Arts, Crafts & Culture'
  if (has(/zipline|surf shop|surfing|skatepark|skate|adventure|video arcade|amusement|water park|go-kart|raceway|paragliding/)) return 'Adventure & Surf'
  if (has(/shopping mall|hypermarket|\bstore\b|\bshop\b|boutique|stadium|athletic|sports complex|leisure center|recreation center|playground|event venue|resort|hotel|cinema|airport|transport|conference|visitor center|book store|\bpark\b|educational|hands-on|campus|sky viewing|astronomy/)) return 'Family & Recreation'
  if (has(/national park|forest|botanical|gardens?|waterfall|\bfalls\b|reserve|sanctuary|wildlife|escarpment|grotto|monkey|lake|\btree\b|nature/)) return 'Nature & Wildlife'
  if (has(/^tourist attraction$|^attraction/)) return 'Places to Visit'
  const first = String(rawCategory || '').split(',')[0].trim()
  return first ? titleCaseCategory(first) : 'Places to Visit'
}

function regionName(value) {
  const text = String(value || '').replace(/\s+Region$/i, '').trim().toLowerCase()
  return REGIONS.find((region) => region.toLowerCase() === text) || null
}

function parseTownRegion(areaAndRegion, address) {
  const area = String(areaAndRegion || '').trim()
  const parts = area.split(/\s*•\s*/).map((part) => part.trim()).filter(Boolean)
  const left = parts[0] || ''
  const right = parts[1] || ''
  let region = regionName(right) || null
  let town = null

  if (left && !/^ghana$/i.test(left)) {
    const isRegionLabel = /region$/i.test(left) && regionName(left)
    if (!isRegionLabel) {
      let cleanedLeft = left.replace(/^near\s+/i, '').replace(/\s+area$/i, '').trim()
      const commaParts = cleanedLeft.split(',').map((part) => part.trim()).filter(Boolean)
      town = commaParts[commaParts.length - 1] || cleanedLeft
      town = town.replace(/^near\s+/i, '').trim()
      if (/^greater\s+/i.test(town)) town = town.replace(/^greater\s+/i, '').trim()
      if (/^\d/.test(town) || /\b(street|road|avenue|ave|close|crescent|lane)\b/i.test(town)) {
        const fallbackRight = right && !regionName(right) ? right : null
        const addrParts = String(address || '').split(',').map((part) => part.trim())
          .filter((part) => part && !/^ghana$/i.test(part))
        town = fallbackRight || (addrParts.length ? addrParts[addrParts.length - 1] : null)
      }
    }
  }

  if (!town) {
    const addr = String(address || '').split(',').map((part) => part.trim())
      .filter((part) => part && !/^ghana$/i.test(part))
    if (addr.length > 0) town = addr[addr.length - 1]
  }

  if (!region && right && CITY_REGION[right.toLowerCase()]) region = CITY_REGION[right.toLowerCase()]
  if (!region && left && CITY_REGION[left.toLowerCase()]) region = CITY_REGION[left.toLowerCase()]
  if (!region && town && CITY_REGION[town.toLowerCase()]) region = CITY_REGION[town.toLowerCase()]
  if (!region && address) {
    for (const [city, mapped] of Object.entries(CITY_REGION)) {
      if (new RegExp(`\\b${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(address)) {
        region = mapped
        break
      }
    }
  }
  if (!region) {
    const haystack = `${area} ${address || ''}`
    region = REGIONS.find((candidate) => new RegExp(`\\b${candidate}\\b`, 'i').test(haystack)) || null
  }
  if (town && region && normName(town) === normName(region)) town = null
  if (town && /^(future opening|new premises pending confirmation|select the .*|confirm the .*)$/i.test(town)) town = null

  return { town: clean(town), region: clean(region) }
}

function buildVisitInfo(row) {
  const phone = clean(row.Phone)
  const otherPhone = clean(row['Other phone'])
  const email = clean(row.Email) || clean(row['Other email'])
  const hoursRaw = clean(row['Hours or access • Ghana time'])
  const hours = hoursRaw && !/^unconfirmed$/i.test(hoursRaw) ? hoursRaw : null
  const hoursStatus = clean(row['24-hour status'])
  const hoursBasis = clean(row['Hours basis'])
  const advisoryParts = []
  if (hoursBasis && !/^unconfirmed$/i.test(hoursBasis)) advisoryParts.push(`Hours basis: ${hoursBasis}.`)
  if (hoursStatus && !/^unverified$/i.test(hoursStatus)) advisoryParts.push(hoursStatus)

  const checkedRaw = clean(row['Research date'])
  const checkedDate = checkedRaw ? new Date(checkedRaw) : null
  const data = {
    phone: phone || otherPhone,
    alternativePhone: phone && otherPhone ? otherPhone : null,
    email,
    website: clean(row['Website on file']),
    address: clean(row['Listed address']),
    googleMapsUrl: clean(row['Google Maps']),
    hours,
    hoursStatus,
    hoursAdvisory: advisoryParts.length ? advisoryParts.join(' ') : null,
    background: clean(row['Background and visit notes']),
    facebook: clean(row.Facebook),
    instagram: clean(row.Instagram),
    curatedId: `ghana-business-356:${row.ID}`,
    directoryCheckedOn: checkedDate && !Number.isNaN(checkedDate.getTime()) ? checkedDate : null,
  }
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value != null))
}

function parseDirectory(filePath) {
  const records = parseCsv(fs.readFileSync(filePath, 'utf8'))
  return records.filter((row) => row.ID && row.Place)
}

async function main() {
  const apply = process.argv.includes('--apply')
  const fileArg = process.argv.find((arg) => arg.startsWith('--file='))
  const filePath = path.resolve(fileArg ? fileArg.slice('--file='.length) : DEFAULT_FILE)
  if (!fs.existsSync(filePath)) throw new Error(`Directory file not found: ${filePath}`)
  const records = parseDirectory(filePath)
  console.log(`[business-directory] ${records.length} rows from ${filePath}`)
  console.log(`[business-directory] mode: ${apply ? 'APPLY' : 'dry run'}`)

  const existing = await prisma.attraction.findMany({
    select: {
      id: true, name: true, slug: true, status: true, heroImage: true,
      visitInfo: true,
    },
  })
  const byName = new Map(existing.map((row) => [normName(row.name), row]))
  const bySlug = new Map(existing.map((row) => [row.slug, row]))
  const usedSlugs = new Set(existing.map((row) => row.slug))

  const updates = []
  const creates = []
  for (const row of records) {
    const aliasSlug = ALIAS_SLUG_BY_DIRECTORY_ID[row.ID]
    const match = (aliasSlug && bySlug.get(aliasSlug)) || byName.get(normName(row.Place)) || null
    const visit = buildVisitInfo(row)
    if (match) {
      updates.push({ attraction: match, row, visit })
      continue
    }
    const publishable = !INACTIVE_STATUSES.has((row['Directory status'] || '').trim())
    const area = parseTownRegion(row['Area and region'], row['Listed address'])
    let slug = slugify(row.Place)
    if (!slug) slug = `place-${row.ID}`
    if (usedSlugs.has(slug)) {
      let suffix = 2
      while (usedSlugs.has(`${slug}-${suffix}`)) suffix += 1
      slug = `${slug}-${suffix}`
    }
    usedSlugs.add(slug)
    const background = clean(row['Background and visit notes'])
    creates.push({
      row,
      slug,
      publishable,
      data: {
        name: row.Place,
        slug,
        town: area.town,
        region: area.region,
        category: mapCategory(row.Category, row.Place, row['Background and visit notes']),
        about: background,
        priority: REGION_PRIORITY[area.region] || 'Standard',
        placeType: null,
        status: publishable ? 'ACTIVE' : 'INACTIVE',
      },
      visit,
    })
  }

  const activeCreates = creates.filter((row) => row.publishable)
  const inactiveCreates = creates.filter((row) => !row.publishable)
  console.log(`[business-directory] update existing: ${updates.length} | create active: ${activeCreates.length} | create inactive: ${inactiveCreates.length}`)
  console.log(`[business-directory] after apply totals: total=${existing.length + creates.length} active=${existing.filter((row) => row.status === 'ACTIVE').length + activeCreates.length}`)
  for (const row of creates) {
    console.log(`  + ${row.publishable ? 'ACTIVE  ' : 'INACTIVE'} ${row.data.name} -> /places/${row.slug} [${row.data.category}] (${row.data.town || '—'}, ${row.data.region || '—'})`)
  }
  const noRegion = creates.filter((row) => !row.data.region)
  const noTown = creates.filter((row) => !row.data.town)
  console.log(`[business-directory] new rows missing region: ${noRegion.length}${noRegion.length ? ` (${noRegion.map((r) => r.data.name).join(', ')})` : ''}`)
  console.log(`[business-directory] new rows missing town: ${noTown.length}${noTown.length ? ` (${noTown.map((r) => r.data.name).join(', ')})` : ''}`)

  if (!apply) {
    console.log('[business-directory] dry run — rerun with --apply to write')
    return
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = path.join(__dirname, '..', 'data', 'backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const backupFile = path.join(backupDir, `ghana-business-directory-import-${stamp}.json`)
  const [attractions, visitInfo] = await Promise.all([
    prisma.attraction.findMany(),
    prisma.attractionVisitInfo.findMany(),
  ])
  fs.writeFileSync(backupFile, JSON.stringify({ attractions, visitInfo }, null, 2))
  console.log(`[business-directory] backup -> ${backupFile}`)

  let updatedVisits = 0
  for (const { attraction, visit } of updates) {
    const existingVisit = attraction.visitInfo
    if (existingVisit) {
      await prisma.attractionVisitInfo.update({ where: { attractionId: attraction.id }, data: visit })
    } else {
      await prisma.attractionVisitInfo.create({ data: { ...visit, attractionId: attraction.id } })
    }
    updatedVisits += 1
    if (updatedVisits % 50 === 0) console.log(`[business-directory] visit info ${updatedVisits} / ${updates.length}`)
  }

  let created = 0
  for (const row of creates) {
    const attraction = await prisma.attraction.create({ data: row.data })
    await prisma.attractionVisitInfo.create({ data: { ...row.visit, attractionId: attraction.id } })
    created += 1
  }

  await cache.invalidateKeys(['hp:place:*', 'hp:places:*']).catch(() => {})
  console.log('[business-directory] apply done:', JSON.stringify({
    createdActive: activeCreates.length,
    createdInactive: inactiveCreates.length,
    updatedVisits,
  }))
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(`[business-directory] failed: ${error.message}`)
      process.exitCode = 1
    })
    .finally(async () => {
      await prisma.$disconnect()
      process.exit(process.exitCode || 0)
    })
}

module.exports = { parseCsv, slugify, parseTownRegion, mapCategory, buildVisitInfo }
