import type { RawTable } from './extract.js';
import type { FuelPrice, GasStation } from './types.js';

const TIME_ZONE = 'Europe/Helsinki';

/** Column headers the parser relies on, in order, after the station column. */
const EXPECTED_HEADERS: ReadonlyArray<RegExp> = [/pvm/i, /95/, /98/, /^di/i];

export interface ParseResult {
  stations: GasStation[];
  /** Problems that make this page untrustworthy as a whole (e.g. layout change). */
  errors: string[];
  /** Station rows whose date cell could not be read; they fall back to scrape time. */
  undatedRows: number;
}

/** Year, month, day and hour of an instant, as seen on a Helsinki wall clock. */
function helsinkiParts(date: Date): { y: number; m: number; d: number; h: number; min: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute') };
}

/** The UTC instant at which a Helsinki wall clock shows the given date and hour. */
export function helsinkiTime(y: number, m: number, d: number, hour: number): Date {
  const wanted = Date.UTC(y, m - 1, d, hour);
  let guess = wanted - 2 * 3600_000; // Helsinki is UTC+2 or UTC+3
  for (let i = 0; i < 2; i++) {
    const p = helsinkiParts(new Date(guess));
    guess += wanted - Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
  }
  return new Date(guess);
}

/**
 * Turns the site's year-less "15.12." date into a timestamp.
 *
 * The site only shows day and month, so a date later than today (Helsinki time)
 * belongs to last year: on 2 January, "31.12." means the previous December.
 * Only the day is known, so the time is noon that day, or now if noon is still ahead.
 */
export function parseReportDate(text: string, now: Date): Date | null {
  const match = /^(\d{1,2})\.(\d{1,2})\.?(\d{2,4})?$/.exec(text.trim());
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const today = helsinkiParts(now);
  let year = match[3] ? Number(match[3].length === 2 ? `20${match[3]}` : match[3]) : today.y;
  if (!match[3] && (month > today.m || (month === today.m && day > today.d))) year -= 1;

  // Reject dates like 31.2. that Date.UTC would silently roll over
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;

  const noon = helsinkiTime(year, month, day, 12);
  return noon.getTime() > now.getTime() ? now : noon;
}

/** "1.826" → 1.826; "-", "" or anything unparsable → null. */
export function parsePrice(text: string): number | null {
  const cleaned = text.replace(/\*/g, '').replace(',', '.').trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return value > 0 ? value : null;
}

/**
 * Splits "ABC Deli, Tapiola Kalevalantie 3 (E85 1.649), Kehä I" into brand and address.
 * The brand is the first word before the first comma, so "ABC Deli" and
 * "Neste Oil Express" group under "ABC" and "Neste".
 */
export function splitStationText(text: string): { brand: string; address: string } {
  const comma = text.indexOf(',');
  const head = (comma === -1 ? text : text.slice(0, comma)).trim();
  const rest = comma === -1 ? '' : text.slice(comma + 1);
  const brand = head.split(/\s+/)[0] ?? '';
  const address = rest
    .replace(/\([^)]*\)/g, '') // annotations: (E85 1.649), (*E99+), (E18)
    .replace(/\s+,/g, ',')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,;:]+|[\s,;:]+$/g, '')
    .trim();
  return { brand, address: address || head };
}

/** E85 price embedded in the station name, e.g. "(E85 1.369)" or the older "(Re85 1.384)". */
function parseEthanolPrice(text: string): number | null {
  const match = /\((?:Re|E)85\s+([0-9.,]+)\)/i.exec(text);
  return match ? parsePrice(match[1]) : null;
}

/**
 * Stable id for a station without a polttoaine.net map id: derived from city and name.
 * Annotations like "(E85 1.671)" are dropped first, since they change with the price.
 */
export function fallbackStationId(city: string, name: string): string {
  const stableName = name.replace(/\([^)]*\)/g, ' ');
  const slug = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  return `station-x-${slug(city)}-${slug(stableName)}`.slice(0, 120);
}

