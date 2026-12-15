import type { FuelType, GasStation, PriceData } from './types.js';

/** Plausible €/l bounds. Anything outside is a parsing error, not a price. */
export const PRICE_BOUNDS: Record<FuelType, { min: number; max: number }> = {
  '95': { min: 1.0, max: 3.5 },
  '98': { min: 1.0, max: 3.5 },
  diesel: { min: 1.0, max: 3.5 },
  re85: { min: 0.6, max: 3.0 },
};

export const LIMITS = {
  /** A run with fewer stations than this is treated as broken. */
  minStations: 50,
  /** A run with fewer than this share of the previous run's stations is treated as broken. */
  minShareOfPrevious: 0.7,
  /** A single price moving more than this between runs is dropped as suspect. */
  maxPriceChange: 0.25,
  /** If more than this share of prices is rejected, the columns are probably misread. */
  maxRejectedShare: 0.2,
  /** Bounds for the median 95E10 price across all stations. */
  median95: { min: 1.2, max: 3.0 },
  /** Warn when the newest report is older than this. */
  staleAfterMs: 3 * 24 * 3600_000,
};

export interface SourceReport {
  url: string;
  stationCount: number;
  errors: string[];
}

export interface ValidationResult {
  ok: boolean;
  /** Stations with suspect prices removed. Only meaningful when ok is true. */
  stations: GasStation[];
  /** Reasons the run must not be saved. */
  fatal: string[];
  /** Problems worth logging that do not block saving. */
  warnings: string[];
  rejectedPrices: number;
}

function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Checks a scrape before anything is written. A broken scrape (site down, layout
 * changed, columns shifted) must never overwrite the last good data.
 */
export function validateRun(
  scraped: GasStation[],
  sources: SourceReport[],
  previous: PriceData | null,
  now: Date,
): ValidationResult {
  const fatal: string[] = [];
  const warnings: string[] = [];

  for (const source of sources) {
    fatal.push(...source.errors);
    if (source.stationCount === 0) warnings.push(`No stations parsed from ${source.url}`);
  }
  const emptySources = sources.filter((s) => s.stationCount === 0).length;
  if (sources.length > 0 && emptySources > sources.length / 2) {
    fatal.push(`${emptySources} of ${sources.length} sources returned no stations`);
  }

  const previousPrices = new Map<string, number>();
  for (const s of previous?.stations ?? []) {
    for (const p of s.prices) previousPrices.set(`${s.id}|${p.type}`, p.price);
  }

  let totalPrices = 0;
  let rejectedPrices = 0;
  const stations: GasStation[] = [];

  for (const station of scraped) {
    const prices = station.prices.filter((p) => {
      totalPrices++;
      const bounds = PRICE_BOUNDS[p.type];
      if (!Number.isFinite(p.price) || p.price < bounds.min || p.price > bounds.max) {
        warnings.push(`Out-of-range ${p.type} price ${p.price} at ${station.name} (${station.city})`);
        rejectedPrices++;
        return false;
      }
      const before = previousPrices.get(`${station.id}|${p.type}`);
      if (before !== undefined && Math.abs(p.price / before - 1) > LIMITS.maxPriceChange) {
        warnings.push(
          `Suspect ${p.type} jump ${before} → ${p.price} at ${station.name} (${station.city}), keeping it out`,
        );
        rejectedPrices++;
        return false;
      }
      return true;
    });
    if (prices.length > 0) stations.push({ ...station, prices });
  }

  if (stations.length < LIMITS.minStations) {
    fatal.push(`Only ${stations.length} valid stations (minimum ${LIMITS.minStations})`);
  }

  const previousCount = previous?.stations.length ?? 0;
  if (previousCount > 0 && stations.length < previousCount * LIMITS.minShareOfPrevious) {
    fatal.push(
      `Station count dropped from ${previousCount} to ${stations.length} (below ${LIMITS.minShareOfPrevious * 100}%)`,
    );
  }

  if (totalPrices > 0 && rejectedPrices / totalPrices > LIMITS.maxRejectedShare) {
    fatal.push(`${rejectedPrices} of ${totalPrices} prices rejected: columns are probably misread`);
  }

  const prices95 = stations.flatMap((s) => s.prices.filter((p) => p.type === '95').map((p) => p.price));
  const median95 = median(prices95);
  if (prices95.length > 0 && (median95 < LIMITS.median95.min || median95 > LIMITS.median95.max)) {
    fatal.push(`Median 95E10 price ${median95.toFixed(3)} is implausible`);
  }

  const newest = Math.max(
    ...stations.flatMap((s) => s.prices.map((p) => new Date(p.updatedAt).getTime())),
  );
  if (Number.isFinite(newest) && now.getTime() - newest > LIMITS.staleAfterMs) {
    warnings.push(`Newest reported price is from ${new Date(newest).toISOString()}: the source may have stopped updating`);
  }

  return { ok: fatal.length === 0, stations, fatal, warnings, rejectedPrices };
}
