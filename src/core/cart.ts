import crypto from 'node:crypto';
import { config } from '../config.js';
import { dbAll, dbGet, dbRun, dbTransaction, type DishRow, type RestaurantRow } from '../db/index.js';
import { travelInfo } from './geo.js';
import { categoryForCuisine, checkDishForUser, normalizeAllergens, rupee, type Course } from './guardrails.js';
import { annotateDish, findSafeAlternatives, getCatalog, type CatalogDish, type CatalogRestaurant } from './catalog.js';
import type {
  AddToCartInputType,
  AddToCartOutput,
  Cart,
  CartItem,
  ClearCartOutput,
  UpdateCartItemOutput,
  User,
} from './schemas.js';

interface CartJoinRow extends DishRow {
  quantity: number;
  added_at: string;
}

async function getCartRows(userId: string): Promise<CartJoinRow[]> {
  return dbAll<CartJoinRow>(
    `SELECT d.*, c.quantity, c.added_at FROM cart_items c JOIN dishes d ON d.id = c.dish_id
     WHERE c.user_id = ? ORDER BY c.added_at ASC, d.id ASC`,
    userId,
  );
}

function dishRowToCatalog(row: DishRow): CatalogDish {
  let allergens: string[] = [];
  try {
    allergens = normalizeAllergens(JSON.parse(row.allergens) as string[]);
  } catch {
    allergens = normalizeAllergens(row.allergens.split(/[;,]/));
  }
  return {
    id: row.id,
    restaurant_id: row.restaurant_id,
    name: row.name,
    veg_type: row.veg_type,
    jain_friendly: row.jain_friendly === 1,
    spice_level: row.spice_level,
    allergens,
    allergen_info_known: row.allergen_info_known === 1,
    price: row.price,
    prep_minutes: row.prep_minutes,
    rating: row.rating,
  };
}

/** Deterministic fingerprint of the cart contents; confirmations are bound to it. */
export function cartFingerprint(restaurantId: string, lines: Array<{ dish_id: string; quantity: number; unit_price: number }>): string {
  const body = [...lines]
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
    .map((l) => `${l.dish_id}:${l.quantity}:${l.unit_price}`)
    .join(',');
  return crypto.createHash('sha256').update(`${restaurantId}|${body}`).digest('hex');
}

function emptyCart(): Cart {
  return {
    restaurant: null,
    items: [],
    item_count: 0,
    subtotal: 0,
    total: 0,
    currency: 'INR',
    high_value: false,
    requires_extra_confirmation: false,
    eta_minutes: null,
    warnings: [],
  };
}

/** Build the live cart view for a user (items, totals, ETA, guardrail warnings). */
export async function buildCart(user: User): Promise<Cart> {
  const rows = await getCartRows(user.id);
  if (rows.length === 0) return emptyCart();
  const cat = getCatalog();
  const restaurantId = rows[0].restaurant_id;
  const restaurant = cat.restaurantById.get(restaurantId);
  if (!restaurant) return emptyCart();
  const travel = travelInfo(user, restaurant, config.riderSpeedKmh);

  const items: CartItem[] = [];
  const warnings: string[] = [];
  for (const row of rows) {
    const dish = dishRowToCatalog(row);
    const category = categoryForCuisine(restaurant.cuisine);
    void category;
    const view = annotateDish(dish, restaurant, user, { diet: user.diet, allergens: user.allergens }, travel.travel_minutes);
    if (!view.safe_for_user) {
      warnings.push(`${dish.name} conflicts with your profile: ${view.blocked_reasons.join('; ')}`);
    }
    items.push({
      dish_id: dish.id,
      name: dish.name,
      quantity: row.quantity,
      unit_price: dish.price,
      line_total: Math.round(dish.price * row.quantity * 100) / 100,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      prep_minutes: dish.prep_minutes,
      eta_minutes: view.eta_minutes,
    });
  }
  const subtotal = Math.round(items.reduce((s, i) => s + i.line_total, 0) * 100) / 100;
  const total = subtotal; // menu prices are all-inclusive: no delivery fee or taxes are added
  const itemCount = items.reduce((s, i) => s + i.quantity, 0);
  const highValue = total > config.extraConfirmAbove;
  if (!restaurant.is_open) warnings.push(`${restaurant.name} is currently closed (hours ${restaurant.open_hours}) and cannot accept orders right now.`);
  if (highValue) warnings.push(`Total is above ${rupee(config.extraConfirmAbove)} — a second explicit confirmation is required before placing.`);

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      is_open: restaurant.is_open,
      open_hours: restaurant.open_hours,
      travel_minutes: travel.travel_minutes,
    },
    items,
    item_count: itemCount,
    subtotal,
    total,
    currency: 'INR',
    high_value: highValue,
    requires_extra_confirmation: highValue,
    eta_minutes: items.length ? Math.max(...items.map((i) => i.eta_minutes)) : null,
    warnings,
  };
}

