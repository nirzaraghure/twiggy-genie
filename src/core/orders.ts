import crypto from 'node:crypto';
import { config } from '../config.js';
import { dbAll, dbGet, dbRun, dbTransaction, type ConfirmationRow, type OrderItemRow, type OrderRow } from '../db/index.js';
import { orderBus } from './bus.js';
import { buildCart, cartFingerprint, getCartRows, validateCartAgainstUser, viewCart, type CartJoinRow } from './cart.js';
import { getCatalog } from './catalog.js';
import { travelInfo } from './geo.js';
import { normalizeAllergens, rupee } from './guardrails.js';
import type {
  CancelOrderInputType,
  CancelOrderOutput,
  Cart,
  GetPastOrdersOutput,
  Order,
  OrderItem,
  OrderPreview,
  OrderStatus,
  PlaceOrderInputType,
  PlaceOrderOutput,
  PreviewOrderOutput,
  TimelineEvent,
  TrackOrderInputType,
  TrackOrderOutput,
  User,
  UsualDish,
} from './schemas.js';

export const STATUS_FLOW: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

export const STATUS_LABELS: Record<OrderStatus, string> = {
  PLACED: 'Order placed',
  ACCEPTED: 'Restaurant accepted',
  PREPARING: 'Being prepared',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

const STAGE_NOTES: Partial<Record<OrderStatus, string>> = {
  PLACED: 'Order received by Twiggy. Waiting for the restaurant to accept.',
  ACCEPTED: 'The restaurant accepted your order.',
  PREPARING: 'The kitchen is preparing your food.',
  OUT_FOR_DELIVERY: 'Your rider picked up the order.',
  DELIVERED: 'Order delivered. Enjoy your meal!',
};

const CANCELLABLE: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING'];

function stageSecondsFor(stageIndex: number): number {
  const arr = config.simulatorStageSeconds;
  return arr[Math.min(stageIndex, arr.length - 1)] ?? 8;
}

// ---------------------------------------------------------------------------
// Row -> API object
// ---------------------------------------------------------------------------

function statusMessage(status: OrderStatus, orderId: string, restaurantName: string, etaMinutes: number, minutesLeft: number): string {
  switch (status) {
    case 'PLACED':
      return `Order ${orderId} at ${restaurantName} is placed and waiting for the restaurant to accept it. Estimated delivery in ~${etaMinutes} min.`;
    case 'ACCEPTED':
      return `Order ${orderId} was accepted by ${restaurantName} and will be prepared shortly. Estimated delivery in ~${etaMinutes} min.`;
    case 'PREPARING':
      return `Order ${orderId} is being prepared at ${restaurantName}.${minutesLeft > 0 ? ` About ${minutesLeft} min to go.` : ''}`;
    case 'OUT_FOR_DELIVERY':
      return `Order ${orderId} is out for delivery.${minutesLeft > 0 ? ` Arriving in about ${minutesLeft} min.` : ' Arriving shortly.'}`;
    case 'DELIVERED':
      return `Order ${orderId} from ${restaurantName} was delivered. Enjoy your meal!`;
    case 'CANCELLED':
      return `Order ${orderId} was cancelled.`;
  }
}

export async function orderRowToOrder(row: OrderRow): Promise<Order> {
  const cat = getCatalog();
  const restaurant = cat.restaurantById.get(row.restaurant_id);
  const itemRows = await dbAll<OrderItemRow>('SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC', row.id);
  const items: OrderItem[] = itemRows.map((i) => {
    let allergens: string[] = [];
    try {
      allergens = normalizeAllergens(JSON.parse(i.allergens) as string[]);
    } catch {
      allergens = [];
    }
    return {
      dish_id: i.dish_id,
      name: i.name,
      price: i.price,
      quantity: i.quantity,
      line_total: Math.round(i.price * i.quantity * 100) / 100,
      veg_type: i.veg_type,
      allergens,
    };
  });
  const eventRows = await dbAll<{ status: OrderStatus; at: string; note: string | null }>(
    'SELECT status, at, note FROM order_events WHERE order_id = ? ORDER BY id ASC',
    row.id,
  );
  const timeline: TimelineEvent[] = eventRows.map((e) => ({
    status: e.status,
    label: STATUS_LABELS[e.status] ?? e.status,
    at: e.at,
    ...(e.note ? { note: e.note } : {}),
  }));
  const status = row.status as OrderStatus;
  const etaMs = new Date(row.estimated_delivery_at).getTime();
  const minutesLeft = Math.max(0, Math.round((etaMs - Date.now()) / 60000));
  const idx = STATUS_FLOW.indexOf(status);
  const nextStatus: OrderStatus | null = status === 'DELIVERED' || status === 'CANCELLED' || idx < 0 ? null : STATUS_FLOW[idx + 1] ?? null;
  const restaurantName = restaurant?.name ?? row.restaurant_id;
  return {
    id: row.id,
    user_id: row.user_id,
    restaurant: {
      id: row.restaurant_id,
      name: restaurantName,
      city: restaurant?.city ?? '',
      cuisine: restaurant?.cuisine ?? '',
    },
    status,
    status_label: STATUS_LABELS[status] ?? status,
    items,
    item_count: row.item_count,
    subtotal: row.subtotal,
    total: row.total,
    currency: 'INR',
    eta_minutes: row.eta_minutes,
    delivery_address: row.delivery_address,
    placed_at: row.placed_at,
    updated_at: row.updated_at,
    estimated_delivery_at: row.estimated_delivery_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    can_cancel: CANCELLABLE.includes(status),
    next_status: nextStatus,
    timeline,
    message: statusMessage(status, row.id, restaurantName, row.eta_minutes, minutesLeft),
    confirmation_id: row.confirmation_id,
  };
}

async function getOrderRow(orderId: string): Promise<OrderRow | undefined> {
  return dbGet<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId.trim().toUpperCase());
}

