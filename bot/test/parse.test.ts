import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { extractPriceTable } from '../src/extract.js';
import {
  fallbackStationId,
  mergeStations,
  parsePrice,
  parsePriceTable,
  parseReportDate,
  splitStationText,
} from '../src/parse.js';

/** Fixtures were saved from polttoaine.net at 22:16 Helsinki time on 15 Dec 2026. */
const NOW = new Date('2026-12-15T20:16:00Z');
const PK_URL = 'https://polttoaine.net/index.php?t=PK-Seutu';
const TOP_URL = 'https://polttoaine.net/index.php?cmd=20halvinta';

function loadTable(name: string) {
  const html = readFileSync(resolve(import.meta.dirname, 'fixtures', name), 'utf-8');
  return extractPriceTable(new JSDOM(html).window.document);
}

describe('parseReportDate', () => {
  it('reads a day.month date as noon Helsinki time', () => {
    expect(parseReportDate('14.12.', NOW)?.toISOString()).toBe('2026-12-14T10:00:00.000Z');
  });

  it('uses summer time offsets', () => {
    expect(parseReportDate('15.6.', new Date('2026-06-20T12:00:00Z'))?.toISOString()).toBe(
      '2026-06-15T09:00:00.000Z',
    );
  });

  it('caps a report from earlier today at the current time', () => {
    const morning = new Date('2026-12-15T06:00:00Z'); // 08:00 in Helsinki
    expect(parseReportDate('15.12.', morning)?.toISOString()).toBe(morning.toISOString());
  });

  it('places a date later than today in the previous year', () => {
    expect(parseReportDate('31.12.', new Date('2027-01-02T08:00:00Z'))?.toISOString()).toBe(
      '2026-12-31T10:00:00.000Z',
    );
  });

  it('uses the Helsinki date, not the UTC date, near midnight', () => {
    // 00:30 on 16 Dec in Helsinki is still 15 Dec in UTC: "16.12." is today, not last year
    const justAfterMidnight = new Date('2026-12-15T22:30:00Z');
    expect(parseReportDate('16.12.', justAfterMidnight)?.toISOString()).toBe(justAfterMidnight.toISOString());
  });

  it.each(['', '-', '31.2.', '1.13.', 'eilen'])('rejects %j', (text) => {
    expect(parseReportDate(text, NOW)).toBeNull();
  });
});

describe('parsePrice', () => {
  it.each([
    ['1.826', 1.826],
    ['2,169', 2.169],
    ['*1.799', 1.799],
    ['-', null],
    ['', null],
    ['0', null],
    ['1.8.2', null],
  ])('%j → %j', (text, expected) => {
    expect(parsePrice(text)).toBe(expected);
  });
});

describe('splitStationText', () => {
  it('takes the first word before the comma as the brand and strips annotations', () => {
    expect(splitStationText('ABC Deli, Tapiola Kalevalantie 3 (E85 1.649), Kehä I')).toEqual({
      brand: 'ABC',
      address: 'Tapiola Kalevalantie 3, Kehä I',
    });
  });

  it('handles a missing place name', () => {
    expect(splitStationText('ABC,  Juvankartanontie 33 (E85 1.728)')).toEqual({
      brand: 'ABC',
      address: 'Juvankartanontie 33',
    });
  });
});

describe('fallbackStationId', () => {
  it('is stable and ascii-only', () => {
    expect(fallbackStationId('Hämeenlinna', 'Neste Express, Tiiriö Katsastusmiehentie 6')).toBe(
      'station-x-hameenlinna-neste-express-tiirio-katsastusmiehentie-6',
    );
  });

  it('does not change when the E85 price in the name changes', () => {
    const before = fallbackStationId('Rauma', 'ABC, Prisma Porintie 4 (E85 1.671)');
    expect(fallbackStationId('Rauma', 'ABC, Prisma Porintie 4 (E85 1.699)')).toBe(before);
    expect(before).toBe('station-x-rauma-abc-prisma-porintie-4');
  });
});