export async function viewCart(user: User): Promise<{ ok: true; message: string; cart: Cart }> {
  const cart = await buildCart(user);
  const message =
    cart.items.length === 0
      ? 'Your cart is empty.'
      : `Cart at ${cart.restaurant?.name}: ${cart.item_count} item(s), total ${rupee(cart.total)}, ETA ~${cart.eta_minutes} min.`;
  return { ok: true, message, cart };
}

export async function clearCart(user: User): Promise<ClearCartOutput> {
  await dbRun('DELETE FROM cart_items WHERE user_id = ?', user.id);
  return { ok: true, message: 'Cart cleared.', cart: emptyCart() };
}

/** Internal helper used by the deterministic agent for alternatives after a blocked add. */
export async function addToCart(user: User, input: AddToCartInputType): Promise<AddToCartOutput> {
  const cat = getCatalog();
  const dishId = input.dish_id.trim().toUpperCase();
  const quantity = input.quantity ?? 1;
  const dish = cat.dishById.get(dishId);
  if (!dish) {
    return {
      ok: false,
      code: 'DISH_NOT_FOUND',
      message: `Dish "${input.dish_id}" does not exist. Use search_restaurants or get_menu to find a valid dish id.`,
    };
  }
  const restaurant = cat.restaurantById.get(dish.restaurant_id);
  if (!restaurant) {
    return { ok: false, code: 'DISH_NOT_FOUND', message: `Dish "${input.dish_id}" has no restaurant.` };
  }

  // --- Guardrail 1 & 2: diet + allergens are enforced here, in code, for every caller. ---
  const check = checkDishForUser(user, {
    ...dish,
    name: dish.name,
    description: restaurant?.description_raw,
  });
  if (!check.allowed) {
    const code =
      check.allergen_conflicts.length > 0
        ? check.diet_conflict
          ? 'ALLERGEN_AND_DIET_VIOLATION'
          : 'ALLERGEN_CONFLICT'
        : check.allergen_uncertain
          ? 'ALLERGEN_UNCERTAIN'
          : 'DIET_VIOLATION';
    const alternatives = findSafeAlternatives(user, {
      blockedDishId: dish.id,
      cuisine: restaurant.cuisine,
      category: categoryForCuisine(restaurant.cuisine) as Course,
      limit: 3,
    });
    return {
      ok: false,
      code,
      message: `Cannot add ${dish.name} (${dish.id}) from ${restaurant.name}: ${check.reasons.join('; ')}. It was NOT added to your cart.${
        alternatives.length ? ` Safe alternatives: ${alternatives.map((a) => `${a.name} (${a.id}) at ${a.restaurant_name}`).join('; ')}.` : ''
      }`,
      blocked: {
        dish_id: dish.id,
        name: dish.name,
        restaurant_id: restaurant.id,
        restaurant_name: restaurant.name,
        price: dish.price,
        allergens: dish.allergens,
        reasons: check.reasons,
      },
      alternatives,
      cart: await buildCart(user),
    };
  }

  // --- Closed restaurants can never receive orders. ---
  if (!restaurant.is_open) {
    return {
      ok: false,
      code: 'RESTAURANT_CLOSED',
      message: `${restaurant.name} (${restaurant.id}) is currently closed (hours ${restaurant.open_hours}) and cannot take orders. Nothing was added to your cart.`,
      cart: await buildCart(user),
    };
  }

  // --- Single-restaurant carts. ---
  const existing = await getCartRows(user.id);
  const currentRestaurantId = existing[0]?.restaurant_id ?? null;
  if (currentRestaurantId && currentRestaurantId !== restaurant.id && !input.replace_cart) {
    const currentRestaurant = cat.restaurantById.get(currentRestaurantId);
    return {
      ok: false,
      code: 'CART_RESTAURANT_CONFLICT',
      message: `Your cart already has items from ${currentRestaurant?.name ?? currentRestaurantId}. A cart can only contain dishes from one restaurant. Ask the user whether to replace the cart with ${restaurant.name}, then call add_to_cart again with replace_cart=true.`,
      conflict: {
        current_restaurant_id: currentRestaurantId,
        current_restaurant_name: currentRestaurant?.name ?? currentRestaurantId,
        new_restaurant_id: restaurant.id,
        new_restaurant_name: restaurant.name,
      },
      cart: await buildCart(user),
    };
  }

  const existingLine = existing.find((r) => r.id === dish.id);
  const newQuantity = (existingLine?.quantity ?? 0) + quantity;
  if (newQuantity > 50) {
    return {
      ok: false,
      code: 'QUANTITY_LIMIT',
      message: `Quantity limit is 50 per dish (you already have ${existingLine?.quantity ?? 0} × ${dish.name}).`,
      cart: await buildCart(user),
    };
  }

  await dbTransaction(async () => {
    if (currentRestaurantId && currentRestaurantId !== restaurant.id && input.replace_cart) {
      await dbRun('DELETE FROM cart_items WHERE user_id = ?', user.id);
    }
    await dbRun(
      `INSERT INTO cart_items (user_id, dish_id, quantity, added_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
      user.id,
      dish.id,
      newQuantity,
      new Date().toISOString(),
    );
  });

  const cart = await buildCart(user);
  return {
    ok: true,
    message: `Added ${quantity} × ${dish.name} (${dish.id}) from ${restaurant.name}. Cart: ${cart.item_count} item(s), total ${rupee(cart.total)}.`,
    cart,
  };
}

export async function updateCartItem(user: User, dishIdRaw: string, quantity: number): Promise<UpdateCartItemOutput> {
  const cat = getCatalog();
  const dishId = dishIdRaw.trim().toUpperCase();
  const rows = await getCartRows(user.id);
  const line = rows.find((r) => r.id === dishId);
  if (!line) {
    return { ok: false, code: 'CART_ITEM_NOT_FOUND', message: `${dishIdRaw} is not in your cart.`, cart: await buildCart(user) };
  }
  if (quantity <= 0) {
    await dbRun('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, dishId);
    const cart = await buildCart(user);
    return { ok: true, message: `Removed ${line.name} from your cart.`, cart };
  }
  if (quantity > 50) {
    return { ok: false, code: 'QUANTITY_LIMIT', message: 'Quantity limit is 50 per dish.', cart: await buildCart(user) };
  }
  // Re-check the guardrails (the profile may have changed since the item was added).
  const dish = dishRowToCatalog(line);
  const restaurant = cat.restaurantById.get(dish.restaurant_id);
  const check = checkDishForUser(user, {
    ...dish,
    name: dish.name,
    description: restaurant?.description_raw,
  });
  if (!check.allowed) {
    await dbRun('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, dishId);
    return {
      ok: false,
      code: 'GUARDRAIL_VIOLATION',
      message: `${line.name} conflicts with your profile (${check.reasons.join('; ')}) and was removed from your cart.`,
      cart: await buildCart(user),
    };
  }
  await dbRun('UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?', quantity, user.id, dishId);
  const cart = await buildCart(user);
  return { ok: true, message: `Updated ${line.name} to ${quantity} × . Cart total ${rupee(cart.total)}.`, cart };
}

/** Guardrail check for the whole cart (used by preview_order and place_order). */
export function validateCartAgainstUser(user: User, rows: CartJoinRow[]): Array<{ dish_id: string; name: string; restaurant_id: string; restaurant_name: string; price: number; allergens: string[]; reasons: string[] }> {
  const cat = getCatalog();
  const violations: Array<{ dish_id: string; name: string; restaurant_id: string; restaurant_name: string; price: number; allergens: string[]; reasons: string[] }> = [];
  for (const row of rows) {
    const dish = dishRowToCatalog(row);
    const restaurant = cat.restaurantById.get(dish.restaurant_id);
    const check = checkDishForUser(user, {
      ...dish,
      name: dish.name,
      description: restaurant?.description_raw,
    });
    if (!check.allowed) {
      violations.push({
        dish_id: dish.id,
        name: dish.name,
        restaurant_id: dish.restaurant_id,
        restaurant_name: restaurant?.name ?? dish.restaurant_id,
        price: dish.price,
        allergens: dish.allergens,
        reasons: check.reasons,
      });
    }
  }
  return violations;
}

export { getCartRows };
export type { CartJoinRow };

/** Used by the REST layer to show which restaurant is currently in the cart. */
export async function cartRestaurantRow(userId: string): Promise<RestaurantRow | undefined> {
  const row = await dbGet<{ restaurant_id: string }>('SELECT restaurant_id FROM cart_items WHERE user_id = ? LIMIT 1', userId);
  if (!row) return undefined;
  return dbGet<RestaurantRow>('SELECT * FROM restaurants WHERE id = ?', row.restaurant_id);
}