/**
 * Interprets one extracted price table. Handles both page layouts:
 * - region pages: a city header row (single bold cell spanning 5 columns), then station rows
 *   with a "show on map" link carrying the station id;
 * - top-20 pages: each row starts with a city link, and there are no map ids.
 */
export function parsePriceTable(table: RawTable, sourceUrl: string, now: Date): ParseResult {
  const errors: string[] = [];
  const stations: GasStation[] = [];
  let undatedRows = 0;

  const headerTail = table.headers.slice(1);
  const headersOk =
    headerTail.length === EXPECTED_HEADERS.length &&
    EXPECTED_HEADERS.every((re, i) => re.test(headerTail[i]));
  if (!headersOk) {
    errors.push(`Unexpected table headers on ${sourceUrl}: ${JSON.stringify(table.headers)}`);
    return { stations, errors, undatedRows };
  }

  let currentCity = '';
  for (const row of table.rows) {
    if (row.cellCount === 1 && row.firstColSpan === 5) {
      if (row.boldText) currentCity = row.boldText;
      continue;
    }
    if (row.cellCount !== 5 || /keskihinnat/i.test(row.firstClass)) continue;

    const name = row.stationText.replace(/^[\s,]+/, '');
    const city = row.cityLink || currentCity;
    if (!name || !city) continue;

    const reported = parseReportDate(row.values[0] ?? '', now);
    if (!reported) undatedRows++;
    const updatedAt = (reported ?? now).toISOString();

    const prices: FuelPrice[] = [];
    const columns: Array<[FuelPrice['type'], string | undefined]> = [
      ['95', row.values[1]],
      ['98', row.values[2]],
      ['diesel', row.values[3]],
    ];
    for (const [type, text] of columns) {
      const price = parsePrice(text ?? '');
      if (price !== null) prices.push({ type, price, updatedAt });
    }
    const e85 = parseEthanolPrice(name);
    if (e85 !== null) prices.push({ type: 're85', price: e85, updatedAt });
    if (prices.length === 0) continue;

    const { brand, address } = splitStationText(name);
    stations.push({
      id: row.mapId ? `station-${row.mapId}` : fallbackStationId(city, name),
      name,
      brand,
      address,
      city,
      lat: 0,
      lon: 0,
      prices,
      sourceUrl,
    });
  }

  return { stations, errors, undatedRows };
}

const normalizeKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9äöå]+/g, '');

/**
 * Merges stations scraped from several pages into one list.
 *
 * Stations with a map id are matched by id. Top-20 rows have no map id, so they are
 * matched to an already-known station in the same city whose name starts with theirs
 * (region pages append extras like ", Kehä III (E18)"). For each fuel, the most
 * recently reported price wins.
 */
export function mergeStations(groups: GasStation[][]): GasStation[] {
  const byId = new Map<string, GasStation>();

  const findByName = (s: GasStation): GasStation | undefined => {
    const name = normalizeKey(s.name);
    const city = normalizeKey(s.city);
    for (const existing of byId.values()) {
      if (normalizeKey(existing.city) !== city) continue;
      const other = normalizeKey(existing.name);
      if (other.startsWith(name) || name.startsWith(other)) return existing;
    }
    return undefined;
  };

  // Stations with real ids first, so name-matched rows attach to them
  const all = groups.flat().sort((a, b) => Number(a.id.startsWith('station-x-')) - Number(b.id.startsWith('station-x-')));

  for (const station of all) {
    const existing =
      byId.get(station.id) ?? (station.id.startsWith('station-x-') ? findByName(station) : undefined);
    if (!existing) {
      byId.set(station.id, { ...station, prices: [...station.prices] });
      continue;
    }
    for (const price of station.prices) {
      const i = existing.prices.findIndex((p) => p.type === price.type);
      if (i === -1) existing.prices.push(price);
      else if (new Date(price.updatedAt) > new Date(existing.prices[i].updatedAt)) existing.prices[i] = price;
    }
  }

  return Array.from(byId.values());
}
