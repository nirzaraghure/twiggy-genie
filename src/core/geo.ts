/**
 * Geo helpers: city centres fallback (for profiles without lat/lng) + ETA model.
 * Delivery ETA = dish.prep_minutes + travel time from restaurant to the user's address.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

/** Mean coordinates of the restaurants in each dataset city (used when a profile has no precise location). */
export const CITY_CENTERS: Record<string, LatLng> = {
  Bengaluru: { lat: 12.968, lng: 77.5871 },
  Mumbai: { lat: 19.059, lng: 72.8782 },
  Delhi: { lat: 28.6225, lng: 77.2146 },
  Hyderabad: { lat: 17.3892, lng: 78.4804 },
  Pune: { lat: 18.5116, lng: 73.8745 },
  Chennai: { lat: 13.0689, lng: 80.2747 },
};

export const KNOWN_CITIES = Object.keys(CITY_CENTERS);

/** Case-insensitive canonicalisation of a city name; unknown cities are title-cased and kept. */
export function normalizeCity(city: string | undefined | null): string {
  const raw = (city ?? '').trim();
  if (!raw) return '';
  const found = KNOWN_CITIES.find((c) => c.toLowerCase() === raw.toLowerCase());
  if (found) return found;
  return raw.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function cityCenter(city: string): LatLng | null {
  const canonical = normalizeCity(city);
  return CITY_CENTERS[canonical] ?? null;
}

/** Great-circle distance in kilometres. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Resolve where the user is: explicit profile coordinates first, then the city centre.
 * Returns null when the city is unknown and no coordinates were given.
 */
export function userLocation(user: { lat?: number | null; lng?: number | null; city?: string | null }): LatLng | null {
  if (typeof user.lat === 'number' && typeof user.lng === 'number' && Number.isFinite(user.lat) && Number.isFinite(user.lng)) {
    return { lat: user.lat, lng: user.lng };
  }
  if (user.city) return cityCenter(user.city);
  return null;
}

/** Travel time in whole minutes for a distance (minimum 3 minutes). */
export function travelMinutesForKm(distanceKm: number, speedKmh: number): number {
  return Math.max(3, Math.ceil((distanceKm / speedKmh) * 60));
}

export interface TravelInfo {
  distance_km: number;
  travel_minutes: number;
  approx: boolean;
}

/** Distance + travel time from the user's location to a restaurant. Falls back to a 12-minute city-wide estimate. */
export function travelInfo(user: { lat?: number | null; lng?: number | null; city?: string | null }, restaurant: LatLng, speedKmh: number): TravelInfo {
  const from = userLocation(user);
  if (!from) return { distance_km: 0, travel_minutes: 12, approx: true };
  const km = haversineKm(from, restaurant);
  return { distance_km: Math.round(km * 10) / 10, travel_minutes: travelMinutesForKm(km, speedKmh), approx: false };
}