describe('region page (PK-Seutu fixture)', () => {
  const result = parsePriceTable(loadTable('pk-seutu.html'), PK_URL, NOW);
  const byId = new Map(result.stations.map((s) => [s.id, s]));

  it('parses without errors and every row has a date', () => {
    expect(result.errors).toEqual([]);
    expect(result.undatedRows).toBe(0);
    expect(result.stations.length).toBeGreaterThan(50);
  });

  it('assigns cities from the header rows and ids from the map links', () => {
    const cities = new Set(result.stations.map((s) => s.city));
    // Kauniainen has a header but only an "Ei voimassa olevia hintatietoja" (no current prices) row
    expect([...cities].sort()).toEqual(['Espoo', 'Helsinki', 'Vantaa']);
    const withoutMapLink = result.stations.filter((s) => !/^station-\d+$/.test(s.id));
    // Two real rows have no map link: they get stable ids, not row indexes
    expect(withoutMapLink.map((s) => s.id)).toEqual([
      'station-x-vantaa-st1-malmarinpolku-2',
      'station-x-vantaa-st1-ojanko-pitkasuontie-2',
    ]);
  });

  it('reads a station row exactly', () => {
    expect(byId.get('station-314')).toEqual({
      id: 'station-314',
      name: 'St1, Auroranportti Kylänportti 16, Kehä III (E18)',
      brand: 'St1',
      address: 'Auroranportti Kylänportti 16, Kehä III',
      city: 'Espoo',
      lat: 0,
      lon: 0,
      sourceUrl: PK_URL,
      prices: [
        { type: '95', price: 1.826, updatedAt: '2026-12-15T10:00:00.000Z' },
        { type: '98', price: 1.926, updatedAt: '2026-12-15T10:00:00.000Z' },
        { type: 'diesel', price: 2.169, updatedAt: '2026-12-15T10:00:00.000Z' },
      ],
    });
  });

  it('reads the E85 price from the station name', () => {
    const karaportti = byId.get('station-2760');
    expect(karaportti?.prices.find((p) => p.type === 're85')?.price).toBe(1.369);
  });

  it('keeps the report date of older prices instead of the scrape time', () => {
    const dates = new Set(result.stations.flatMap((s) => s.prices.map((p) => p.updatedAt.slice(0, 10))));
    expect([...dates].sort()).toEqual(['2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15']);
  });

  it('flags a changed column layout instead of guessing', () => {
    const table = loadTable('pk-seutu.html');
    const swapped = { ...table, headers: [table.headers[0], table.headers[1], table.headers[4], table.headers[2], table.headers[3]] };
    const broken = parsePriceTable(swapped, PK_URL, NOW);
    expect(broken.stations).toEqual([]);
    expect(broken.errors).toHaveLength(1);
  });
});

describe('top-20 page (20 halvinta fixture)', () => {
  const result = parsePriceTable(loadTable('20-halvinta.html'), TOP_URL, NOW);

  it('takes the city from the row link instead of producing "Unknown" stations', () => {
    expect(result.errors).toEqual([]);
    expect(result.stations).toHaveLength(20);
    for (const s of result.stations) {
      expect(s.city).not.toBe('');
      expect(s.brand).not.toBe('');
      expect(s.name).not.toMatch(/^,/);
    }
    expect(result.stations[0]).toMatchObject({
      name: 'Neste Oil Express, Lommila Lommilanrinne 1',
      brand: 'Neste',
      city: 'Espoo',
    });
  });

  it('gives stations without a map id a stable id', () => {
    for (const s of result.stations) expect(s.id).toMatch(/^station-x-/);
  });
});

describe('mergeStations', () => {
  const region = parsePriceTable(loadTable('pk-seutu.html'), PK_URL, NOW).stations;
  const top = parsePriceTable(loadTable('20-halvinta.html'), TOP_URL, NOW).stations;
  const merged = mergeStations([top, region]);

  it('attaches top-20 rows to the region-page station with the same name', () => {
    expect(merged.filter((s) => s.name.startsWith('Neste Oil Express, Lommila Espoontie 32'))).toHaveLength(1);
    expect(merged.some((s) => s.id === fallbackStationId('Espoo', 'St1, Auroranportti Kylänportti 16'))).toBe(false);
  });

  it('keeps stations only found on the top-20 page', () => {
    expect(merged.some((s) => s.city === 'Kouvola')).toBe(true);
    expect(merged.length).toBeGreaterThan(region.length);
    expect(merged.length).toBeLessThan(region.length + top.length);
  });

  it('prefers the most recently reported price', () => {
    const base = region[0];
    const older = { ...base, prices: [{ type: '95' as const, price: 1.5, updatedAt: '2026-12-01T10:00:00.000Z' }] };
    const newer = { ...base, prices: [{ type: '95' as const, price: 1.9, updatedAt: '2026-12-14T10:00:00.000Z' }] };
    expect(mergeStations([[newer], [older]])[0].prices[0].price).toBe(1.9);
    expect(mergeStations([[older], [newer]])[0].prices[0].price).toBe(1.9);
  });
});
