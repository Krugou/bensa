import { describe, expect, it } from 'vitest';

import type { FuelPrice, GasStation, PriceData } from '../src/types.js';
import { validateRun, type SourceReport } from '../src/validate.js';

const NOW = new Date('2026-12-15T20:00:00Z');
const REPORTED = '2026-12-15T10:00:00.000Z';

function station(i: number, prices: Partial<Record<FuelPrice['type'], number>> = {}): GasStation {
  const p = { '95': 1.9, '98': 2.0, diesel: 2.2, ...prices };
  return {
    id: `station-${i}`,
    name: `St1, Test ${i}`,
    brand: 'St1',
    address: `Testikatu ${i}`,
    city: 'Espoo',
    lat: 0,
    lon: 0,
    prices: Object.entries(p).map(([type, price]) => ({
      type: type as FuelPrice['type'],
      price,
      updatedAt: REPORTED,
    })),
  };
}

const many = (n: number) => Array.from({ length: n }, (_, i) => station(i));
const sources: SourceReport[] = [{ url: 'https://example.test/a', stationCount: 100, errors: [] }];
const previousOf = (stations: GasStation[]): PriceData => ({ lastUpdated: REPORTED, stations });

describe('validateRun', () => {
  it('accepts a normal run', () => {
    const result = validateRun(many(100), sources, previousOf(many(100)), NOW);
    expect(result.fatal).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.stations).toHaveLength(100);
  });

  it('accepts a first run with no previous data', () => {
    expect(validateRun(many(100), sources, null, NOW).ok).toBe(true);
  });

  it('drops an out-of-range price but keeps the station', () => {
    const stations = [...many(99), station(99, { '95': 19.9 })];
    const result = validateRun(stations, sources, null, NOW);
    expect(result.ok).toBe(true);
    expect(result.rejectedPrices).toBe(1);
    expect(result.stations.find((s) => s.id === 'station-99')?.prices.map((p) => p.type)).toEqual(['98', 'diesel']);
  });

  it('drops a price that jumped implausibly since the last run', () => {
    const stations = [...many(99), station(99, { diesel: 2.9 })];
    const result = validateRun(stations, sources, previousOf(many(100)), NOW);
    expect(result.ok).toBe(true);
    expect(result.rejectedPrices).toBe(1);
    expect(result.warnings.some((w) => w.includes('jump'))).toBe(true);
  });

  it('rejects a run when the station count collapses', () => {
    const result = validateRun(many(60), sources, previousOf(many(100)), NOW);
    expect(result.ok).toBe(false);
    expect(result.fatal[0]).toMatch(/dropped from 100 to 60/);
  });

  it('rejects a run with too few stations', () => {
    expect(validateRun(many(10), sources, null, NOW).ok).toBe(false);
  });

  it('rejects a run whose columns look shifted', () => {
    // Diesel read into the 95 column and vice versa: prices plausible, but far from last run
    const shifted = many(100).map((s) => ({
      ...s,
      prices: s.prices.map((p) => ({ ...p, price: p.type === '95' ? 2.9 : p.price })),
    }));
    const result = validateRun(shifted, sources, previousOf(many(100)), NOW);
    expect(result.ok).toBe(false);
    expect(result.fatal.some((f) => f.includes('misread'))).toBe(true);
  });

  it('rejects a run with an implausible median price', () => {
    const cheap = many(100).map((s) => ({ ...s, prices: s.prices.map((p) => ({ ...p, price: 1.05 })) }));
    const result = validateRun(cheap, sources, null, NOW);
    expect(result.ok).toBe(false);
    expect(result.fatal.some((f) => f.includes('Median'))).toBe(true);
  });

  it('rejects a run when most sources returned nothing', () => {
    const mostlyEmpty: SourceReport[] = [
      { url: 'a', stationCount: 100, errors: [] },
      { url: 'b', stationCount: 0, errors: [] },
      { url: 'c', stationCount: 0, errors: [] },
    ];
    expect(validateRun(many(100), mostlyEmpty, null, NOW).ok).toBe(false);
  });

  it('rejects a run when a page layout changed', () => {
    const changed: SourceReport[] = [{ url: 'a', stationCount: 0, errors: ['Unexpected table headers'] }];
    expect(validateRun(many(100), changed, null, NOW).fatal).toContain('Unexpected table headers');
  });

  it('warns when the source has stopped updating', () => {
    const later = new Date('2026-12-20T20:00:00Z');
    const result = validateRun(many(100), sources, null, later);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('stopped updating'))).toBe(true);
  });
});
