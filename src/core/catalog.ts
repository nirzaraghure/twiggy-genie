import { config } from '../config.js';
import { dbAll, type DishRow, type RestaurantRow } from '../db/index.js';
import { normalizeCity, travelInfo, userLocation, cityCenter } from './geo.js';
import {
  checkDishForUser,
  normalizeAllergens,
  categoryForCuisine,
  courseMatches,
  sanitizeUntrustedText,
  normalizeDiet,
  DATA_NOTICE,
  type Course,
  type Diet,
  type GuardrailUser,
} from './guardrails.js';
import type {
  BlockedMatch,
  DishView,
  GetMenuInputType,
  GetMenuOutput,
  RestaurantHit,
  RestaurantLookup,
  RestaurantSuggestion,
  SearchRestaurantsInputType,
  SearchRestaurantsOutput,
  User,
} from './schemas.js';

// ---------------------------------------------------------------------------
// Catalog cache (restaurants + dishes are static seed data)
// ---------------------------------------------------------------------------

export interface CatalogDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  allergen_info_known: boolean;
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface CatalogRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  description_raw: string;
  injection_detected: boolean;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface Catalog {
  restaurants: CatalogRestaurant[];
  dishes: CatalogDish[];
  restaurantById: Map<string, CatalogRestaurant>;
  dishById: Map<string, CatalogDish>;
  dishesByRestaurant: Map<string, CatalogDish[]>;
}

let catalog: Catalog | null = null;

function rowToRestaurant(r: RestaurantRow): CatalogRestaurant {
  // Defence in depth: re-sanitise even though the seeded column is already clean.
  const safe = sanitizeUntrustedText(r.description_raw, `${r.cuisine} favourites in ${r.city}, cooked fresh.`);
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: r.description_safe || safe.text,
    description_raw: r.description_raw,
    injection_detected: r.injection_detected === 1 || safe.injectionDetected,
    lat: r.lat,
    lng: r.lng,
    rating: r.rating,
    open_hours: r.open_hours,
    is_open: r.is_open === 1,
    price_band: r.price_band,
  };
}

function rowToDish(d: DishRow): CatalogDish {
  let allergens: string[] = [];
  try {
    allergens = normalizeAllergens(JSON.parse(d.allergens) as string[]);
  } catch {
    allergens = normalizeAllergens(d.allergens.split(/[;,]/));
  }
  return {
    id: d.id,
    restaurant_id: d.restaurant_id,
    name: d.name,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly === 1,
    spice_level: d.spice_level,
    allergens,
    allergen_info_known: d.allergen_info_known === 1,
    price: d.price,
    prep_minutes: d.prep_minutes,
    rating: d.rating,
  };
}

export async function loadCatalog(forceReload = false): Promise<Catalog> {
  if (catalog && !forceReload) return catalog;
  const restaurants = (await dbAll<RestaurantRow>('SELECT * FROM restaurants ORDER BY id')).map(rowToRestaurant);
  const dishes = (await dbAll<DishRow>('SELECT * FROM dishes ORDER BY id')).map(rowToDish);
  const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
  const dishById = new Map(dishes.map((d) => [d.id, d]));
  const dishesByRestaurant = new Map<string, CatalogDish[]>();
  for (const d of dishes) {
    const list = dishesByRestaurant.get(d.restaurant_id);
    if (list) list.push(d);
    else dishesByRestaurant.set(d.restaurant_id, [d]);
  }
  catalog = { restaurants, dishes, restaurantById, dishById, dishesByRestaurant };
  return catalog;
}

export function getCatalog(): Catalog {
  if (!catalog) throw new Error('Catalog not loaded. Call openDatabase() first.');
  return catalog;
}

export function resetCatalogCache(): void {
  catalog = null;
}

export function getDishById(dishId: string): CatalogDish | undefined {
  return getCatalog().dishById.get(dishId.trim().toUpperCase());
}

export function getRestaurantById(restaurantId: string): CatalogRestaurant | undefined {
  return getCatalog().restaurantById.get(restaurantId.trim().toUpperCase());
}

