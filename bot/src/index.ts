import { config } from 'dotenv';
import { cert, initializeApp, type ServiceAccount } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import puppeteer from 'puppeteer';

import { extractPriceTable, type RawTable } from './extract.js';
import { mergeStations, parsePriceTable } from './parse.js';
import type { GasStation, PriceData } from './types.js';
import { validateRun, type SourceReport } from './validate.js';

// Load environment variables
config();

// Initialize Firebase Admin
const saVarName = process.env['FIREBASE_ADMIN_SDK'] ? 'FIREBASE_ADMIN_SDK' : 'FIREBASE_SERVICE_ACCOUNT';
const saVar = process.env['FIREBASE_ADMIN_SDK'] ?? process.env['FIREBASE_SERVICE_ACCOUNT'] ?? process.env['FIREBASE_SERVICE_ACCOUNT_KRUGOU_BENSA'];
const projectVar = process.env['VITE_FIREBASE_PROJECT_ID'] ?? process.env['FIREBASE_PROJECT_ID'];

if (saVar) {
  try {
    const saJson = JSON.parse(saVar) as ServiceAccount & {
      project_id?: string;
    };
    const projectId = saJson.projectId ?? saJson.project_id ?? projectVar;

    initializeApp({
      credential: cert(saJson),
      projectId: projectId,
    });
    console.log(`🔥 Firebase Admin initialized using ${saVarName} for project: ${projectId ?? 'unknown'}`);
  } catch (err) {
    console.error(`❌ Failed to parse ${saVarName}:`, err);
    initializeApp();
  }
} else {
  console.log(`⚠️ No service account variable found. Using default credentials and project: ${projectVar ?? 'detected'}`);
  initializeApp({
    projectId: projectVar,
  });
}

const db = getFirestore();

const TARGET_URLS = [
  'https://polttoaine.net/index.php?t=PK-Seutu',
  'https://polttoaine.net/index.php?cmd=20kalleinta',
  'https://polttoaine.net/index.php?cmd=20halvinta',
  'https://polttoaine.net/index.php?t=Seina_joen_seutu',
  'https://polttoaine.net/index.php?t=Porin_seutu',
  'https://polttoaine.net/index.php?t=Jyva_skyla_n_seutu',
  'https://polttoaine.net/index.php?t=Oulun_seutu',
  'https://polttoaine.net/index.php?t=Tampereen_seutu',
  'https://polttoaine.net/index.php?t=Turun_seutu',
];

/**
 * Helper to pause execution
 */
const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));

/**
 * Generic city-centre point (Espoo). Geocoding that lands here means Nominatim
 * matched only the city, not the station, so the coordinates are unusable.
 */
const CITY_CENTRE_FALLBACKS: ReadonlyArray<{ lat: number; lon: number }> = [
  { lat: 60.2055, lon: 24.6559 }, // Espoo
];

function isUsableCoord(c: { lat: number; lon: number } | undefined | null): c is { lat: number; lon: number } {
  if (!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) return false;
  if (c.lat === 0 && c.lon === 0) return false;
  return !CITY_CENTRE_FALLBACKS.some(
    (f) => Math.abs(f.lat - c.lat) < 0.0005 && Math.abs(f.lon - c.lon) < 0.0005,
  );
}

/**
 * Helper to fetch GPS coordinates using OpenStreetMap's Nominatim API.
 */