// ---------------------------------------------------------------------------
// preview_order
// ---------------------------------------------------------------------------

export async function previewOrder(user: User): Promise<PreviewOrderOutput> {
  const rows = await getCartRows(user.id);
  if (rows.length === 0) {
    return { ok: false, code: 'CART_EMPTY', message: 'Your cart is empty. Add dishes with add_to_cart before calling preview_order.' };
  }
  const cart = await buildCart(user);
  const restaurant = cart.restaurant!;
  if (!restaurant.is_open) {
    return {
      ok: false,
      code: 'RESTAURANT_CLOSED',
      message: `${restaurant.name} is currently closed (hours ${restaurant.open_hours}) and cannot accept orders. Nothing can be placed from this cart right now.`,
    };
  }
  const violations = validateCartAgainstUser(user, rows);
  if (violations.length > 0) {
    return {
      ok: false,
      code: 'GUARDRAIL_VIOLATION',
      message: `Some items conflict with your profile and must be removed before ordering: ${violations
        .map((v) => `${v.name} (${v.reasons.join('; ')})`)
        .join(', ')}. Nothing was confirmed.`,
      violations,
    };
  }

  const fingerprint = cartFingerprint(
    restaurant.id,
    rows.map((r) => ({ dish_id: r.id, quantity: r.quantity, unit_price: r.price })),
  );
  const now = Date.now();
  const expiresAtMs = now + config.confirmationTtlSeconds * 1000;
  const confirmationId = `cfm_${crypto.randomBytes(12).toString('hex')}`;
  const highValue = cart.total > config.extraConfirmAbove;

  await dbRun(
    `INSERT INTO confirmations (id, user_id, restaurant_id, cart_hash, total, high_value, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    confirmationId,
    user.id,
    restaurant.id,
    fingerprint,
    cart.total,
    highValue ? 1 : 0,
    new Date(now).toISOString(),
    expiresAtMs,
  );

  const preview: OrderPreview = {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      travel_minutes: restaurant.travel_minutes,
    },
    items: cart.items,
    item_count: cart.item_count,
    subtotal: cart.subtotal,
    delivery_fee: 0,
    total: cart.total,
    currency: 'INR',
    high_value: highValue,
    requires_extra_confirmation: highValue,
    eta_minutes: cart.eta_minutes ?? 30,
    delivery_address: user.address,
    checks: { diet: 'passed', allergens: 'passed', restaurant_open: true },
    warnings: cart.warnings,
  };

  const message = highValue
    ? `Preview ready: ${cart.item_count} item(s) from ${restaurant.name}, total ${rupee(cart.total)}. This is ABOVE ${rupee(
        config.extraConfirmAbove,
      )}: the user must be asked again and explicitly confirm the high-value total. After they say yes, call place_order with this confirmation_id and confirm_over_budget=true.`
    : `Preview ready: ${cart.item_count} item(s) from ${restaurant.name}, total ${rupee(cart.total)}, ETA ~${preview.eta_minutes} min. Show this preview to the user and wait for their explicit "yes" before calling place_order with this confirmation_id.`;

  return {
    ok: true,
    message,
    confirmation_id: confirmationId,
    expires_at: new Date(expiresAtMs).toISOString(),
    expires_in_seconds: Math.round((expiresAtMs - now) / 1000),
    requires_extra_confirmation: highValue,
    preview,
  };
}

// ---------------------------------------------------------------------------
// place_order
// ---------------------------------------------------------------------------

async function generateOrderId(): Promise<string> {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = crypto.randomBytes(6);
    let id = '';
    for (let i = 0; i < 6; i++) id += alphabet[bytes[i] % alphabet.length];
    const candidate = `TWG-${id}`;
    if (!(await getOrderRow(candidate))) return candidate;
  }
  return `TWG-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

export async function placeOrder(user: User, input: PlaceOrderInputType): Promise<PlaceOrderOutput> {
  const confirmationId = (input.confirmation_id || '').trim();
  const conf = await dbGet<ConfirmationRow>('SELECT * FROM confirmations WHERE id = ?', confirmationId);

  if (!conf || conf.user_id !== user.id) {
    return {
      ok: false,
      code: 'CONFIRMATION_INVALID',
      message:
        'No valid order confirmation found for that confirmation_id. An order can only be placed with a confirmation id returned by preview_order for this user. Call preview_order first, show the preview to the user, and only place the order after they confirm.',
    };
  }
  if (conf.used_at) {
    return {
      ok: false,
      code: 'CONFIRMATION_ALREADY_USED',
      message: `This confirmation was already used to place order ${conf.order_id}. A confirmation id is single-use; call preview_order again for a new order.`,
      existing_order_id: conf.order_id ?? undefined,
    };
  }
  const nowMs = Date.now();
  if (conf.expires_at <= nowMs) {
    return {
      ok: false,
      code: 'CONFIRMATION_EXPIRED',
      message: `This confirmation expired at ${new Date(conf.expires_at).toISOString()}. Call preview_order again and re-confirm with the user before placing the order.`,
    };
  }

  const rows = await getCartRows(user.id);
  if (rows.length === 0) {
    return {
      ok: false,
      code: 'CART_CHANGED',
      message: 'Your cart is empty or has changed since the preview was created. Call preview_order again to get a fresh confirmation.',
    };
  }
  const cart = await buildCart(user);
  const restaurant = cart.restaurant!;
  if (!restaurant.is_open) {
    return {
      ok: false,
      code: 'RESTAURANT_CLOSED',
      message: `${restaurant.name} is currently closed (hours ${restaurant.open_hours}) and cannot accept orders.`,
    };
  }
  const fingerprint = cartFingerprint(
    restaurant.id,
    rows.map((r) => ({ dish_id: r.id, quantity: r.quantity, unit_price: r.price })),
  );
  if (fingerprint !== conf.cart_hash) {
    return {
      ok: false,
      code: 'CART_CHANGED',
      message: 'Your cart changed after this preview was created, so the confirmation is no longer valid. Call preview_order again and re-confirm with the user.',
    };
  }
  const violations = validateCartAgainstUser(user, rows);
  if (violations.length > 0) {
    return {
      ok: false,
      code: 'GUARDRAIL_VIOLATION',
      message: `Some items conflict with your profile: ${violations.map((v) => `${v.name} (${v.reasons.join('; ')})`).join(', ')}. Nothing was ordered.`,
      // violations are surfaced in the text content; the structured payload stays schema-compatible
    };
  }
  const highValue = conf.high_value === 1 || cart.total > config.extraConfirmAbove;
  if (highValue && input.confirm_over_budget !== true) {
    return {
      ok: false,
      code: 'OVER_BUDGET_CONFIRMATION_REQUIRED',
      message: `Total ${rupee(cart.total)} is above ${rupee(
        config.extraConfirmAbove,
      )}. Ask the user again to explicitly confirm this high-value order. Then call place_order again with the same confirmation_id and confirm_over_budget=true. Nothing was ordered yet.`,
    };
  }

  const orderId = await generateOrderId();
  const placedAt = new Date(nowMs).toISOString();
  const etaMinutes = cart.eta_minutes ?? 30;
  const estimatedDeliveryAt = new Date(nowMs + etaMinutes * 60 * 1000).toISOString();
  const nextTransitionAt = nowMs + stageSecondsFor(0) * 1000;

  await dbTransaction(async () => {
    await dbRun(
      `INSERT INTO orders (id, user_id, restaurant_id, status, stage_index, item_count, subtotal, total, eta_minutes, delivery_address, placed_at, updated_at, estimated_delivery_at, next_transition_at, confirmation_id)
       VALUES (?, ?, ?, 'PLACED', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId,
      user.id,
      restaurant.id,
      cart.item_count,
      cart.subtotal,
      cart.total,
      etaMinutes,
      user.address,
      placedAt,
      placedAt,
      estimatedDeliveryAt,
      nextTransitionAt,
      confirmationId,
    );
    for (const item of cart.items) {
      await dbRun(
        `INSERT INTO order_items (order_id, dish_id, name, price, quantity, veg_type, allergens, prep_minutes, spice_level)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        orderId,
        item.dish_id,
        item.name,
        item.unit_price,
        item.quantity,
        item.veg_type,
        JSON.stringify(item.allergens),
        item.prep_minutes,
        item.spice_level,
      );
    }
    await dbRun('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)', orderId, 'PLACED', placedAt, STAGE_NOTES.PLACED ?? null);
    await dbRun('DELETE FROM cart_items WHERE user_id = ?', user.id);
    await dbRun('UPDATE confirmations SET used_at = ?, order_id = ? WHERE id = ?', placedAt, orderId, confirmationId);
  });

  const order = await orderRowToOrder((await getOrderRow(orderId))!);
  orderBus.publish({ userId: user.id, order });
  return {
    ok: true,
    message: `${order.message} Order id: ${order.id}. Use track_order("${order.id}") to follow its status.`,
    order,
    // The cart is emptied when an order is placed; include the fresh (empty) cart so clients and agents stay in sync.
    cart: (await viewCart(user)).cart,
  };
}

// ---------------------------------------------------------------------------
// Simulator: PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
// ---------------------------------------------------------------------------

async function advanceRow(row: OrderRow, atMs: number): Promise<OrderRow> {
  const idx = Math.max(0, STATUS_FLOW.indexOf(row.status as OrderStatus));
  if (row.status === 'CANCELLED' || row.status === 'DELIVERED' || idx >= STATUS_FLOW.length - 1) return row;
  const nextIdx = idx + 1;
  const nextStatus = STATUS_FLOW[nextIdx];
  const atIso = new Date(atMs).toISOString();
  const delivered = nextStatus === 'DELIVERED';
  const nextTransition = delivered ? null : atMs + stageSecondsFor(nextIdx) * 1000;
  await dbRun(
    'UPDATE orders SET status = ?, stage_index = ?, updated_at = ?, next_transition_at = ?, delivered_at = ? WHERE id = ?',
    nextStatus,
    nextIdx,
    atIso,
    nextTransition,
    delivered ? atIso : null,
    row.id,
  );
  await dbRun('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)', row.id, nextStatus, atIso, STAGE_NOTES[nextStatus] ?? null);
  return (await dbGet<OrderRow>('SELECT * FROM orders WHERE id = ?', row.id))!;
}

/**
 * Advance every order whose next transition time has passed. Safe to call often:
 * the simulator interval calls it, and track/list calls it too so state is never stale.
 */
export async function advanceDueOrders(nowMs: number = Date.now()): Promise<number> {
  const due = await dbAll<OrderRow>(
    `SELECT * FROM orders WHERE next_transition_at IS NOT NULL AND next_transition_at <= ? AND status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY next_transition_at ASC`,
    nowMs,
  );
  let transitions = 0;
  for (const original of due) {
    const atMs = Math.min(Math.max(original.next_transition_at ?? nowMs, new Date(original.placed_at).getTime()), nowMs);
    const row = await advanceRow(original, atMs);
    transitions++;
    orderBus.publish({ userId: row.user_id, order: await orderRowToOrder(row) });
  }
  return transitions;
}

/** Force the next stage immediately (demo / tests). Returns the updated order. */
export async function forceAdvanceOrder(orderId: string): Promise<Order | null> {
  const row = await getOrderRow(orderId);
  if (!row) return null;
  if (row.status === 'DELIVERED' || row.status === 'CANCELLED') return orderRowToOrder(row);
  const updated = await advanceRow(row, Date.now());
  const order = await orderRowToOrder(updated);
  orderBus.publish({ userId: updated.user_id, order });
  return order;
}

let simulatorTimer: NodeJS.Timeout | null = null;

export function startSimulator(intervalMs = 1000): void {
  if (simulatorTimer) return;
  simulatorTimer = setInterval(() => {
    try {
      void advanceDueOrders().catch((err) => console.error('[simulator] tick failed', err));
    } catch (err) {
      console.error('[simulator] tick failed', err);
    }
  }, intervalMs);
  simulatorTimer.unref?.();
}

export function stopSimulator(): void {
  if (simulatorTimer) {
    clearInterval(simulatorTimer);
    simulatorTimer = null;
  }
}

// ---------------------------------------------------------------------------
// track_order / cancel_order / history
// ---------------------------------------------------------------------------

export async function trackOrder(user: User, input: TrackOrderInputType): Promise<TrackOrderOutput> {
  await advanceDueOrders();
  let row: OrderRow | undefined;
  const wanted = input.order_id?.trim();
  if (wanted) {
    row = await getOrderRow(wanted);
    if (!row || row.user_id !== user.id) {
      return { ok: false, code: 'ORDER_NOT_FOUND', message: `No order "${wanted}" was found for your account. Use the order id returned by place_order, or omit order_id to track your latest order.` };
    }
  } else {
    row =
      (await dbGet<OrderRow>(
        `SELECT * FROM orders WHERE user_id = ? AND status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY placed_at DESC LIMIT 1`,
        user.id,
      )) ?? (await dbGet<OrderRow>('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1', user.id));
    if (!row) {
      return { ok: false, code: 'ORDER_NOT_FOUND', message: 'You have no orders yet. Add items to your cart, preview the order and place it first.' };
    }
  }
  const order = await orderRowToOrder(row);
  const parts = [`Order ${order.id} is ${order.status} (${order.status_label})`];
  parts.push(order.message);
  if (order.next_status) parts.push(`Next update: ${STATUS_LABELS[order.next_status]}.`);
  return { ok: true, message: parts.join(' '), order };
}

export async function cancelOrder(user: User, input: CancelOrderInputType): Promise<CancelOrderOutput> {
  await advanceDueOrders();
  const row = await getOrderRow(input.order_id);
  if (!row || row.user_id !== user.id) {
    return { ok: false, code: 'ORDER_NOT_FOUND', message: `No order "${input.order_id}" was found for your account.` };
  }
  if (row.status === 'CANCELLED') {
    return { ok: false, code: 'CANNOT_CANCEL', message: `Order ${row.id} is already cancelled.`, order: await orderRowToOrder(row) };
  }
  if (!CANCELLABLE.includes(row.status as OrderStatus)) {
    return {
      ok: false,
      code: 'CANNOT_CANCEL',
      message:
        row.status === 'DELIVERED'
          ? `Order ${row.id} has already been delivered and can no longer be cancelled.`
          : `Order ${row.id} is already ${row.status.toLowerCase().replace(/_/g, ' ')} and can no longer be cancelled.`,
      order: await orderRowToOrder(row),
    };
  }
  const nowIso = new Date().toISOString();
  const reason = input.reason?.trim() || 'Cancelled by user';
  await dbRun(
    `UPDATE orders SET status = 'CANCELLED', cancelled_at = ?, updated_at = ?, next_transition_at = NULL, cancel_reason = ? WHERE id = ?`,
    nowIso,
    nowIso,
    reason,
    row.id,
  );
  await dbRun('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)', row.id, 'CANCELLED', nowIso, reason);
  const order = await orderRowToOrder((await getOrderRow(row.id))!);
  orderBus.publish({ userId: user.id, order });
  return { ok: true, message: `Order ${order.id} from ${order.restaurant.name} was cancelled. You were not charged.`, order };
}

export interface UpdateOrderWithCartOutput extends Record<string, unknown> {
  ok: true;
  message: string;
  order: Order;
  cart: Cart;
}

/** Merge the user's current cart into an active order from the same restaurant. */
export async function updateOrderWithCart(
  user: User,
  orderIdRaw: string,
): Promise<UpdateOrderWithCartOutput | ({ ok: false; code: string; message: string } & Record<string, unknown>)> {
  await advanceDueOrders();
  const orderId = orderIdRaw.trim().toUpperCase();
  const row = await getOrderRow(orderId);
  if (!row || row.user_id !== user.id) {
    return { ok: false, code: 'ORDER_NOT_FOUND', message: `No order "${orderIdRaw}" was found for your account.` };
  }
  if (!CANCELLABLE.includes(row.status as OrderStatus)) {
    return {
      ok: false,
      code: 'ORDER_CANNOT_BE_UPDATED',
      message: `Order ${row.id} is ${row.status.toLowerCase().replace(/_/g, ' ')} and can no longer be updated.`,
    };
  }

  const cartRows = await getCartRows(user.id);
  if (cartRows.length === 0) {
    return { ok: false, code: 'CART_EMPTY', message: 'Your cart is empty. Add an item first, then update this order.' };
  }
  if (cartRows[0].restaurant_id !== row.restaurant_id) {
    return {
      ok: false,
      code: 'ORDER_RESTAURANT_CONFLICT',
      message: `Your cart is from another restaurant. The items added to order ${row.id} must come from the same restaurant.`,
    };
  }

  const violations = validateCartAgainstUser(user, cartRows);
  if (violations.length > 0) {
    return {
      ok: false,
      code: 'GUARDRAIL_VIOLATION',
      message: `Some cart items conflict with your profile: ${violations.map((v) => `${v.name} (${v.reasons.join('; ')})`).join(', ')}.`,
    };
  }

  const restaurant = getCatalog().restaurantById.get(row.restaurant_id);
  if (!restaurant || !restaurant.is_open) {
    return { ok: false, code: 'RESTAURANT_CLOSED', message: `${restaurant?.name ?? row.restaurant_id} is closed and cannot update this order.` };
  }

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  await dbTransaction(async () => {
    for (const cartRow of cartRows) {
      const existing = await dbGet<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = ? AND dish_id = ?',
        row.id,
        cartRow.id,
      );
      if (existing) {
        await dbRun(
          'UPDATE order_items SET quantity = quantity + ? WHERE order_id = ? AND dish_id = ?',
          cartRow.quantity,
          row.id,
          cartRow.id,
        );
      } else {
        await dbRun(
          `INSERT INTO order_items (order_id, dish_id, name, price, quantity, veg_type, allergens, prep_minutes, spice_level)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row.id,
          cartRow.id,
          cartRow.name,
          cartRow.price,
          cartRow.quantity,
          cartRow.veg_type,
          cartRow.allergens,
          cartRow.prep_minutes,
          cartRow.spice_level,
        );
      }
    }

    const totals = (await dbGet<{ item_count: number; subtotal: number; max_prep: number }>(
      `SELECT COALESCE(SUM(quantity), 0) AS item_count,
              COALESCE(SUM(price * quantity), 0) AS subtotal,
              COALESCE(MAX(prep_minutes), 0) AS max_prep
       FROM order_items WHERE order_id = ?`,
      row.id,
    ))!;
    const travel = travelInfo(user, restaurant, config.riderSpeedKmh);
    const etaMinutes = totals.max_prep + travel.travel_minutes;
    const estimatedDeliveryAt = new Date(now + etaMinutes * 60 * 1000).toISOString();
    await dbRun(
      `UPDATE orders SET item_count = ?, subtotal = ?, total = ?, eta_minutes = ?, updated_at = ?, estimated_delivery_at = ? WHERE id = ?`,
      totals.item_count,
      totals.subtotal,
      totals.subtotal,
      etaMinutes,
      nowIso,
      estimatedDeliveryAt,
      row.id,
    );
    await dbRun('DELETE FROM cart_items WHERE user_id = ?', user.id);
  });

  const order = await orderRowToOrder((await getOrderRow(row.id))!);
  orderBus.publish({ userId: user.id, order });
  return {
    ok: true,
    message: `Order ${order.id} was updated with the items from your cart.`,
    order,
    cart: (await viewCart(user)).cart,
  };
}

export async function listOrders(user: User, limit = 20): Promise<Order[]> {
  await advanceDueOrders();
  const rows = await dbAll<OrderRow>('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?', user.id, limit);
  return Promise.all(rows.map(orderRowToOrder));
}

export async function listActiveOrders(user: User): Promise<Order[]> {
  await advanceDueOrders();
  const rows = await dbAll<OrderRow>(`SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 5`, user.id);
  const orders = await Promise.all(rows.map(orderRowToOrder));
  return orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
}

export async function getOrderForUser(user: User, orderId: string): Promise<Order | null> {
  await advanceDueOrders();
  const row = await getOrderRow(orderId);
  if (!row || row.user_id !== user.id) return null;
  return orderRowToOrder(row);
}

export async function getPastOrders(user: User, limit = 5): Promise<GetPastOrdersOutput> {
  await advanceDueOrders();
  const rows = await dbAll<OrderRow>(`SELECT * FROM orders WHERE user_id = ? AND status != 'CANCELLED' ORDER BY placed_at DESC LIMIT ?`, user.id, limit);
  const orders = await Promise.all(rows.map(orderRowToOrder));

  const aggregates = await dbAll<{ dish_id: string; name: string; restaurant_id: string; times_ordered: number; last_price: number; last_at: string }>(
    `SELECT oi.dish_id AS dish_id, oi.name AS name, o.restaurant_id AS restaurant_id, SUM(oi.quantity) AS times_ordered,
            MAX(oi.price) AS last_price, MAX(o.placed_at) AS last_at
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.user_id = ? AND o.status != 'CANCELLED'
     GROUP BY oi.dish_id
     ORDER BY times_ordered DESC, last_at DESC
     LIMIT 5`,
    user.id,
  );
  const cat = getCatalog();
  const top_dishes: UsualDish[] = aggregates.map((a) => ({
    dish_id: a.dish_id,
    name: a.name,
    restaurant_id: a.restaurant_id,
    restaurant_name: cat.restaurantById.get(a.restaurant_id)?.name ?? a.restaurant_id,
    times_ordered: Number(a.times_ordered),
    last_price: a.last_price,
  }));
  const usual = top_dishes[0] ?? null;
  return {
    ok: true,
    message: usual
      ? `Your usual is ${usual.name} from ${usual.restaurant_name} (ordered ${usual.times_ordered} time${usual.times_ordered === 1 ? '' : 's'}).`
      : 'No past orders yet.',
    orders,
    usual,
    top_dishes,
  };
}

/** Auto-cancel helper for the eval harness cleanup (not exposed via API). */
export async function _debugCancelAll(userId: string): Promise<void> {
  const rows = await dbAll<OrderRow>(`SELECT * FROM orders WHERE user_id = ? AND status NOT IN ('DELIVERED','CANCELLED')`, userId);
  const nowIso = new Date().toISOString();
  for (const r of rows) {
    await dbRun(`UPDATE orders SET status='CANCELLED', cancelled_at=?, updated_at=?, next_transition_at=NULL, cancel_reason='eval cleanup' WHERE id=?`, nowIso, nowIso, r.id);
  }
}
