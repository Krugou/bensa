export type FuelType = '95' | '98' | 'diesel' | 're85';

export interface FuelPrice {
  type: FuelType;
  price: number;
  /** When the price was reported on the source site (ISO timestamp), not when it was scraped. */
  updatedAt: string;
}

export interface GasStation {
  id: string;
  name: string;
  brand: string;
  address: string;
  city: string;
  lat: number;
  lon: number;
  prices: FuelPrice[];
  sourceUrl?: string;
  userFixed?: boolean;
}

export interface PriceData {
  lastUpdated: string;
  stations: GasStation[];
}