async function geocodeAddress(
  address: string,
  city: string,
): Promise<{ lat: number; lon: number } | null> {
  // Strip brand names from the beginning of the address to improve geocoding accuracy
  let cleanStreet = address
    .replace(/^(ABC|Neste|St1|Shell|SEO|Teboil|Gulf|ST1|NESTE|SHELL|TEBOIL|GULF)\s*/i, '')
    .replace(/^(ABC Deli|ABC Automaatti|Neste K|Neste Express)\s*/i, '')
    .replace(/\([^)]+\)/g, '')
    .replace(/110-tie/gi, '')
    .replace(/Kehä\s*(I|II|III|\d+)/gi, '');

  const streetRegex =
    /[A-Za-zäöåÄÖÅ-]+(?:tie|katu|kuja|väylä|kaari|polku|rinne|ranta|raitti|aukio|kallio|mäki|puisto|piha|portti|ahde|lehto|niitty|metsä|kuusi|männistö|kylä|lahti|niemi|luoma|saari|notko|penger)\s+\d+[a-zA-Z]?/i;
  const streetMatch = streetRegex.exec(cleanStreet);

  if (streetMatch) {
    cleanStreet = streetMatch[0].trim();
  } else {
    const parts = cleanStreet.split(',');
    cleanStreet = (parts.find((p) => /\d/.test(p)) ?? parts[0]).trim();
  }

  // Postal code (e.g. "02270") helps Nominatim pick the right street when the city name alone does not
  const postcode = address.match(/\b(\d{5})\b/)?.[1];

  // Try the most specific query first, then a postcode-based one as a fallback
  const queries = [
    `${cleanStreet}, ${city}, Finland`,
    postcode ? `${cleanStreet}, ${postcode} ${city}, Finland` : null,
  ].filter((q): q is string => q !== null);

  for (const q of queries) {
    const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=1&addressdetails=1`;

    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'BensaTrackerBot/1.0 (BensaTracker PWA)',
        },
      });

      if (!response.ok) continue;

      const data = (await response.json()) as any[];
      if (data.length === 0) continue;

      const result = data[0];

      // Reject city/boundary-level matches: they are not the station's location
      const isCityLevel =
        result.class === 'boundary' ||
        ['city', 'town', 'village', 'municipality', 'county', 'state'].includes(result.addresstype);
      if (isCityLevel) {
        console.warn(`[Geocode Warning] City-level result for "${q}" (${result.addresstype}), trying next query`);
        continue;
      }

      // Basic city verification if possible
      const foundCity = result.address?.city || result.address?.town || result.address?.village || result.address?.municipality || '';
      if (foundCity && city.toLowerCase() !== foundCity.toLowerCase()) {
        console.warn(`[Geocode Warning] City mismatch for ${address} in ${city}: Found ${foundCity}`);
      }

      const coords = { lat: parseFloat(result.lat), lon: parseFloat(result.lon) };
      if (isUsableCoord(coords)) return coords;
    } catch (err) {
      console.error(`[Geocode Error] for ${address}, ${city}:`, err);
    }
  }

  return null;
}

/**
 * Scrapes every source page. Returns the merged stations and a per-page report,
 * so a page that failed or changed layout is visible instead of silently skipped.
 */
async function scrapeGasPrices(now: Date): Promise<{ stations: GasStation[]; sources: SourceReport[] }> {
  console.log('📡 Launching browser...');
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const groups: GasStation[][] = [];
  const sources: SourceReport[] = [];
  // Serialised once and run in the page: the extractor must not depend on anything outside itself
  const extractScript = `(${extractPriceTable.toString()})(document)`;

  try {
    for (const url of TARGET_URLS) {
      console.log(`🌐 Navigating to ${url}...`);
      const page = await browser.newPage();
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForSelector('#Hinnat table', { timeout: 10000 }).catch(() => null);

        const table = (await page.evaluate(extractScript)) as RawTable;
        const result = parsePriceTable(table, url, now);
        if (result.undatedRows > 0) {
          console.warn(`   ⚠️ ${result.undatedRows} rows without a readable date on ${url}`);
        }
        console.log(`   ✅ ${result.stations.length} stations`);
        groups.push(result.stations);
        sources.push({ url, stationCount: result.stations.length, errors: result.errors });
      } catch (err) {
        console.error(`❌ Failed to scrape ${url}:`, err);
        sources.push({ url, stationCount: 0, errors: [] });
      } finally {
        await page.close();
      }
      await delay(1000);
    }
  } finally {
    await browser.close();
  }

  return { stations: mergeStations(groups), sources };
}

/** The last published data, used as the baseline for sanity checks. */
function readPreviousData(path: string): PriceData | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as PriceData;
  } catch (err) {
    console.warn('⚠️ Could not read previous prices.json, sanity checks will run without a baseline:', err);
    return null;
  }
}

/**
 * Maps the scraped stations and adds real GPS coordinates.
 * Uses Firestore as a cache to avoid redundant geocoding.
 */
async function processStationsWithGeocoding(scrapedStations: GasStation[]): Promise<GasStation[]> {
  console.log('🔎 Loading existing stations from Firestore for coordinate cache and userFixed check...');
  const cache: Partial<Record<string, { lat: number; lon: number; userFixed?: boolean }>> = {};

  try {
    const snapshot = await db.collection('stations').get();
    snapshot.forEach((doc) => {
      const data = doc.data();
      const key = `${String(data['name']).trim()}-${String(data['city']).trim()}`.toLowerCase();
      const cacheVal = { 
        lat: Number(data['lat']), 
        lon: Number(data['lon']),
        userFixed: data['userFixed'] === true
      };
      cache[key] = cacheVal;
      cache[doc.id] = cacheVal;
    });
    console.log(`✅ Cached data for ${Object.keys(cache).length} stations.`);
  } catch (err) {
    console.warn('⚠️ Could not load cache from Firestore, will geocode everything:', err);
  }

  const processed: GasStation[] = [];
  console.log(
    `🌍 Processing ${scrapedStations.length} stations...`,
  );

  for (let i = 0; i < scrapedStations.length; i++) {
    const station = scrapedStations[i];
    const cacheKey = `${station.name.trim()}-${station.city.trim()}`.toLowerCase();
    const cachedEntry = cache[station.id] || cache[cacheKey];

    if (cachedEntry?.userFixed) {
      // Use fixed coordinates and mark as userFixed to protect from future overwrites
      station.lat = cachedEntry.lat;
      station.lon = cachedEntry.lon;
      station.userFixed = true;
      console.log(`[${i + 1}/${scrapedStations.length}] 📌 Keeping fixed GPS and details: ${cachedEntry.userFixed ? 'LOCKED ' : ''}${station.name}`);
    } else if (cachedEntry && isUsableCoord(cachedEntry)) {
      station.lat = cachedEntry.lat;
      station.lon = cachedEntry.lon;
    } else {
      // No cache, or cached coordinates are bad (city centre / 0,0): geocode again
      if (cachedEntry) {
        console.log(`[${i + 1}/${scrapedStations.length}] ♻️  Cached coords unusable for ${station.name}, re-geocoding`);
      }
      const rawAddress = station.address;
      console.log(`[${i + 1}/${scrapedStations.length}] 🛰️  Geocoding: ${rawAddress}, ${station.city}`);
      const coords = await geocodeAddress(rawAddress, station.city);

      if (coords) {
        station.lat = coords.lat;
        station.lon = coords.lon;
        cache[cacheKey] = coords;
      } else {
        console.warn(`[Geocode] No usable coordinates found for ${station.name}`);
      }
      await delay(1200);
    }

    processed.push(station);
  }

  return processed;
}

/**
 * Saves station data to Firestore.
 */
async function saveToFirestore(stations: GasStation[]): Promise<void> {
  console.log(`🔥 Saving ${stations.length} stations to Firestore (with history)...`);

  const batchSize = 400;
  const timestamp = FieldValue.serverTimestamp();

  for (let i = 0; i < stations.length; i += batchSize) {
    const batch = db.batch();
    const currentBatch = stations.slice(i, i + batchSize);

    currentBatch.forEach((station) => {
      const stationRef = db.collection('stations').doc(station.id);
      
      // Determine what to save based on userFixed status
      const updateData: any = {
        ...station,
        lastUpdated: timestamp,
        updatedAtStr: new Date().toISOString(),
      };
      
      if (station.userFixed) {
        // Omit overriding manually fixed metadata
        delete updateData.name;
        delete updateData.brand;
        delete updateData.address;
        delete updateData.city;
        delete updateData.lat;
        delete updateData.lon;
      }
      
      batch.set(
        stationRef,
        updateData,
        { merge: true },
      );

      const historyRef = db.collection('price_history').doc();
      batch.set(historyRef, {
        stationId: station.id,
        stationName: station.name,
        city: station.city,
        brand: station.brand,
        prices: station.prices,
        timestamp: timestamp,
        sourceUrl: station.sourceUrl,
      });
    });

    await batch.commit();
    console.log(`   ✅ Committed batch ${Math.floor(i / batchSize) + 1}`);
  }

  // Save aggregate averages for the entire run
  console.log('📊 Saving run aggregates to price_averages...');
  const stats = {
    sum95: 0, count95: 0,
    sum98: 0, count98: 0,
    sumDiesel: 0, countDiesel: 0,
    sumRE85: 0, countRE85: 0,
  };

  stations.forEach(s => {
    s.prices.forEach(p => {
      if (p.type === '95') { stats.sum95 += p.price; stats.count95++; }
      else if (p.type === '98') { stats.sum98 += p.price; stats.count98++; }
      else if (p.type === 'diesel') { stats.sumDiesel += p.price; stats.countDiesel++; }
      else if (p.type === 're85') { stats.sumRE85 += p.price; stats.countRE85++; }
    });
  });

  const avg95 = stats.count95 > 0 ? stats.sum95 / stats.count95 : 0;
  const avg98 = stats.count98 > 0 ? stats.sum98 / stats.count98 : 0;
  const avgDiesel = stats.countDiesel > 0 ? stats.sumDiesel / stats.countDiesel : 0;
  const avgRE85 = stats.countRE85 > 0 ? stats.sumRE85 / stats.countRE85 : 0;

  await db.collection('price_averages').add({
    timestamp,
    avg95: Math.round(avg95 * 1000) / 1000,
    avg98: Math.round(avg98 * 1000) / 1000,
    avgDiesel: Math.round(avgDiesel * 1000) / 1000,
    avgRE85: Math.round(avgRE85 * 1000) / 1000,
    stationCount: stations.length,
    date: new Date().toISOString().split('T')[0]
  });
}

/**
 * Main entry point
 */
async function main(): Promise<void> {
  console.log('⛽ Bensa Scraper starting...');
  const now = new Date();
  const outputPath = resolve(import.meta.dirname, '..', '..', 'web', 'public', 'api', 'prices.json');

  try {
    const { stations: scraped, sources } = await scrapeGasPrices(now);
    console.log(`✅ Scraped total ${scraped.length} unique stations`);

    const validation = validateRun(scraped, sources, readPreviousData(outputPath), now);
    validation.warnings.forEach((w) => console.warn(`   ⚠️ ${w}`));

    if (!validation.ok) {
      validation.fatal.forEach((f) => console.error(`   🛑 ${f}`));
      console.error('❌ Sanity checks failed: keeping the last good data, nothing was saved.');
      await db.collection('scraper_runs').add({
        timestamp: FieldValue.serverTimestamp(),
        status: 'rejected',
        stationCount: scraped.length,
        reasons: validation.fatal,
        warnings: validation.warnings.slice(0, 50),
        sources,
      });
      process.exit(1);
    }

    const finalStations = await processStationsWithGeocoding(validation.stations);

    const output: PriceData = {
      lastUpdated: now.toISOString(),
      stations: finalStations,
    };

    try {
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf-8');
      console.log(`📁 Written to local JSON: ${outputPath}`);
    } catch (err) {
      console.warn('⚠️ Could not write to local JSON:', err);
    }

    await saveToFirestore(finalStations);

    await db.collection('scraper_runs').add({
      timestamp: FieldValue.serverTimestamp(),
      stationCount: finalStations.length,
      status: 'success',
      rejectedPrices: validation.rejectedPrices,
      warnings: validation.warnings.slice(0, 50),
      sources,
    });

    console.log('🎉 Done!');
  } catch (error) {
    console.error('❌ Scraping failed:', error);
    await db
      .collection('scraper_runs')
      .add({ timestamp: FieldValue.serverTimestamp(), status: 'failed', error: String(error) })
      .catch(() => undefined);
    process.exit(1);
  }
}

void main();