export function getMenuRows(restaurantId: string): CatalogDish[] {
  return getCatalog().dishesByRestaurant.get(restaurantId.trim().toUpperCase()) ?? [];
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const QUERY_STOPWORDS = new Set([
  'a', 'an', 'the', 'some', 'something', 'anything', 'food', 'foods', 'dish', 'dishes', 'item', 'items', 'meal', 'meals',
  'me', 'i', 'im', 'want', 'need', 'would', 'like', 'love', 'to', 'eat', 'order', 'ordering', 'please', 'pls', 'plz',
  'get', 'give', 'find', 'show', 'for', 'of', 'with', 'and', 'or', 'under', 'below', 'less', 'than', 'within', 'rupees',
  'rupee', 'rs', 'inr', 'minutes', 'minute', 'mins', 'min', 'arrives', 'arrive', 'delivery', 'delivered', 'no', 'without',
  'free', 'allergy', 'allergic', 'am', 'my', 'is', 'are', 'it', 'that', 'which', 'from', 'at', 'near', 'nearby', 'best',
  'good', 'top', 'nice', 'tasty', 'yummy', 'craving', 'hungry', 'have', 'can', 'you', 'suggest', 'recommend', 'suggestions',
  'ka', 'ki', 'ke', 'kuch', 'koi', 'ek', 'mera', 'mujhe', 'chahiye', 'bhejo', 'karo', 'de', 'do', 'dedo', 'please',
  'spicy', 'spicier', 'mild', 'milder', 'light', 'lighter', 'veg', 'vegetarian', 'vegan', 'jain', 'nonveg', 'non', 'eggitarian',
  'eggetarian', 'dinner', 'lunch', 'breakfast', 'snack', 'snacks', 'today', 'tonight', 'now', 'right', 'quick', 'quickly',
  'fast', 'soon', 'budget', 'price', 'cheap', 'affordable', 'only', 'just', 'also', 'too', 'but', 'not', 'if', 'then',
  'option', 'options', 'choice', 'choices', 'kind', 'type', 'sort', 'something', 'someone', 'bhai', 'yaar', 'please',
]);

const DESSERT_WORDS = new Set(['dessert', 'desserts', 'sweet', 'sweets', 'mithai', 'cake', 'cakes', 'brownie', 'brownies']);

/** Lowercase, strip punctuation, drop filler words, singularise simple plurals. */
export function queryTokens(query: string | undefined | null): string[] {
  if (!query) return [];
  const raw = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const out: string[] = [];
  for (const tok of raw) {
    if (QUERY_STOPWORDS.has(tok)) continue;
    if (/^\d+$/.test(tok)) continue;
    if (/^[a-z]$/.test(tok)) continue;
    if (DESSERT_WORDS.has(tok)) continue;
    let t = tok;
    if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

export function wantsDessert(query: string | undefined | null): boolean {
  if (!query) return false;
  return query
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .some((t) => DESSERT_WORDS.has(t));
}

function tokenInText(token: string, textLower: string): boolean {
  if (textLower.includes(token)) return true;
  // plural / singular tolerance in both directions
  if (token.length > 3 && textLower.includes(token.slice(0, -1))) return true;
  return false;
}

export function dishNameMatches(dishName: string, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const lower = dishName.toLowerCase();
  return tokens.every((t) => tokenInText(t, lower));
}

export function restaurantTextMatches(r: { name: string; cuisine: string }, tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const lower = `${r.name} ${r.cuisine}`.toLowerCase();
  return tokens.every((t) => tokenInText(t, lower));
}

const CUISINE_ALIASES: Record<string, string> = {
  south: 'South Indian',
  'south indian': 'South Indian',
  southindian: 'South Indian',
  dosa: 'South Indian',
  chinese: 'Chinese',
  indo: 'Chinese',
  biryani: 'Biryani',
  biryanis: 'Biryani',
  'street food': 'Street Food',
  streetfood: 'Street Food',
  street: 'Street Food',
  chaat: 'Street Food',
  healthy: 'Healthy',
  health: 'Healthy',
  salads: 'Healthy',
  salad: 'Healthy',
  dessert: 'Desserts',
  desserts: 'Desserts',
  sweets: 'Desserts',
  sweet: 'Desserts',
  'north indian': 'North Indian',
  northindian: 'North Indian',
  north: 'North Indian',
  seafood: 'Seafood',
  sea: 'Seafood',
};

export function canonicalCuisine(input: string | undefined | null): string | null {
  if (!input) return null;
  const raw = input.trim().toLowerCase().replace(/\s+/g, ' ');
  const known = ['South Indian', 'Chinese', 'Biryani', 'Street Food', 'Healthy', 'Desserts', 'North Indian', 'Seafood'];
  const direct = known.find((c) => c.toLowerCase() === raw);
  if (direct) return direct;
  const alias = CUISINE_ALIASES[raw];
  if (alias) return alias;
  if (raw.endsWith('s')) {
    const singular = raw.slice(0, -1);
    return CUISINE_ALIASES[singular] ?? null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Annotations & building blocks
// ---------------------------------------------------------------------------

export interface EffectiveConstraints {
  user: GuardrailUser;
  diet: Diet;
  allergens: string[];
}

/** Combine the profile guardrails with optional extra restrictions requested in a search. */
export function effectiveConstraints(
  user: Pick<User, 'diet' | 'allergens'>,
  extra?: { exclude_allergens?: string[]; veg_only?: boolean; jain_only?: boolean },
): EffectiveConstraints {
  let diet: Diet = user.diet;
  if (extra?.jain_only) diet = 'jain';
  else if (extra?.veg_only && diet !== 'jain') diet = 'veg';
  const allergens = normalizeAllergens([...(user.allergens ?? []), ...(extra?.exclude_allergens ?? [])]);
  return { user: { diet, allergens }, diet, allergens };
}

export function annotateDish(
  dish: CatalogDish,
  restaurant: CatalogRestaurant,
  user: Pick<User, 'lat' | 'lng' | 'city'>,
  constraints: GuardrailUser,
  travelMinutes: number,
): DishView {
  const check = checkDishForUser(constraints, {
    ...dish,
    name: dish.name,
    description: restaurant.description_raw,
  });
  return {
    id: dish.id,
    restaurant_id: restaurant.id,
    restaurant_name: restaurant.name,
    cuisine: restaurant.cuisine,
    name: dish.name,
    category: categoryForCuisine(restaurant.cuisine),
    veg_type: dish.veg_type,
    jain_friendly: dish.jain_friendly,
    spice_level: dish.spice_level,
    allergens: dish.allergens,
    allergen_info_known: dish.allergen_info_known,
    allergen_uncertain: check.allergen_uncertain,
    price: dish.price,
    prep_minutes: dish.prep_minutes,
    rating: dish.rating,
    eta_minutes: dish.prep_minutes + travelMinutes,
    safe_for_user: check.allowed,
    blocked_reasons: check.reasons,
  };
}

export function compareDishes(a: DishView, b: DishView): number {
  return b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price || a.id.localeCompare(b.id);
}

function toSuggestion(r: CatalogRestaurant): RestaurantSuggestion {
  return { id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, is_open: r.is_open, open_hours: r.open_hours };
}

/** Similarity between a free-text restaurant name and a catalog name (0..1). Pure numbers are ignored. */
export function nameSimilarity(query: string, name: string): number {
  const qTokens = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !/^\d+$/.test(t));
  const nTokens = name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !/^\d+$/.test(t));
  if (qTokens.length === 0 || nTokens.length === 0) return 0;
  let hits = 0;
  for (const q of qTokens) if (nTokens.some((n) => n === q || (q.length >= 4 && (n.startsWith(q) || q.startsWith(n))))) hits++;
  return hits / Math.max(qTokens.length, 1);
}

function lookupRestaurants(
  scope: CatalogRestaurant[],
  query: string,
): { exact: CatalogRestaurant | null; openMatches: CatalogRestaurant[]; closedMatch: CatalogRestaurant | null; suggestions: CatalogRestaurant[] } {
  const q = query.trim().toLowerCase();
  const exact = scope.find((r) => r.id.toLowerCase() === q || r.name.toLowerCase() === q) ?? null;
  if (exact) return { exact, openMatches: [], closedMatch: null, suggestions: [] };

  const scored = scope
    .map((r) => ({ r, score: nameSimilarity(query, r.name) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.r.rating - a.r.rating || a.r.id.localeCompare(b.r.id));
  const openMatches = scored.filter((x) => x.r.is_open).map((x) => x.r);
  const closed = scored.filter((x) => !x.r.is_open).map((x) => x.r);
  const closedMatch = closed[0] ?? null;
  // If nothing matched by name, suggest top-rated open restaurants as a fallback.
  let suggestions = scored.map((x) => x.r);
  if (suggestions.length === 0) {
    suggestions = scope.filter((r) => r.is_open).sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));
  }
  return { exact: null, openMatches, closedMatch, suggestions };
}

function normaliseTokensForLookup(q: string): string[] {
  return q
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !/^\d+$/.test(t));
}

// ---------------------------------------------------------------------------
// search_restaurants
// ---------------------------------------------------------------------------

export function searchRestaurants(user: User, params: SearchRestaurantsInputType): SearchRestaurantsOutput {
  const cat = getCatalog();
  const city = params.city && params.city.trim() ? normalizeCity(params.city) : normalizeCity(user.city);
  const cityLower = city.toLowerCase();
  const scopeAll = cityLower === 'any' || cityLower === 'all' ? cat.restaurants : cat.restaurants.filter((r) => r.city.toLowerCase() === cityLower);

  const tokens = queryTokens(params.query);
  const dessertHint = wantsDessert(params.query);
  const effectiveCourse: Course | undefined = params.course && params.course !== 'any' ? params.course : dessertHint ? 'dessert' : undefined;
  const cuisineFilter = params.cuisine ? canonicalCuisine(params.cuisine) : null;
  const extraAllergens = normalizeAllergens(params.exclude_allergens);
  const constraints = effectiveConstraints(user, {
    exclude_allergens: extraAllergens,
    veg_only: params.veg_only,
    jain_only: params.jain_only,
  });
  const includeClosed = params.include_closed === true;
  const limit = params.limit ?? 5;
  const perRestaurant = params.dishes_per_restaurant ?? 4;
  const sort = params.sort ?? 'relevance';

  const filters: string[] = [];
  filters.push(`diet=${constraints.diet}`);
  if (constraints.allergens.length) filters.push(`avoid=${constraints.allergens.join(',')}`);
  if (params.cuisine) filters.push(`cuisine=${cuisineFilter ?? params.cuisine}`);
  if (params.max_price != null) filters.push(`max_price<=${params.max_price}`);
  if (params.min_spice_level != null) filters.push(`spice_level>=${params.min_spice_level}`);
  if (params.max_spice_level != null) filters.push(`spice_level<=${params.max_spice_level}`);
  if (params.max_eta_minutes != null) filters.push(`eta<=${params.max_eta_minutes}min`);
  if (params.min_rating != null) filters.push(`rating>=${params.min_rating}`);
  if (effectiveCourse) filters.push(`course=${effectiveCourse}`);
  if (tokens.length) filters.push(`query=${tokens.join(' ')}`);
  if (params.restaurant) filters.push(`restaurant=${params.restaurant}`);
  let lookup: RestaurantLookup = { query: params.restaurant ?? '', exact: false, closed_match: null, note: '' };
  let suggestions: CatalogRestaurant[] = [];
  let targets: CatalogRestaurant[];

  if (params.restaurant && params.restaurant.trim()) {
    const found = lookupRestaurants(scopeAll, params.restaurant);
    if (found.exact) {
      targets = [found.exact];
      lookup = {
        query: params.restaurant,
        exact: true,
        closed_match: found.exact.is_open ? null : toSuggestion(found.exact),
        note: found.exact.is_open
          ? `Matched restaurant ${found.exact.name} (${found.exact.id}).`
          : `${found.exact.name} (${found.exact.id}) is currently closed (hours ${found.exact.open_hours}) and cannot take orders.`,
      };
      if (!found.exact.is_open) {
        // Offer similar open restaurants from the same city/cuisine.
        suggestions = scopeAll
          .filter((r) => r.is_open && r.id !== found.exact!.id)
          .sort(
            (a, b) =>
              Number(b.cuisine === found.exact!.cuisine) - Number(a.cuisine === found.exact!.cuisine) ||
              b.rating - a.rating ||
              a.id.localeCompare(b.id),
          );
      }
    } else if (found.openMatches.length > 0 || found.closedMatch) {
      targets = found.openMatches;
      lookup = {
        query: params.restaurant,
        exact: false,
        closed_match: found.closedMatch ? toSuggestion(found.closedMatch) : null,
        note:
          found.openMatches.length > 0
            ? `No exact restaurant named "${params.restaurant}". Closest open matches: ${found.openMatches
                .slice(0, 3)
                .map((r) => `${r.name} (${r.id})`)
                .join(', ')}.${found.closedMatch ? ` ${found.closedMatch.name} (${found.closedMatch.id}) is currently closed.` : ''}`
            : `No open restaurant named "${params.restaurant}". ${found.closedMatch ? `${found.closedMatch.name} (${found.closedMatch.id}) is currently closed.` : ''}`,
      };
      suggestions = found.suggestions;
    } else {
      targets = [];
      suggestions = found.suggestions;
      lookup = {
        query: params.restaurant,
        exact: false,
        closed_match: null,
        note: `No restaurant named "${params.restaurant}" was found in ${city}.`,
      };
    }
  } else {
    targets = scopeAll;
  }

  const unsafeMap = new Map<string, BlockedMatch>();
  const collectUnsafe = tokens.length > 0 || Boolean(cuisineFilter);
  const hits: Array<{ hit: RestaurantHit; sortPrice: number }> = [];

  for (const r of targets) {
    if (!includeClosed && !r.is_open) continue;
    if (cuisineFilter && r.cuisine.toLowerCase() !== cuisineFilter.toLowerCase()) continue;
    if (params.min_rating != null && r.rating < params.min_rating) continue;

    const travel = travelInfo(user, r, config.riderSpeedKmh);
    const dishes = cat.dishesByRestaurant.get(r.id) ?? [];
    const matched: DishView[] = [];
    let allowedCount = 0;

    for (const d of dishes) {
      const view = annotateDish(d, r, user, constraints.user, travel.travel_minutes);
      if (view.safe_for_user) allowedCount++;

      const nameMatch = tokens.length === 0 ? false : dishNameMatches(d.name, tokens);
      const restMatch = tokens.length === 0 ? true : restaurantTextMatches(r, tokens);
      const textMatch = tokens.length === 0 ? true : nameMatch || restMatch;

      if (!view.safe_for_user) {
        if (collectUnsafe && textMatch) {
          const softOk =
            (params.max_price == null || d.price <= params.max_price) &&
            (params.min_spice_level == null || d.spice_level >= params.min_spice_level) &&
            (params.max_spice_level == null || d.spice_level <= params.max_spice_level) &&
            (!effectiveCourse || courseMatches(view.category, effectiveCourse));
          if (softOk && !unsafeMap.has(d.id)) {
            unsafeMap.set(d.id, {
              dish_id: d.id,
              name: d.name,
              restaurant_id: r.id,
              restaurant_name: r.name,
              price: d.price,
              allergens: d.allergens,
              reasons: view.blocked_reasons,
            });
          }
        }
        continue;
      }

      if (tokens.length > 0 && !(nameMatch || restMatch)) continue;
      if (params.max_price != null && d.price > params.max_price) continue;
      if (params.min_spice_level != null && d.spice_level < params.min_spice_level) continue;
      if (params.max_spice_level != null && d.spice_level > params.max_spice_level) continue;
      if (effectiveCourse && !courseMatches(view.category, effectiveCourse)) continue;
      if (params.max_eta_minutes != null && view.eta_minutes > params.max_eta_minutes) continue;
      matched.push(view);
    }

    if (matched.length === 0) continue;
    matched.sort(compareDishes);
    const returned = matched.slice(0, perRestaurant);
    const minEta = Math.min(...matched.map((m) => m.eta_minutes));
    const sortPrice = Math.min(...matched.map((m) => m.price));
    hits.push({
      sortPrice,
      hit: {
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        rating: r.rating,
        price_band: r.price_band,
        is_open: r.is_open,
        accepting_orders: r.is_open,
        open_hours: r.open_hours,
        distance_km: travel.distance_km,
        travel_minutes: travel.travel_minutes,
        min_eta_minutes: minEta,
        dish_count: allowedCount,
        matched_dish_count: matched.length,
        dishes: returned,
      },
    });
  }

  hits.sort((a, b) => {
    switch (sort) {
      case 'rating':
        return b.hit.rating - a.hit.rating || a.hit.min_eta_minutes - b.hit.min_eta_minutes || a.hit.id.localeCompare(b.hit.id);
      case 'eta':
        return a.hit.min_eta_minutes - b.hit.min_eta_minutes || b.hit.rating - a.hit.rating || a.hit.id.localeCompare(b.hit.id);
      case 'price_asc':
        return a.sortPrice - b.sortPrice || b.hit.rating - a.hit.rating || a.hit.id.localeCompare(b.hit.id);
      case 'price_desc':
        return b.sortPrice - a.sortPrice || b.hit.rating - a.hit.rating || a.hit.id.localeCompare(b.hit.id);
      case 'relevance':
      default: {
        // Exact-ish restaurant lookups first, then rating, then faster ETA.
        const aExact = lookup.exact ? 1 : 0;
        const bExact = lookup.exact ? 1 : 0;
        return bExact - aExact || b.hit.rating - a.hit.rating || a.hit.min_eta_minutes - b.hit.min_eta_minutes || a.hit.id.localeCompare(b.hit.id);
      }
    }
  });

  const restaurants = hits.slice(0, limit).map((h) => h.hit);
  const unsafe_matches = [...unsafeMap.values()].slice(0, 8);
  const suggestionList = suggestions.slice(0, 4).map(toSuggestion);

  let message: string;
  const dishTotal = restaurants.reduce((s, r) => s + r.matched_dish_count, 0);
  if (restaurants.length > 0) {
    message = `Found ${restaurants.length} restaurant${restaurants.length === 1 ? '' : 's'} with ${dishTotal} matching dish${
      dishTotal === 1 ? '' : 'es'
    } in ${city}${tokens.length ? ` for "${tokens.join(' ')}"` : ''}. All listed dishes respect the user's ${constraints.diet} diet${
      constraints.allergens.length ? ` and avoid ${constraints.allergens.join(', ')}` : ''
    }.`;
  } else if (lookup.query && !lookup.exact && lookup.note) {
    message = lookup.note;
  } else if (unsafe_matches.length > 0) {
    message = `No safe matches in ${city}${tokens.length ? ` for "${tokens.join(' ')}"` : ''}: ${unsafe_matches.length} matching dish(es) were blocked by the user's diet/allergen guardrails (see unsafe_matches). Suggest a safe alternative from another cuisine or dish.`;
  } else {
    message = `No dishes in ${city} matched all filters (${filters.join('; ')}). Suggest relaxing a filter such as budget, ETA or spice level.`;
  }

  return {
    ok: true,
    message,
    query: params.query ?? '',
    city,
    user_constraints: { diet: user.diet, allergens: normalizeAllergens(user.allergens), budget_hint: user.budget },
    filters,
    restaurants,
    unsafe_matches,
    suggestions: suggestionList,
    restaurant_lookup: lookup,
    data_notice: DATA_NOTICE,
  };
}

// ---------------------------------------------------------------------------
// get_menu
// ---------------------------------------------------------------------------

export function getMenu(user: User, params: GetMenuInputType): GetMenuOutput {
  const cat = getCatalog();
  const r = cat.restaurantById.get(params.restaurant_id.trim().toUpperCase());
  if (!r) {
    const cityScope = cat.restaurants.filter((x) => x.city.toLowerCase() === normalizeCity(user.city).toLowerCase());
    const scored = cityScope
      .map((x) => ({ x, score: nameSimilarity(params.restaurant_id, x.name) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.x.rating - a.x.rating)
      .slice(0, 4)
      .map((s) => toSuggestion(s.x));
    const suggestions = scored.length
      ? scored
      : cityScope
          .filter((x) => x.is_open)
          .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id))
          .slice(0, 3)
          .map(toSuggestion);
    return {
      ok: false,
      code: 'RESTAURANT_NOT_FOUND',
      message: `Restaurant "${params.restaurant_id}" was not found. Use search_restaurants to find a restaurant id first.`,
      dishes: [],
      total_dishes: 0,
      allowed_count: 0,
      filters: [],
      suggestions,
      data_notice: DATA_NOTICE,
    };
  }

  const constraints = effectiveConstraints(user, {
    exclude_allergens: normalizeAllergens(params.exclude_allergens),
    veg_only: params.veg_only,
    jain_only: params.jain_only,
  });
  const travel = travelInfo(user, r, config.riderSpeedKmh);
  const all = cat.dishesByRestaurant.get(r.id) ?? [];
  const annotated = all.map((d) => annotateDish(d, r, user, constraints.user, travel.travel_minutes));
  const allowedCount = annotated.filter((d) => d.safe_for_user).length;

  const tokens = queryTokens(params.query);
  const dessertHint = wantsDessert(params.query);
  const effectiveCourse: Course | undefined = params.course && params.course !== 'any' ? params.course : dessertHint ? 'dessert' : undefined;
  const filters: string[] = [];
  if (params.only_safe) filters.push('only_safe');
  if (params.query) filters.push(`query=${tokens.join(' ')}`);
  if (params.max_price != null) filters.push(`max_price<=${params.max_price}`);
  if (params.min_spice_level != null) filters.push(`spice_level>=${params.min_spice_level}`);
  if (params.max_spice_level != null) filters.push(`spice_level<=${params.max_spice_level}`);
  if (effectiveCourse) filters.push(`course=${effectiveCourse}`);
  if (params.veg_only) filters.push('veg_only');
  if (params.jain_only) filters.push('jain_only');

  const dishes = annotated
    .filter((d) => {
      if (params.only_safe && !d.safe_for_user) return false;
      if (params.max_price != null && d.price > params.max_price) return false;
      if (params.min_spice_level != null && d.spice_level < params.min_spice_level) return false;
      if (params.max_spice_level != null && d.spice_level > params.max_spice_level) return false;
      if (effectiveCourse && !courseMatches(d.category, effectiveCourse)) return false;
      if (params.query && tokens.length > 0 && !dishNameMatches(d.name, tokens) && !restaurantTextMatches(r, tokens)) return false;
      return true;
    })
    .sort(compareDishes);

  const openNote = r.is_open ? '' : ` Currently CLOSED (hours ${r.open_hours}) — it cannot accept orders right now.`;
  return {
    ok: true,
    message: `Menu for ${r.name} (${r.id}, ${r.cuisine}, ${r.city}): ${all.length} dishes, ${allowedCount} safe for this user's ${constraints.diet} diet${
      constraints.allergens.length ? ` without ${constraints.allergens.join(', ')}` : ''
    }. ETA includes ${travel.travel_minutes} min travel.${openNote}`,
    restaurant: {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: r.description,
      rating: r.rating,
      price_band: r.price_band,
      is_open: r.is_open,
      accepting_orders: r.is_open,
      open_hours: r.open_hours,
      distance_km: travel.distance_km,
      travel_minutes: travel.travel_minutes,
    },
    dishes,
    total_dishes: all.length,
    allowed_count: allowedCount,
    filters,
    data_notice: DATA_NOTICE,
  };
}

/**
 * Safe alternatives for a blocked dish: same cuisine first, then same category, open restaurants
 * in the user's city, respecting the user's diet and allergens.
 */
export function findSafeAlternatives(
  user: User,
  opts: { blockedDishId?: string; cuisine?: string; category?: Course; limit?: number; excludeRestaurantId?: string; requireNonVeg?: boolean },
): DishView[] {
  const cat = getCatalog();
  const limit = opts.limit ?? 3;
  const cityLower = normalizeCity(user.city).toLowerCase();
  const constraints = effectiveConstraints(user);
  const scored: Array<{ view: DishView; score: number }> = [];
  for (const r of cat.restaurants) {
    if (!r.is_open || r.city.toLowerCase() !== cityLower) continue;
    if (opts.excludeRestaurantId && r.id === opts.excludeRestaurantId) continue;
    const travel = travelInfo(user, r, config.riderSpeedKmh);
    for (const d of cat.dishesByRestaurant.get(r.id) ?? []) {
      if (opts.blockedDishId && d.id === opts.blockedDishId) continue;
      const view = annotateDish(d, r, user, constraints.user, travel.travel_minutes);
      if (!view.safe_for_user) continue;
      if (opts.category && opts.category !== 'any' && view.category !== opts.category) continue;
      if (opts.requireNonVeg && d.veg_type === 'veg') continue;
      let score = d.rating * 2 - travel.travel_minutes / 30;
      if (opts.cuisine && r.cuisine === opts.cuisine) score += 3;
      scored.push({ view, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || compareDishes(a.view, b.view));
  // Prefer variety across cuisines so the suggestion is not just the same kitchen.
  const out: DishView[] = [];
  const seenCuisine = new Map<string, number>();
  for (const s of scored) {
    const count = seenCuisine.get(s.view.cuisine) ?? 0;
    if (count >= 1 && out.length < limit && scored.length > limit * 2) continue;
    out.push(s.view);
    seenCuisine.set(s.view.cuisine, count + 1);
    if (out.length >= limit) break;
  }
  return out;
}

/** Restaurants near the city (used by the "no results" fallback). */
export function topRestaurantsInCity(city: string, limit = 3): CatalogRestaurant[] {
  const cityLower = normalizeCity(city).toLowerCase();
  return getCatalog()
    .restaurants.filter((r) => r.is_open && r.city.toLowerCase() === cityLower)
    .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id))
    .slice(0, limit);
}

export { userLocation, cityCenter, normalizeDiet, categoryForCuisine };
