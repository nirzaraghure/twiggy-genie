import { Router } from 'express';
import { getMenu, searchRestaurants, getCatalog, canonicalCuisine } from '../core/catalog.js';
import { KNOWN_CITIES, CITY_CENTERS } from '../core/geo.js';
import { requireAuth, currentUser, qStr, qNum, qBool } from './helpers.js';

/** Twiggy Commerce API: restaurants and menus. */
export function createCatalogRouter(): Router {
  const router = Router();

  // Public reference data
  router.get('/cities', (_req, res) => {
    res.json({ ok: true, cities: KNOWN_CITIES.map((name) => ({ name, ...CITY_CENTERS[name] })) });
  });

  router.get('/cuisines', (_req, res) => {
    const cuisines = [...new Set(getCatalog().restaurants.map((r) => r.cuisine))].sort();
    res.json({ ok: true, cuisines });
  });

  // GET /api/restaurants — search with filters (cuisine, veg, price, rating, ETA, spice, course...)
  router.get('/restaurants', requireAuth, (req, res) => {
    const user = currentUser(res);
    const exclude = qStr(req, 'exclude_allergens');
    const course = qStr(req, 'course');
    const sort = qStr(req, 'sort');
    const result = searchRestaurants(user, {
      query: qStr(req, 'query') ?? qStr(req, 'q'),
      restaurant: qStr(req, 'restaurant'),
      city: qStr(req, 'city'),
      cuisine: qStr(req, 'cuisine') ?? undefined,
      max_price: qNum(req, 'max_price'),
      min_spice_level: qNum(req, 'min_spice_level'),
      max_spice_level: qNum(req, 'max_spice_level'),
      max_eta_minutes: qNum(req, 'max_eta_minutes'),
      min_rating: qNum(req, 'min_rating'),
      course: course && ['main', 'snack', 'dessert', 'any'].includes(course) ? (course as 'main' | 'snack' | 'dessert' | 'any') : undefined,
      exclude_allergens: exclude ? exclude.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      veg_only: qBool(req, 'veg_only') ?? qBool(req, 'veg'),
      jain_only: qBool(req, 'jain_only') ?? qBool(req, 'jain'),
      include_closed: qBool(req, 'include_closed'),
      sort: sort && ['relevance', 'rating', 'eta', 'price_asc', 'price_desc'].includes(sort) ? (sort as 'relevance' | 'rating' | 'eta' | 'price_asc' | 'price_desc') : undefined,
      limit: qNum(req, 'limit'),
      dishes_per_restaurant: qNum(req, 'dishes_per_restaurant'),
    });
    res.json(result);
  });

  // GET /api/restaurants/:id — full menu annotated for the current user
  router.get('/restaurants/:id', requireAuth, (req, res) => {
    const user = currentUser(res);
    const id = String(req.params.id);
    const result = getMenu(user, {
      restaurant_id: id,
      only_safe: qBool(req, 'only_safe'),
      query: qStr(req, 'query') ?? qStr(req, 'q'),
      max_price: qNum(req, 'max_price'),
      min_spice_level: qNum(req, 'min_spice_level'),
      max_spice_level: qNum(req, 'max_spice_level'),
      course: (() => {
        const c = qStr(req, 'course');
        return c && ['main', 'snack', 'dessert', 'any'].includes(c) ? (c as 'main' | 'snack' | 'dessert' | 'any') : undefined;
      })(),
      exclude_allergens: (() => {
        const e = qStr(req, 'exclude_allergens');
        return e ? e.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      })(),
      veg_only: qBool(req, 'veg_only') ?? qBool(req, 'veg'),
      jain_only: qBool(req, 'jain_only') ?? qBool(req, 'jain'),
    });
    if (!result.ok) {
      res.status(404).json(result);
      return;
    }
    res.json(result);
  });

  router.get('/restaurants/:id/menu', requireAuth, (req, res) => {
    // Alias of GET /api/restaurants/:id
    const user = currentUser(res);
    const result = getMenu(user, { restaurant_id: String(req.params.id), only_safe: qBool(req, 'only_safe'), query: qStr(req, 'query') });
    if (!result.ok) {
      res.status(404).json(result);
      return;
    }
    res.json(result);
  });

  return router;
}

export { canonicalCuisine };
