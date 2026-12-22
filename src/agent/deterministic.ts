/**
 * Deterministic Genie agent.
 *
 * A transparent state-machine planner that fulfils every ordering flow without an LLM:
 * it parses the natural-language message, decides the next action, and calls the real MCP
 * tools (search_restaurants / get_menu / add_to_cart / preview_order / place_order ...)
 * through TwiggyMcpClient. Every guardrail (diet, allergens, closed restaurants, preview +
 * explicit yes, ₹2,000 double confirmation) is enforced on the MCP server; this planner never
 * places an order without a pending preview the user explicitly accepted.
 */
import { config } from '../config.js';
import { categoryForCuisine, getCatalog, getDishById, getRestaurantById } from '../core/catalog.js';
import { DIET_LABELS, humanizeAllergen, rupee } from '../core/guardrails.js';
import { STATUS_FLOW, STATUS_LABELS } from '../core/orders.js';
import type {
  Cart,
  CartItem,
  DishView,
  GetMenuOutput,
  Order,
  OrderPreview,
  RestaurantHit,
  SearchRestaurantsOutput,
  UsualDish,
} from '../core/schemas.js';
import { extractRestaurantRef, parseMessage, type ParsedMessage, type QtyChange } from './nlu.js';
import type {
  AgentContext,
  AgentRunResult,
  AltOption,
  CandidateSuggestion,
  ChatEmitter,
  Constraints,
  Pending,
  ToolTraceEntry,
} from './types.js';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type ToolResult = { ok: boolean; data: Record<string, any> };
type DishEntry = { dish: DishView; hit: RestaurantHit };

interface RunState {
  ctx: AgentContext;
  toolCalls: ToolTraceEntry[];
  text: string;
  cart: Cart | null;
  order: Order | null;
  counter: number;
}

function clampQty(n: number | undefined | null): number {
  const v = Math.floor(Number(n ?? 1));
  if (!Number.isFinite(v) || v < 1) return 1;
  return Math.min(50, v);
}

function expandDish(d: any): DishView {
  return {
    id: String(d.id),
    restaurant_id: String(d.restaurant_id),
    restaurant_name: String(d.restaurant_name),
    cuisine: String(d.cuisine ?? ''),
    name: String(d.name),
    category: (d.category ?? 'main') as DishView['category'],
    veg_type: d.veg_type ?? 'veg',
    jain_friendly: Boolean(d.jain_friendly),
    spice_level: Number(d.spice_level ?? 0),
    allergens: Array.isArray(d.allergens) ? d.allergens : [],
    allergen_info_known: d.allergen_info_known !== false,
    allergen_uncertain: d.allergen_uncertain === true,
    price: Number(d.price ?? 0),
    prep_minutes: Number(d.prep_minutes ?? 0),
    rating: Number(d.rating ?? 0),
    eta_minutes: Number(d.eta_minutes ?? 0),
    safe_for_user: d.safe_for_user !== false,
    blocked_reasons: Array.isArray(d.blocked_reasons) ? d.blocked_reasons : [],
  };
}

function userAllergens(ctx: AgentContext): string[] {
  return (ctx.user.allergens ?? []).map((a) => humanizeAllergen(a));
}

function say(run: RunState, text: string): void {
  const t = String(text ?? '').trim();
  if (!t) return;
  const piece = run.text.length > 0 ? `\n\n${t}` : t;
  run.text += piece;
  run.ctx.emit.token(piece);
}

/** Call one MCP tool, emitting tool_call / tool_result events and tracking cart/order state. */
async function callTool(run: RunState, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const ctx = run.ctx;
  const id = `t${ctx.turnIndex}_${++run.counter}`;
  ctx.emit.toolCall({ id, name, args });
  const started = Date.now();
  let out: ToolResult;
  try {
    out = (await ctx.mcp.call(name, args)) as ToolResult;
  } catch (err) {
    out = {
      ok: false,
      data: { ok: false, code: 'MCP_CALL_FAILED', message: err instanceof Error ? err.message : String(err) },
    };
  }
  const data = out.data ?? {};
  const entry: ToolTraceEntry = {
    id,
    name,
    args,
    ok: out.ok,
    duration_ms: Date.now() - started,
    summary: summarizeToolResult(name, data, out.ok),
  };
  if (typeof data.code === 'string') entry.code = data.code;
  if (typeof data.message === 'string' && !out.ok) entry.message = data.message;
  run.toolCalls.push(entry);
  ctx.emit.toolResult(entry);
  if (data.cart && typeof data.cart === 'object' && Array.isArray(data.cart.items)) {
    run.cart = data.cart as Cart;
    ctx.emit.cart(run.cart);
  }
  if (data.order && typeof data.order === 'object' && data.order.id) {
    run.order = data.order as Order;
    ctx.emit.order(run.order);
  }
  return out;
}

function summarizeToolResult(name: string, data: Record<string, any>, ok: boolean): string {
  if (!ok) return `${name} failed: ${data.code ?? 'ERROR'}${data.message ? ` — ${String(data.message).slice(0, 140)}` : ''}`;
  switch (name) {
    case 'search_restaurants': {
      const n = Array.isArray(data.restaurants) ? data.restaurants.length : 0;
      const u = Array.isArray(data.unsafe_matches) ? data.unsafe_matches.length : 0;
      if (n === 0) return `No safe matches${u ? ` (${u} blocked by guardrails)` : ''}`;
      return `${n} restaurant${n === 1 ? '' : 's'} · ${(data.restaurants as any[]).slice(0, 3).map((r) => `${r.name} (${r.id})`).join(', ')}`;
    }
    case 'get_menu': {
      const dishes = Array.isArray(data.dishes) ? data.dishes.length : 0;
      return `${dishes} safe dish${dishes === 1 ? '' : 'es'} at ${data.restaurant?.name ?? 'restaurant'}`;
    }
    case 'add_to_cart': {
      const c = data.cart as Cart | undefined;
      return c ? `${c.item_count} item(s) in cart · total ${rupee(c.total)}` : data.message ?? 'ok';
    }
    case 'view_cart': {
      const c = data.cart as Cart | undefined;
      return c && c.items.length ? `${c.item_count} item(s) at ${c.restaurant?.name ?? 'cart'} · ${rupee(c.total)}` : 'Cart is empty';
    }
    case 'update_cart_item': {
      const c = data.cart as Cart | undefined;
      return c ? `${c.item_count} item(s) in cart · total ${rupee(c.total)}` : data.message ?? 'ok';
    }
    case 'clear_cart':
      return 'Cart cleared';
    case 'preview_order': {
      const pv = data.preview as OrderPreview | undefined;
      if (!pv) return data.message ?? 'preview';
      return `Preview ${rupee(pv.total)} · ${pv.requires_extra_confirmation ? 'needs extra confirmation (> ₹2,000) · ' : ''}confirmation ${data.confirmation_id ?? '?'}`;
    }
    case 'place_order': {
      const o = data.order as Order | undefined;
      return o ? `Order ${o.id} placed · ${rupee(o.total)} · ETA ~${o.eta_minutes} min` : data.message ?? 'ok';
    }
    case 'track_order': {
      const o = data.order as Order | undefined;
      return o ? `${o.id} · ${o.status_label}` : 'No order';
    }
    case 'cancel_order': {
      const o = data.order as Order | undefined;
      return o ? `${o.id} cancelled` : data.message ?? 'ok';
    }
    case 'get_past_orders': {
      const n = Array.isArray(data.orders) ? data.orders.length : 0;
      return `${n} past order(s)${data.usual ? ` · usual: ${data.usual.name}` : ''}`;
    }
    default:
      return String(data.message ?? 'ok').slice(0, 140);
  }
}

// ---------------------------------------------------------------------------
// Constraints -> tool arguments
// ---------------------------------------------------------------------------

function perDishCap(maxPrice: number | undefined, qty: number): number | undefined {
  if (maxPrice == null) return undefined;
  return Math.max(1, Math.floor(maxPrice / Math.max(1, qty)));
}

function searchArgsFor(c: Constraints, quantity = 1, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const args: Record<string, unknown> = { limit: 8, dishes_per_restaurant: 6 };
  if (c.query) args.query = c.query;
  if (c.cuisine) args.cuisine = c.cuisine;
  const cap = perDishCap(c.maxPrice, quantity);
  if (cap != null && !extra.sort) args.max_price = cap;
  if (c.minSpice != null) args.min_spice_level = c.minSpice;
  if (c.maxSpice != null) args.max_spice_level = c.maxSpice;
  if (c.maxEta != null) args.max_eta_minutes = c.maxEta;
  if (c.course) args.course = c.course;
  if (c.extraAllergens.length) args.exclude_allergens = c.extraAllergens;
  if (c.vegOnly) args.veg_only = true;
  if (c.jainOnly) args.jain_only = true;
  for (const [k, v] of Object.entries(extra)) args[k] = v;
  return args;
}

function menuArgsFor(c: Constraints, quantity: number, restaurantId: string): Record<string, unknown> {
  const args: Record<string, unknown> = { restaurant_id: restaurantId, only_safe: true };
  if (c.query) args.query = c.query;
  const cap = perDishCap(c.maxPrice, quantity);
  if (cap != null) args.max_price = cap;
  if (c.minSpice != null) args.min_spice_level = c.minSpice;
  if (c.maxSpice != null) args.max_spice_level = c.maxSpice;
  if (c.course) args.course = c.course;
  if (c.extraAllergens.length) args.exclude_allergens = c.extraAllergens;
  if (c.vegOnly) args.veg_only = true;
  if (c.jainOnly) args.jain_only = true;
  return args;
}

function describeWanted(c: Constraints): string {
  const parts: string[] = [];
  if (c.query) parts.push(`"${c.query}"`);
  if (c.cuisine) parts.push(`${c.cuisine} food`);
  if (c.course === 'dessert') parts.push('a dessert');
  if (c.course === 'snack') parts.push('a snack');
  if (c.maxSpice != null) parts.push('mild');
  if (c.minSpice != null) parts.push('spicy');
  if (c.light) parts.push('light');
  if (c.maxPrice != null) parts.push(`under ${rupee(c.maxPrice)}`);
  if (c.maxEta != null) parts.push(`within ${c.maxEta} min`);
  return parts.join(' ') || 'that';
}

function collectHits(out: SearchRestaurantsOutput): DishEntry[] {
  const res: DishEntry[] = [];
  for (const hit of out.restaurants ?? []) {
    for (const raw of hit.dishes ?? []) res.push({ dish: expandDish(raw), hit });
  }
  return res;
}

function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function nameSimilarity(a: string, b: string): number {
  const ta = new Set(nameTokens(a));
  const tb = new Set(nameTokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

function budgetRank(price: number, c: Constraints): number {
  if (c.maxPrice == null || c.cheap) return 0;
  const hint = config.defaultBudget;
  if (price <= hint) return 0;
  if (price <= hint * 1.5) return 1;
  return 2;
}

/**
 * Rank candidate dishes. Without explicit cheap/light/spice preferences, dishes within the
 * default budget hint win (so "something from Spice House 7" does not pick a ₹3,400 dish),
 * then rating, ETA, price and id. "light" prefers gentle spice; "cheap" prefers lower price.
 */
function rankDishes(entries: DishEntry[], c: Constraints, mode: 'alternative' | 'swap' = 'alternative', fromDishName?: string): DishEntry[] {
  const arr = [...entries];
  arr.sort((x, y) => {
    const a = x.dish;
    const b = y.dish;
    if (mode === 'swap' && fromDishName) {
      const sim = nameSimilarity(fromDishName, b.name) - nameSimilarity(fromDishName, a.name);
      if (Math.abs(sim) > 0.01) return sim > 0 ? 1 : -1;
    }
    if (c.cheap) {
      if (a.price !== b.price) return a.price - b.price;
    } else if (c.light) {
      const sa = a.spice_level <= 2 ? 0 : 1;
      const sb = b.spice_level <= 2 ? 0 : 1;
      if (sa !== sb) return sa - sb;
      if (a.spice_level !== b.spice_level) return a.spice_level - b.spice_level;
    } else {
      const ba = budgetRank(a.price, c);
      const bb = budgetRank(b.price, c);
      if (ba !== bb) return ba - bb;
    }
    if (b.rating !== a.rating) return b.rating - a.rating;
    if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
    if (a.price !== b.price) return a.price - b.price;
    return a.id.localeCompare(b.id);
  });
  return arr;
}

function toAlt(d: DishView): AltOption {
  return {
    dish_id: d.id,
    name: d.name,
    restaurant_id: d.restaurant_id,
    restaurant_name: d.restaurant_name,
    price: d.price,
    eta_minutes: d.eta_minutes,
    rating: d.rating,
    spice_level: d.spice_level,
    cuisine: d.cuisine,
  };
}

function findLine(cart: Cart, query: string): CartItem | undefined {
  const q = query.toLowerCase().trim();
  if (!q) return undefined;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const nq = norm(q);
  const byId = cart.items.find((i) => i.dish_id.toLowerCase() === q);
  if (byId) return byId;
  const byName = cart.items.find((i) => norm(i.name) === nq || norm(i.name).includes(nq) || nq.includes(norm(i.name)));
  if (byName) return byName;
  // token overlap
  const qt = nameTokens(q);
  if (qt.length === 0) return undefined;
  let best: { line: CartItem; score: number } | undefined;
  for (const i of cart.items) {
    const it = nameTokens(i.name);
    const overlap = qt.filter((t) => it.some((w) => w.startsWith(t) || t.startsWith(w))).length;
    const score = overlap / Math.max(qt.length, 1);
    if (overlap > 0 && (!best || score > best.score)) best = { line: i, score };
  }
  return best?.line;
}

function formatCartLine(cart: Cart | null | undefined): string {
  if (!cart || !cart.restaurant) return 'Cart is empty.';
  const items = cart.items.map((i) => `• ${i.quantity} × ${i.name} — ${rupee(i.line_total)}`).join('\n');
  const eta = cart.eta_minutes != null ? ` · ETA ~${cart.eta_minutes} min` : '';
  return `Cart from ${cart.restaurant.name}:\n${items}\nTotal: ${rupee(cart.total)} (all-inclusive)${eta}`;
}

function formatTimeline(order: Order): string {
  const reached = new Set<string>(order.timeline.map((e) => e.status));
  if (order.status === 'CANCELLED') {
    reached.add('CANCELLED');
    return STATUS_FLOW.map((s) => (reached.has(s) ? `${STATUS_LABELS[s]} ✓` : STATUS_LABELS[s])).concat('Cancelled ✗').join(' → ');
  }
  const idx = STATUS_FLOW.indexOf(order.status);
  return STATUS_FLOW.map((s, i) => {
    const label = STATUS_LABELS[s];
    if (i < idx) return `${label} ✓`;
    if (i === idx) return `${label} ●`;
    return label;
  }).join(' → ');
}

function formatOrderStatus(order: Order, detailed: boolean): string {
  const head = `Order ${order.id} at ${order.restaurant.name} — ${order.status_label}`;
  if (!detailed) {
    return `${head} · ${rupee(order.total)} · ETA ~${order.eta_minutes} min.`;
  }
  const items = order.items.map((i) => `• ${i.quantity} × ${i.name} — ${rupee(i.line_total)}`).join('\n');
  const msg = (order as any).message ? `\n${(order as any).message}` : '';
  return `${head}${msg}\n${items}\nTotal: ${rupee(order.total)} · ETA ~${order.eta_minutes} min\nProgress: ${formatTimeline(order)}`;
}

function fallbackConstraintsForCart(cart: Cart): Constraints {
  return { extraAllergens: [], signals: ['cart'], quantity: Math.max(1, cart.items[0]?.quantity ?? 1) };
}

function capLabel(c: Constraints, qty: number): { cap?: number; label: string } {
  const cap = perDishCap(c.maxPrice, qty);
  const label = c.maxPrice == null ? '' : qty > 1 ? `under ${rupee(cap ?? c.maxPrice)} each (${rupee(c.maxPrice)} for ${qty})` : `under ${rupee(c.maxPrice)}`;
  return { cap, label };
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  for (const k of Object.keys(obj)) if (obj[k] === undefined) delete obj[k];
  return obj;
}

export { extractRestaurantRef };

// ---------------------------------------------------------------------------
// Pending-state handlers: preview, confirmation, alternatives
// ---------------------------------------------------------------------------

/** Call preview_order and ask for confirmation. Sets ctx.state.pending to confirm_order. */
async function previewAndAsk(run: RunState, intro?: string): Promise<void> {
  const ctx = run.ctx;
  const pv = await callTool(run, 'preview_order', {});
  if (!pv.ok) {
    const code = String(pv.data.code ?? '');
    ctx.state.pending = null;
    if (code === 'CART_EMPTY') {
      say(run, `Your cart is empty, so there's nothing to preview yet. What would you like to order?`);
      return;
    }
    if (code === 'CART_CHANGED') {
      say(run, `Your cart changed while I was preparing the preview, so please try again. ${pv.data.message ?? ''}`.trim());
      return;
    }
    const violations: any[] = Array.isArray(pv.data.violations) ? pv.data.violations : [];
    const vText = violations.length
      ? '\n' + violations.map((v) => `• ${v.name} — ${(v.reasons ?? []).join('; ')}`).join('\n')
      : '';
    say(run, `I couldn't preview this order: ${pv.data.message ?? 'it failed validation.'}${vText}`);
    return;
  }
  const preview = pv.data.preview as OrderPreview;
  const confirmationId = String(pv.data.confirmation_id ?? '');
  const high = Boolean(pv.data.requires_extra_confirmation ?? preview.requires_extra_confirmation ?? preview.total > config.extraConfirmAbove);
  ctx.state.pending = {
    type: 'confirm_order',
    confirmation_id: confirmationId,
    high_value: high,
    total: preview.total,
    stage: 'initial',
  };
  const lines: string[] = [];
  if (intro) lines.push(intro);
  lines.push(`Here's your order preview:`);
  lines.push(preview.items.map((i) => `• ${i.quantity} × ${i.name} — ${rupee(i.unit_price)} each = ${rupee(i.line_total)}`).join('\n'));
  lines.push(`${preview.restaurant.name} · ETA ~${preview.eta_minutes} min`);
  lines.push(`Subtotal: ${rupee(preview.subtotal)}`);
  lines.push(`Delivery fee: ${rupee(preview.delivery_fee)}`);
  lines.push(`Total: ${rupee(preview.total)} (all-inclusive)`);
  lines.push(`Deliver to: ${preview.delivery_address || 'your saved address'}`);
  const checks: string[] = [];
  checks.push(`Diet: ${preview.checks.diet}`);
  checks.push(`Allergens: ${preview.checks.allergens}`);
  checks.push(preview.checks.restaurant_open ? 'Restaurant open' : 'Restaurant CLOSED');
  lines.push(`Checks — ${checks.join(' · ')}`);
  if (preview.warnings.length) lines.push(`Note: ${preview.warnings.join(' ')}`);
  lines.push(`Shall I place this order? Reply yes to confirm or no to cancel.`);
  say(run, lines.join('\n'));
}

/** Handle a plain affirmative to a pending confirmation (including the ₹2,000 second confirmation). */
async function handleConfirmAccept(run: RunState, pending: Extract<Pending, { type: 'confirm_order' }>, plainAffirm: boolean): Promise<void> {
  const ctx = run.ctx;
  if (!plainAffirm) {
    ctx.state.pending = null;
    say(run, "Okay — I won't place it yet. Your cart is saved; say 'preview' to review it again or tell me what to change.");
    return;
  }
  if (pending.high_value && pending.stage === 'initial') {
    ctx.state.pending = { ...pending, stage: 'high_value' };
    say(
      run,
      `Just to double-check: this order total is ${rupee(pending.total)}, which is above ₹2,000. High-value orders need one more confirmation. Shall I go ahead and place it? Reply yes to confirm or no to cancel.`,
    );
    return;
  }
  const args: Record<string, unknown> = { confirmation_id: pending.confirmation_id };
  if (pending.high_value) args.confirm_over_budget = true;
  const res = await callTool(run, 'place_order', args);
  if (res.ok) {
    ctx.state.pending = null;
    const order = res.data.order as Order;
    const items = order.items.map((i) => `${i.quantity} × ${i.name}`).join(', ');
    say(
      run,
      `Order placed! Order ${order.id} at ${order.restaurant.name}: ${items}. Total ${rupee(order.total)}. Estimated delivery in ~${order.eta_minutes} min — I'll post live status updates here as it progresses.`,
    );
    return;
  }
  const code = String(res.data.code ?? '');
  if (code === 'CONFIRMATION_EXPIRED' || code === 'CONFIRMATION_INVALID' || code === 'CART_CHANGED') {
    ctx.state.pending = null;
    const view = await callTool(run, 'view_cart', {});
    const cart = (view.ok ? view.data.cart : run.cart) as Cart | undefined;
    if (cart && cart.items.length > 0) {
      const intro =
        code === 'CART_CHANGED'
          ? "Your cart changed, so that confirmation is no longer valid — I didn't place the order. Here's an updated preview:"
          : "That preview expired before I could place the order, so here's a fresh one:";
      await previewAndAsk(run, intro);
    } else {
      say(run, "That confirmation is no longer valid and your cart is empty, so nothing was placed. What would you like to order?");
    }
    return;
  }
  if (code === 'OVER_BUDGET_CONFIRMATION_REQUIRED') {
    ctx.state.pending = { ...pending, high_value: true, stage: 'high_value' };
    say(
      run,
      `This order total is ${rupee(pending.total)}, which is above ₹2,000, so it needs one more confirmation. Shall I go ahead and place it? Reply yes to confirm or no to cancel.`,
    );
    return;
  }
  ctx.state.pending = null;
  if (code === 'RESTAURANT_CLOSED') {
    say(run, `Sorry — the restaurant can't accept orders right now, so the order was not placed. ${res.data.message ?? ''}`.trim());
    return;
  }
  if (code === 'GUARDRAIL_VIOLATION') {
    const violations: any[] = Array.isArray(res.data.violations) ? res.data.violations : [];
    say(
      run,
      `I couldn't place the order because it breaks your dietary guardrails: ${violations.map((v) => `${v.name} (${(v.reasons ?? []).join('; ')})`).join(', ') || res.data.message || 'blocked item'}. Nothing was ordered.`,
    );
    return;
  }
  say(run, `I couldn't place the order: ${res.data.message ?? 'unknown error'}. Nothing was ordered.`);
}

/** Add the chosen alternative (optionally replacing the cart) and show a fresh preview. */
async function acceptAlternative(run: RunState, pending: Extract<Pending, { type: 'offer_alternative' }>, alt: AltOption): Promise<void> {
  const ctx = run.ctx;
  const args: Record<string, unknown> = { dish_id: alt.dish_id, quantity: pending.quantity };
  if (pending.replace) args.replace_cart = true;
  const add = await callTool(run, 'add_to_cart', args);
  if (!add.ok) {
    ctx.state.pending = null;
    say(run, `I couldn't add ${alt.name}: ${add.data.message ?? 'unknown error'}`);
    return;
  }
  ctx.state.pending = null;
  const restaurantName = (run.cart?.restaurant?.name ?? alt.restaurant_name) || alt.restaurant_name;
  if (pending.replace) {
    say(run, `Done — I swapped in ${pending.quantity} × ${alt.name} (${alt.dish_id}) from ${restaurantName}.`);
  } else {
    say(run, `Added ${pending.quantity} × ${alt.name} (${alt.dish_id}) from ${restaurantName} — ${rupee(alt.price * pending.quantity)}.`);
  }
  await previewAndAsk(run);
}

/** Offer up to 3 ranked safe alternatives and ask yes/no. Returns the offered options. */
function offerAlternatives(
  run: RunState,
  dishes: DishView[],
  quantity: number,
  c: Constraints,
  intro: string,
  replace?: { dish_id: string; quantity: number },
): AltOption[] {
  const ctx = run.ctx;
  const seen = new Set<string>();
  const entries: DishEntry[] = [];
  for (const d of dishes) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    entries.push({ dish: d, hit: { id: d.restaurant_id } as RestaurantHit });
  }
  const ranked = rankDishes(entries, c, 'alternative').slice(0, 3);
  if (ranked.length === 0) {
    ctx.state.pending = null;
    say(run, "I couldn't find a safe alternative for that right now. Try a different craving?");
    return [];
  }
  const alternatives: AltOption[] = ranked.map((e) => toAlt(e.dish));
  ctx.state.pending = { type: 'offer_alternative', alternatives, quantity, replace, intro };
  const first = alternatives[0];
  const lines: string[] = [intro];
  alternatives.forEach((a, i) => {
    lines.push(
      `${i + 1}. ${a.name} — ${rupee(a.price)} · ★${a.rating} · ${a.restaurant_name} (${a.cuisine}, ETA ~${a.eta_minutes} min)${i === 0 ? ' [recommended]' : ''}`,
    );
  });
  if (quantity > 1) lines.push(`Quantity: ${quantity} portions.`);
  lines.push(
    `Want me to ${replace ? 'swap it' : `add ${first.name}${quantity > 1 ? ` × ${quantity}` : ''} from ${first.restaurant_name}`} instead? (yes/no — or reply 2 or 3 to pick another option)`,
  );
  say(run, lines.join('\n'));
  return alternatives;
}

// ---------------------------------------------------------------------------
// Add + preview
// ---------------------------------------------------------------------------

interface AddMeta {
  relaxed?: string[];
  chefPick?: boolean;
}

async function executeAddAndPreview(run: RunState, dish: DishView, qty: number, c: Constraints, meta: AddMeta = {}): Promise<void> {
  const ctx = run.ctx;
  const add = await callTool(run, 'add_to_cart', { dish_id: dish.id, quantity: qty });
  if (!add.ok) {
    const code = String(add.data.code ?? '');
    if (code === 'CART_RESTAURANT_CONFLICT') {
      const conflict = add.data.conflict ?? {};
      ctx.state.pending = {
        type: 'clarify',
        kind: 'replace_cart',
        currentName: conflict.current_restaurant_name ?? 'another restaurant',
        nextName: conflict.new_restaurant_name ?? dish.restaurant_name,
        pendingAdd: { dish_id: dish.id, quantity: qty, dishName: dish.name },
      };
      say(
        run,
        `Your cart already has items from ${conflict.current_restaurant_name ?? 'another restaurant'}, and a cart can only hold one restaurant at a time. Should I replace it with ${qty} × ${dish.name} from ${dish.restaurant_name}? Reply yes or no.`,
      );
      return;
    }
    if (code === 'RESTAURANT_CLOSED') {
      ctx.state.pending = null;
      say(run, `${dish.restaurant_name} is currently closed and can't take orders, so ${dish.name} was not added. What else would you like?`);
      return;
    }
    if (code === 'ALLERGEN_CONFLICT' || code === 'DIET_VIOLATION' || code === 'ALLERGEN_AND_DIET_VIOLATION') {
      const alts: DishView[] = Array.isArray(add.data.alternatives) ? add.data.alternatives.map(expandDish) : [];
      const blockedName = add.data.blocked?.name ?? dish.name;
      const reasons: string[] = Array.isArray(add.data.blocked?.reasons) ? add.data.blocked.reasons : [];
      const reasonText = reasons.join('; ');
      if (alts.length > 0) {
        offerAlternatives(run, alts, qty, c, `I can't add ${blockedName} — it's blocked by your guardrails (${reasonText}). It was not added. Here are safe alternatives instead:`);
      } else {
        ctx.state.pending = null;
        say(run, `I can't add ${blockedName}: ${reasonText}. It was not added, and I couldn't find a safe alternative in ${run.ctx.user.city}. Try a different craving?`);
      }
      return;
    }
    ctx.state.pending = null;
    say(run, `I couldn't add ${dish.name}: ${add.data.message ?? 'unknown error'}.`);
    return;
  }

  // Success: build a short intro and go straight to preview + confirmation.
  const introBits: string[] = [];
  if (meta.relaxed?.length) {
    introBits.push(`I couldn't find an exact match at ${dish.restaurant_name} for ${describeWanted(c)}, so I picked the closest safe dish:`);
  }
  if (meta.chefPick) introBits.push(`Went with the top-rated pick at ${dish.restaurant_name}.`);
  if (c.recommend) introBits.push(`Chef's pick at ${dish.restaurant_name}:`);
  introBits.push(
    `${meta.relaxed?.length || c.recommend ? '' : 'Added '}${qty} × ${dish.name} (${dish.id}) from ${dish.restaurant_name} — ${rupee(dish.price * qty)} (★${dish.rating}${dish.spice_level >= 4 ? ', quite spicy' : dish.spice_level >= 3 ? ', spicy' : ''}).`,
  );
  await previewAndAsk(run, introBits.join(' '));
}

// ---------------------------------------------------------------------------
// Restaurant-picked flow
// ---------------------------------------------------------------------------

function restaurantCandidatesFrom(out: SearchRestaurantsOutput, userCity: string): CandidateSuggestion[] {
  const cands: CandidateSuggestion[] = [];
  const seen = new Set<string>();
  const pushRest = (r: any): void => {
    if (!r || !r.id || !r.is_open || seen.has(r.id)) return;
    const full = getRestaurantById(String(r.id));
    seen.add(r.id);
    cands.push({
      id: String(r.id),
      name: String(r.name),
      cuisine: String(r.cuisine ?? full?.cuisine ?? ''),
      rating: Number(r.rating ?? full?.rating ?? 0),
      city: String(r.city ?? full?.city ?? userCity),
    });
  };
  for (const hit of out.restaurants ?? []) pushRest({ id: hit.id, name: hit.name, cuisine: hit.cuisine, rating: hit.rating, city: hit.city, is_open: hit.is_open });
  if (cands.length === 0) {
    for (const s of out.suggestions ?? []) pushRest(s);
  }
  if (cands.length === 0) {
    for (const r of fallbackRestaurantsInCity(userCity)) pushRest(r);
  }
  return cands.slice(0, 5);
}

function fallbackRestaurantsInCity(city: string): Array<{ id: string; name: string; cuisine: string; rating: number; city: string; is_open: boolean }> {
  const cityLower = city.toLowerCase();
  return getCatalog()
    .restaurants.filter((r) => r.is_open && r.city.toLowerCase() === cityLower)
    .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id))
    .slice(0, 3);
}

function describeConstraintsShort(c: Constraints, qty: number): string {
  const bits: string[] = [];
  if (c.query) bits.push(c.query);
  if (c.cuisine && !c.query) bits.push(c.cuisine);
  if (c.cheap) bits.push('cheapest');
  else if (c.light) bits.push('light');
  if (c.minSpice != null) bits.push('spicy');
  if (c.maxSpice != null) bits.push('mild');
  if (c.course === 'dessert' && !c.query) bits.push('dessert');
  const { label: capLabelText } = capLabel(c, qty);
  if (capLabelText) bits.push(capLabelText);
  if (c.maxEta != null) bits.push(`within ${c.maxEta} min`);
  return bits.join(', ');
}

/** The user picked restaurantId (exact open match). Pull its menu and order the best safe dish. */
async function handleRestaurantPicked(run: RunState, restaurantId: string, c: Constraints, qty: number): Promise<void> {
  const ctx = run.ctx;
  const filters = menuArgsFor(c, qty, restaurantId);
  let res = await callTool(run, 'get_menu', filters);
  if (!res.ok) {
    ctx.state.pending = null;
    say(run, `I couldn't load that menu: ${res.data.message ?? 'unknown error'}.`);
    return;
  }
  let menu = res.data as unknown as GetMenuOutput;
  const restName = menu.restaurant?.name ?? getRestaurantById(restaurantId)?.name ?? restaurantId;
  if (menu.restaurant && menu.restaurant.is_open === false) {
    ctx.state.pending = null;
    say(run, `${restName} is currently closed (hours ${menu.restaurant.open_hours}) and can't take orders. Would you like me to suggest an open place nearby?`);
    return;
  }
  let dishes: DishView[] = (menu.dishes ?? []).map(expandDish);
  const relaxed: string[] = [];

  if (dishes.length === 0) {
    // Relax optional filters progressively, never touching diet/allergens or the explicit price cap.
    const steps: Array<{ label: string; patch: Record<string, unknown> }> = [];
    if (c.maxSpice != null || c.minSpice != null) steps.push({ label: 'spice level', patch: { min_spice_level: undefined, max_spice_level: undefined } });
    if (c.course) steps.push({ label: c.course === 'dessert' ? 'dessert only' : `${c.course} course`, patch: { course: undefined } });
    if (c.query) steps.push({ label: `"${c.query}"`, patch: { query: undefined } });
    if (!c.query && c.course === 'dessert') steps.push({ label: 'dessert only', patch: { course: undefined } });
    if (!c.query && !c.course && c.light) steps.push({ label: 'light preference', patch: {} });
    for (const step of steps) {
      const attempt = stripUndefined({ ...filters, ...step.patch });
      // Nothing changed (e.g. empty patch): skip
      res = await callTool(run, 'get_menu', attempt);
      if (res.ok) {
        const m = res.data as unknown as GetMenuOutput;
        const d = (m.dishes ?? []).map(expandDish);
        if (d.length > 0) {
          menu = m;
          dishes = d;
          relaxed.push(step.label);
          break;
        }
      }
    }
  }

  if (dishes.length === 0) {
    ctx.state.pending = null;
    say(
      run,
      `I checked ${restName}'s menu but couldn't find anything safe for you matching ${describeConstraintsShort(c, qty) || 'that'}. Your diet (${DIET_LABELS[ctx.user.diet] ?? ctx.user.diet}) and allergens are always enforced. Try a different craving, or say 'search' with another cuisine.`,
    );
    ctx.state.pending = { type: 'clarify', kind: 'generic' };
    return;
  }

  const entries: DishEntry[] = dishes.map((d) => ({ dish: d, hit: { id: restaurantId } as RestaurantHit }));
  const pick = rankDishes(entries, c, 'alternative')[0].dish;
  const meta: AddMeta = { chefPick: true };
  if (relaxed.length > 0) meta.relaxed = relaxed;
  await executeAddAndPreview(run, pick, qty, c, meta);
}

// ---------------------------------------------------------------------------
// Main order-request flow (vague, restaurant, generic search, no-results ladder)
// ---------------------------------------------------------------------------

async function handleVague(run: RunState, opts: { pendingQuantity?: number } = {}): Promise<void> {
  run.ctx.state.pending = { type: 'clarify', kind: 'generic', pendingQuantity: opts.pendingQuantity };
  const qtyBit = opts.pendingQuantity && opts.pendingQuantity > 1 ? ` and I'll make it ${opts.pendingQuantity}` : '';
  const diet = DIET_LABELS[run.ctx.user.diet] ?? run.ctx.user.diet;
  const allergies = (run.ctx.user.allergens ?? []).map((a) => humanizeAllergen(a));
  const guard = `I'll automatically respect your ${diet} diet${allergies.length ? ` and avoid ${allergies.join(', ')}` : ''}.`;
  say(
    run,
    `Sure${qtyBit} — what are you in the mood for? ${guard} Tell me a craving (like "paneer" or "dosa"), a cuisine (South Indian, Chinese, Biryani, Street Food, Healthy, North Indian, Seafood, Desserts), or a restaurant — plus any budget, spice level, or time limit.`,
  );
}

/** First search returned nothing: explain guardrail blocks, or walk a relaxation ladder. */
async function handleOrderRequest(run: RunState, c: Constraints, opts: { defaultQty?: number } = {}): Promise<void> {
  const ctx = run.ctx;
  const quantity = clampQty(c.quantity ?? opts.defaultQty ?? 1);

  // No usable signal at all -> ask one focused question.
  const hasAnySignal = Boolean(c.query || c.cuisine || c.course || c.restaurant || c.cheap || c.light || c.recommend || c.maxPrice != null || c.minSpice != null || c.maxSpice != null || c.maxEta != null || c.extraAllergens.length || c.vegOnly || c.jainOnly);
  if (!hasAnySignal) {
    await handleVague(run, { pendingQuantity: quantity > 1 ? quantity : undefined });
    return;
  }

  // ----- A. Restaurant-focused request --------------------------------------
  if (c.restaurant) {
    const lookup = await callTool(run, 'search_restaurants', { restaurant: c.restaurant, limit: 5 });
    if (!lookup.ok) {
      ctx.state.pending = null;
      say(run, `I couldn't search for that restaurant: ${lookup.data.message ?? 'unknown error'}.`);
      return;
    }
    const out = lookup.data as unknown as SearchRestaurantsOutput;
    if (out.restaurant_lookup?.exact && out.restaurants.length > 0) {
      const target = out.restaurants[0];
      await handleRestaurantPicked(run, target.id, c, quantity);
      return;
    }
    // Not an exact open match: closed exact, fuzzy name, or no match.
    const cands = restaurantCandidatesFrom(out, ctx.user.city);
    const lk = out.restaurant_lookup;
    let intro: string;
    if (lk?.closed_match) {
      const cm = lk.closed_match;
      intro = `${cm.name} (${cm.id}) is currently closed (hours ${cm.open_hours}) and can't take orders right now.`;
      if (out.restaurants.length > 0) intro += ` Here are the closest open matches:`;
      else intro += ` How about one of these open places instead?`;
    } else if (out.restaurants.length > 0) {
      intro = `I couldn't find an exact restaurant called "${c.restaurant}". Did you mean:`;
    } else {
      intro = `I couldn't find a restaurant called "${c.restaurant}" in ${ctx.user.city}.`;
      if (cands.length > 0) intro += ` Did you mean:`;
    }
    if (cands.length === 0) {
      ctx.state.pending = { type: 'clarify', kind: 'generic', pendingQuantity: quantity > 1 ? quantity : undefined };
      say(run, `${intro} Tell me a craving or cuisine instead and I'll find something safe for you.`);
      return;
    }
    ctx.state.pending = {
      type: 'clarify',
      kind: 'pick_restaurant',
      candidates: cands,
      carry: { constraints: { ...c, restaurant: undefined, signals: c.signals.filter((s) => s !== 'restaurant') }, quantity },
    };
    const list = cands.map((r, i) => `${i + 1}. ${r.name} (${r.id}) — ${r.cuisine} · ★${r.rating}`).join('\n');
    say(run, `${intro}\n${list}\nReply with a number (1-${cands.length}) and I'll pull up the menu.`);
    return;
  }

  // ----- B. Generic safe search --------------------------------------------
  const firstRes = await callTool(run, 'search_restaurants', searchArgsFor(c, quantity));
  if (!firstRes.ok) {
    ctx.state.pending = null;
    say(run, `I couldn't search right now: ${firstRes.data.message ?? 'unknown error'}.`);
    return;
  }
  const firstOut = firstRes.data as unknown as SearchRestaurantsOutput;
  const firstHits = collectHits(firstOut).filter((e) => e.hit.is_open !== false);
  if (firstHits.length > 0) {
    const ranked = rankDishes(firstHits, c, 'alternative');
    const top = ranked.slice(0, Math.min(3, ranked.length));
    const qtyEnd = quantity > 1 ? ` × ${quantity}` : '';
    const bits: string[] = [];
    if (top.length === 1) {
      bits.push(`I found one safe match: ${top[0].dish.name} (${top[0].dish.id}) from ${top[0].dish.restaurant_name} — ${rupee(top[0].dish.price)} (★${top[0].dish.rating}, ETA ~${top[0].dish.eta_minutes} min).`);
    } else {
      bits.push(`Here are the top safe matches:`, top.map((e, i) => `${i + 1}. ${e.dish.name} — ${rupee(e.dish.price)} · ★${e.dish.rating} · ${e.dish.restaurant_name} (${e.dish.cuisine})`).join('\n'));
    }
    bits.push(`I'm adding ${quantity > 1 ? `${quantity} × ` : ''}${top[0].dish.name}${qtyEnd} — update me if you'd prefer one of the others.`);
    ctx.state.pending = null;
    say(run, bits.join('\n'));
    await executeAddAndPreview(run, top[0].dish, quantity, c, { chefPick: top.length > 1 });
    return;
  }

  // ----- C. Nothing safe matched: explain blocks or relax filters ----------
  await handleNoResults(run, c, quantity, firstOut);
}

function relaxLadder(c: Constraints, quantity: number): Array<{ label: string; args: Record<string, unknown> }> {
  const attempts: Array<{ label: string; args: Record<string, unknown> }> = [];
  const seen = new Set<string>();
  const push = (label: string, cc: Constraints): void => {
    const clean: Constraints = { ...cc, extraAllergens: [...(cc.extraAllergens ?? [])], signals: [...(cc.signals ?? [])] };
    for (const k of ['query', 'cuisine', 'maxPrice', 'minSpice', 'maxSpice', 'maxEta', 'course', 'restaurant', 'vegOnly', 'jainOnly'] as const) {
      if ((clean as any)[k] === undefined) delete (clean as any)[k];
    }
    const args = searchArgsFor(clean, quantity);
    const key = JSON.stringify(args);
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push({ label, args });
  };
  const q = c.query;
  const dropQ: Constraints = { ...c, query: undefined };
  const dropQC: Constraints = { ...dropQ, cuisine: undefined, course: undefined };
  const dropQCS: Constraints = { ...dropQC, minSpice: undefined, maxSpice: undefined, maxEta: undefined };

  if (c.cuisine && q) push(`without the ${c.cuisine} filter`, { ...c, cuisine: undefined });
  if (q) {
    const toks = q.split(' ').filter(Boolean);
    if (toks.length >= 2) {
      push(`for "${toks.slice(0, -1).join(' ')}"`, { ...c, query: toks.slice(0, -1).join(' ') });
      push(`for "${toks.slice(1).join(' ')}"`, { ...c, query: toks.slice(1).join(' ') });
    }
  }
  if (q && (c.cuisine || c.course)) push(`more ${c.cuisine ?? (c.course === 'dessert' ? 'dessert' : 'matching')} options`, dropQ);
  if (q || c.cuisine || c.course) push('other safe dishes', dropQC);
  if (c.minSpice != null || c.maxSpice != null || c.maxEta != null) push('without the spice or time filter', dropQCS);
  return attempts;
}

function guardPhrase(ctx: AgentContext): string {
  const diet = DIET_LABELS[ctx.user.diet] ?? ctx.user.diet;
  const allergies = (ctx.user.allergens ?? []).map((a) => humanizeAllergen(a));
  if (allergies.length === 0) return `your ${diet} diet`;
  return `your ${diet} diet and ${allergies.join(', ')} allergy`;
}

async function handleNoResults(run: RunState, c: Constraints, quantity: number, firstOut: SearchRestaurantsOutput): Promise<void> {
  const ctx = run.ctx;
  const city = ctx.user.city;
  const unsafe = firstOut.unsafe_matches ?? [];

  if (unsafe.length > 0) {
    const top = unsafe.slice(0, 2);
    const reasons = Array.from(new Set(top.flatMap((u) => u.reasons ?? []))).slice(0, 3).join('; ');
    const what = c.query ? `"${c.query}"` : c.cuisine ? `${c.cuisine} food` : c.course === 'dessert' ? 'that dessert' : 'that';
    const names = top.map((u) => `${u.name} at ${u.restaurant_name}`).join(' and ');
    const blockedLine = `I can't order ${what} for you — ${names} ${top.length > 1 ? 'are' : 'is'} blocked by your guardrails (${reasons.toLowerCase()}). Nothing unsafe was added.`;

    // 1) Same-cuisine safe alternatives (from the blocked dish's cuisine, or the requested cuisine).
    let c1: Constraints | null = null;
    const firstDish = getDishById(top[0].dish_id);
    const blockedCuisine = firstDish ? getRestaurantById(firstDish.restaurant_id)?.cuisine : undefined;
    if (c.cuisine) {
      c1 = { ...c, query: undefined, signals: ['cuisine'] };
    } else if (blockedCuisine) {
      c1 = { ...c, query: undefined, cuisine: blockedCuisine, signals: ['cuisine'] };
    }
    if (c1) {
      const s1 = await callTool(run, 'search_restaurants', searchArgsFor(c1, quantity));
      const hits1 = s1.ok ? collectHits(s1.data as unknown as SearchRestaurantsOutput) : [];
      // Drop dishes we already know are blocked (the server filters them anyway) and duplicates.
      if (hits1.length > 0) {
        const intro = `${blockedLine} Here are safe ${c1.cuisine ?? 'similar'} options from other kitchens instead:`;
        offerAlternatives(run, hits1.map((h) => h.dish), quantity, c, intro);
        return;
      }
    }
    // 2) City-wide popular safe options (still diet + allergen filtered by the server).
    const c2: Constraints = { extraAllergens: c.extraAllergens, signals: ['popular'] };
    const s2 = await callTool(run, 'search_restaurants', searchArgsFor(c2, quantity, { sort: 'rating' }));
    const hits2 = s2.ok ? collectHits(s2.data as unknown as SearchRestaurantsOutput) : [];
    if (hits2.length > 0) {
      const intro = `${blockedLine} I couldn't find a safe ${blockedCuisine ?? 'similar'} alternative, so here are some popular safe dishes in ${city} instead:`;
      offerAlternatives(run, hits2.map((h) => h.dish), quantity, c2, intro);
      return;
    }
    ctx.state.pending = null;
    say(run, `${blockedLine} I couldn't find a safe alternative in ${city} right now. What else are you craving?`);
    return;
  }

  // Relaxation ladder for plain "no safe match" results.
  for (const attempt of relaxLadder(c, quantity)) {
    const res = await callTool(run, 'search_restaurants', attempt.args);
    if (!res.ok) continue;
    const out = res.data as unknown as SearchRestaurantsOutput;
    const hits = collectHits(out).filter((h) => h.hit.is_open !== false);
    if (hits.length === 0) continue;
    const targetCuisine = typeof attempt.args.cuisine === 'string' && attempt.args.cuisine;
    const guard = guardPhrase(ctx);
    const wanted = describeWanted(c);
    let intro: string;
    if (targetCuisine && targetCuisine !== c.cuisine) {
      // E.g. "paneer biryani" in a city without Biryani restaurants: keep the craving, drop the cuisine.
      intro = `I couldn't find a safe ${c.cuisine ?? targetCuisine} option for ${wanted} in ${city}, but here are safe alternatives instead:`;
    } else if (targetCuisine) {
      intro = `Sorry — I couldn't find a safe match for ${wanted} in ${city} that fits ${guard}. I can't order that as asked, but here are safe ${targetCuisine} alternatives I can offer instead:`;
    } else {
      intro = `Sorry — I couldn't find a safe match for ${wanted} in ${city} that fits ${guard}. I can't order that as asked, but here are safe alternatives I can offer instead:`;
    }
    offerAlternatives(run, hits.map((h) => h.dish), quantity, c, intro);
    return;
  }

  ctx.state.pending = null;
  say(
    run,
    `Sorry — I couldn't find any safe dish matching ${describeWanted(c)} in ${city} that fits ${guardPhrase(ctx)}. I can't order that, so nothing was added to your cart. Want to try a different craving or a higher budget?`,
  );
}

// ---------------------------------------------------------------------------
// Cart / order management intents
// ---------------------------------------------------------------------------

async function handleShowCart(run: RunState): Promise<void> {
  const res = await callTool(run, 'view_cart', {});
  if (!res.ok) {
    say(run, `I couldn't read your cart: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  const cart = res.data.cart as Cart;
  if (!cart || cart.items.length === 0) {
    say(run, "Your cart is empty. Tell me what you're craving and I'll find something that fits your diet and allergens.");
    return;
  }
  const lines = [formatCartLine(cart)];
  if (cart.warnings.length) lines.push(`Note: ${cart.warnings.join(' ')}`);
  const next = "Say 'preview' to see the full order summary and place it, or tell me what to change.";
  lines.push(next);
  say(run, lines.join('\n'));
}

async function handlePreviewIntent(run: RunState): Promise<void> {
  const res = await callTool(run, 'view_cart', {});
  const cart = res.ok ? (res.data.cart as Cart) : null;
  if (!cart || cart.items.length === 0) {
    run.ctx.state.pending = null;
    say(run, "Your cart is empty, so there's nothing to preview yet. What would you like to order?");
    return;
  }
  await previewAndAsk(run);
}

async function handleClearCart(run: RunState): Promise<void> {
  const res = await callTool(run, 'clear_cart', {});
  run.ctx.state.pending = null;
  if (!res.ok) {
    say(run, `I couldn't clear your cart: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  say(run, "Cleared — your cart is empty now. Want to start a new order?");
}

async function handleTrack(run: RunState, orderId?: string): Promise<void> {
  const args: Record<string, unknown> = {};
  if (orderId) args.order_id = orderId;
  const res = await callTool(run, 'track_order', args);
  if (!res.ok) {
    const code = String(res.data.code ?? '');
    if (code === 'NO_ORDERS') say(run, "You don't have any orders yet — once you place one I can track it here live.");
    else say(run, `I couldn't track that order: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  const order = res.data.order as Order;
  say(run, formatOrderStatus(order, true));
}

async function handleCancelOrder(run: RunState, p: ParsedMessage): Promise<void> {
  let orderId = p.orderId;
  if (!orderId) {
    const latest = await callTool(run, 'track_order', {});
    if (latest.ok && latest.data.order) orderId = (latest.data.order as Order).id;
  }
  if (!orderId) {
    say(run, "I couldn't find an order to cancel — you don't have any active orders right now.");
    return;
  }
  const res = await callTool(run, 'cancel_order', { order_id: orderId });
  if (!res.ok) {
    say(run, `I couldn't cancel ${orderId}: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  const order = res.data.order as Order;
  say(run, `Cancelled order ${order.id} at ${order.restaurant.name}. ${order.status === 'CANCELLED' ? 'It will not be delivered.' : ''} Want to order something else?`.replace(/\s+/g, ' ').trim());
}

async function handleHistory(run: RunState): Promise<void> {
  const res = await callTool(run, 'get_past_orders', { limit: 5 });
  if (!res.ok) {
    say(run, `I couldn't load your past orders: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  const orders: Order[] = Array.isArray(res.data.orders) ? res.data.orders : [];
  if (orders.length === 0) {
    say(run, "You haven't placed any orders yet. What would you like to order?");
    return;
  }
  const usual = res.data.usual as UsualDish | null;
  const lines = [`Here are your recent orders:`, ...orders.map((o) => `• ${o.id} — ${o.restaurant.name} · ${o.status_label} · ${rupee(o.total)}`)];
  if (usual) lines.push(`Your usual is ${usual.name} from ${usual.restaurant_name} (ordered ${usual.times_ordered}×). Say "order my usual" and I'll set it up.`);
  say(run, lines.join('\n'));
}

async function handleUsual(run: RunState): Promise<void> {
  const ctx = run.ctx;
  const res = await callTool(run, 'get_past_orders', { limit: 5 });
  if (!res.ok) {
    say(run, `I couldn't look up your past orders: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  const usual = res.data.usual as UsualDish | null;
  if (!usual) {
    ctx.state.pending = { type: 'clarify', kind: 'generic' };
    say(run, "I don't know your usual yet — I learn it once you've placed an order. What are you craving today?");
    return;
  }
  say(run, `Your usual is ${usual.name} from ${usual.restaurant_name} (${rupee(usual.last_price)}, ordered ${usual.times_ordered}×). Let me check they're open and it still fits your diet and allergens.`);
  const c: Constraints = {
    restaurant: usual.restaurant_id,
    query: usual.name,
    quantity: 1,
    extraAllergens: [],
    signals: ['restaurant', 'query'],
  };
  await handleOrderRequest(run, c, {});
}

// ---------------------------------------------------------------------------
// Quantity / swap / remove handlers
// ---------------------------------------------------------------------------

async function applyQtyChangeToLine(run: RunState, line: CartItem, change: QtyChange, rePreview: boolean): Promise<void> {
  const ctx = run.ctx;
  const rawNew = change.mode === 'set' ? (change.quantity ?? line.quantity) : change.mode === 'add' ? line.quantity + (change.quantity ?? 1) : line.quantity * 2;
  const newQty = Math.max(1, Math.min(50, Math.floor(rawNew)));
  const res = await callTool(run, 'update_cart_item', { dish_id: line.dish_id, quantity: newQty });
  if (!res.ok) {
    say(run, `I couldn't update ${line.name}: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  say(run, `Updated: ${newQty} × ${line.name}.`);
  if (rePreview) {
    await previewAndAsk(run);
    return;
  }
  ctx.state.pending = null;
  const cart = run.cart;
  if (cart) {
    say(run, `Cart total is now ${rupee(cart.total)} (${cart.item_count} item${cart.item_count === 1 ? '' : 's'}). Say 'preview' when you're ready to see the full order summary and place it.`);
  }
}

async function handleQtyChange(run: RunState, change: QtyChange, lineIndex?: number, opts: { rePreview?: boolean } = {}): Promise<void> {
  const ctx = run.ctx;
  const wasPendingConfirm = ctx.state.pending?.type === 'confirm_order';
  const res = await callTool(run, 'view_cart', {});
  if (!res.ok) {
    ctx.state.pending = null;
    say(run, `I couldn't read your cart: ${res.data.message ?? 'unknown error'}`);
    return;
  }
  const cart = res.data.cart as Cart;
  if (!cart || cart.items.length === 0) {
    ctx.state.pending = { type: 'clarify', kind: 'cart_empty', pendingQuantity: change.mode === 'set' ? change.quantity : undefined };
    if (change.mode === 'set') {
      say(run, `Sure — ${change.quantity} of what? Your cart is empty right now. Tell me what you'd like to order and I'll add ${change.quantity} portion${change.quantity === 1 ? '' : 's'}.`);
    } else {
      say(run, `Your cart is empty right now, so there's nothing to ${change.mode === 'double' ? 'double' : 'add more of'}. What would you like to order?`);
    }
    return;
  }
  let line: CartItem | undefined;
  if (lineIndex != null) line = cart.items[lineIndex];
  else if (cart.items.length === 1) line = cart.items[0];
  else {
    const want = change.mode === 'set' ? `${change.quantity}` : change.mode === 'double' ? 'double' : `add ${change.quantity ?? 1}`;
    ctx.state.pending = { type: 'clarify', kind: 'generic', pendingQtyChange: change };
    say(
      run,
      `Which item should I ${change.mode === 'set' ? `change to ${want}` : want}? Your cart has:\n${cart.items.map((i, idx) => `${idx + 1}. ${i.quantity} × ${i.name}`).join('\n')}\nReply with the number (e.g. 1).`,
    );
    return;
  }
  if (!line) {
    ctx.state.pending = { type: 'clarify', kind: 'generic', pendingQtyChange: change };
    say(run, `I didn't catch which item you meant — reply with its number from 1 to ${cart.items.length} (1 = ${cart.items[0].name}).`);
    return;
  }
  await applyQtyChangeToLine(run, line, change, wasPendingConfirm || Boolean(opts.rePreview));
}

function genericPickInMenu(dishes: DishView[], oldName: string, mode: 'mild' | 'spicy' | 'cheaper' | 'similar'): DishView | undefined {
  let pool = [...dishes];
  if (mode === 'mild') pool = pool.filter((d) => d.spice_level <= 2);
  if (mode === 'spicy') pool = pool.filter((d) => d.spice_level >= 3);
  if (pool.length === 0) return undefined;
  pool.sort((a, b) => {
    if (mode === 'mild') {
      if (a.spice_level !== b.spice_level) return a.spice_level - b.spice_level;
    }
    const sim = nameSimilarity(oldName, b.name) - nameSimilarity(oldName, a.name);
    if (Math.abs(sim) > 0.01) return sim > 0 ? 1 : -1;
    if (b.rating !== a.rating) return b.rating - a.rating;
    if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
    return a.id.localeCompare(b.id);
  });
  return pool[0];
}

async function handleSwap(run: RunState, sw: { from?: string; to?: string }, orig: Constraints): Promise<void> {
  const ctx = run.ctx;
  if (!sw.to) {
    say(run, "What would you like to swap it for? For example: 'swap the naan for kulcha'.");
    return;
  }
  const res = await callTool(run, 'view_cart', {});
  const cart = res.ok ? (res.data.cart as Cart) : null;
  if (!cart || cart.items.length === 0) {
    // Nothing in the cart: treat the message as a fresh order request.
    await handleOrderRequest(run, orig, {});
    return;
  }
  const target = sw.to;
  const isMild = /spic|mild|teekh|kam mirch/i.test(target);
  const isSpicy = /spicier|more spicy|extra spicy|teekh/i.test(target) && !isMild;
  const isCheaper = /cheap|sast|less expensive|lower price/i.test(target);
  const descriptor = isMild || isSpicy || isCheaper;

  let line: CartItem | undefined;
  if (sw.from) {
    line = findLine(cart, sw.from);
    if (!line) {
      say(run, `I couldn't find "${sw.from}" in your cart. It has: ${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}. What would you like to change?`);
      return;
    }
  } else if (cart.items.length === 1) {
    line = cart.items[0];
  } else {
    say(run, `Which item should I swap? Your cart has: ${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}. Say e.g. "swap the ${cart.items[0].name} for …".`);
    return;
  }

  const restId = cart.restaurant?.id;
  const restName = cart.restaurant?.name ?? 'your restaurant';

  // 1) Try the same restaurant first.
  if (restId) {
    let filters: Record<string, unknown>;
    let mode: 'mild' | 'spicy' | 'cheaper' | 'similar' = 'similar';
    if (isMild) {
      filters = { restaurant_id: restId, only_safe: true, max_spice_level: 2 };
      mode = 'mild';
    } else if (isSpicy) {
      filters = { restaurant_id: restId, only_safe: true, min_spice_level: 3 };
      mode = 'spicy';
    } else if (isCheaper) {
      filters = { restaurant_id: restId, only_safe: true };
      mode = 'cheaper';
    } else {
      filters = { restaurant_id: restId, only_safe: true, query: target };
      mode = 'similar';
    }
    const m = await callTool(run, 'get_menu', filters);
    if (m.ok) {
      let dishes: DishView[] = ((m.data.dishes ?? []) as unknown[]).map(expandDish).filter((d: DishView) => d.id !== line!.dish_id);
      if (isCheaper) dishes = dishes.filter((d) => d.price < line!.unit_price);
      if (dishes.length > 0) {
        let next: DishView | undefined;
        if (descriptor) next = genericPickInMenu(dishes, line.name, mode);
        else {
          const entries: DishEntry[] = dishes.map((d) => ({ dish: d, hit: { id: restId } as RestaurantHit }));
          next = rankDishes(entries, { extraAllergens: [], signals: [] }, 'swap', line.name)[0]?.dish;
        }
        if (next) {
          const add = await callTool(run, 'add_to_cart', { dish_id: next.id, quantity: line.quantity });
          if (add.ok) {
            await callTool(run, 'update_cart_item', { dish_id: line.dish_id, quantity: 0 });
            say(run, `Swapped ${line.name} for ${line.quantity} × ${next.name} (${rupee(next.price * line.quantity)}) at ${restName}.`);
            await previewAndAsk(run);
            return;
          }
          if (String(add.data.code ?? '') === 'CART_RESTAURANT_CONFLICT') {
            ctx.state.pending = null;
            say(run, `I couldn't complete the swap: ${add.data.message ?? 'cart conflict'}`);
            return;
          }
          // Otherwise (e.g. guardrail raced) fall through to city-wide alternatives.
        }
      }
    }
  }

  // 2) City-wide alternatives, replacing the cart when accepted.
  let c2: Constraints;
  if (isMild) c2 = { query: line.name, maxSpice: 2, quantity: line.quantity, extraAllergens: [], signals: ['query', 'spice'] };
  else if (isSpicy) c2 = { query: line.name, minSpice: 3, quantity: line.quantity, extraAllergens: [], signals: ['query', 'spice'] };
  else if (isCheaper) c2 = { query: line.name, cheap: true, quantity: line.quantity, extraAllergens: [], signals: ['query', 'cheap'] };
  else c2 = { ...orig, query: target, quantity: line.quantity, signals: ['query', ...(orig.cuisine ? ['cuisine'] : [])] };

  const s = await callTool(run, 'search_restaurants', searchArgsFor(c2, line.quantity));
  let hits = s.ok ? collectHits(s.data as unknown as SearchRestaurantsOutput).filter((h) => h.hit.is_open !== false && h.dish.id !== line!.dish_id) : [];
  if (hits.length === 0 && !descriptor && orig.cuisine) {
    const s2 = await callTool(run, 'search_restaurants', searchArgsFor({ ...c2, cuisine: undefined }, line.quantity));
    hits = s2.ok ? collectHits(s2.data as unknown as SearchRestaurantsOutput).filter((h) => h.hit.is_open !== false && h.dish.id !== line!.dish_id) : [];
  }
  if (hits.length === 0) {
    ctx.state.pending = null;
    say(run, `I couldn't find a safe replacement for ${line.name}${isMild || isSpicy || isCheaper ? ' matching that' : ` like "${target}"`} in ${ctx.user.city}. Your cart is unchanged. Try another dish?`);
    return;
  }
  const what = isMild ? 'a milder option' : isSpicy ? 'a spicier option' : isCheaper ? 'a cheaper option' : `"${target}"`;
  offerAlternatives(
    run,
    hits.map((h) => h.dish),
    line.quantity,
    c2,
    `I couldn't do that within ${restName}, so here are safe options for ${what} from other kitchens (accepting will replace your current cart):`,
    { dish_id: line.dish_id, quantity: line.quantity },
  );
}

async function handleRemoveDish(run: RunState, p: ParsedMessage): Promise<void> {
  const ctx = run.ctx;
  const res = await callTool(run, 'view_cart', {});
  const cart = res.ok ? (res.data.cart as Cart) : null;
  if (!cart || cart.items.length === 0) {
    ctx.state.pending = null;
    say(run, 'Your cart is already empty — nothing to remove.');
    return;
  }
  const hadConfirm = ctx.state.pending?.type === 'confirm_order';
  let targets: CartItem[] = [];
  if (p.removeDish?.query) {
    const line = findLine(cart, p.removeDish.query);
    if (!line) {
      say(run, `I couldn't find "${p.removeDish.query}" in your cart. It has: ${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}.`);
      return;
    }
    targets = [line];
  } else if (cart.items.length > 1) {
    say(run, `Which item should I remove? Your cart has: ${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}.`);
    return;
  } else {
    targets = [cart.items[0]];
  }
  for (const line of targets) {
    const r = await callTool(run, 'update_cart_item', { dish_id: line.dish_id, quantity: 0 });
    if (!r.ok) {
      say(run, `I couldn't remove ${line.name}: ${r.data.message ?? 'unknown error'}`);
      return;
    }
  }
  const removedNames = targets.map((t) => t.name).join(', ');
  const after = run.cart;
  if (!after || after.items.length === 0) {
    ctx.state.pending = null;
    say(run, `Removed ${removedNames}. Your cart is now empty — want to order something else?`);
    return;
  }
  say(run, `Removed ${removedNames}. Your cart now has ${after.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')} — total ${rupee(after.total)}.`);
  if (hadConfirm) {
    await previewAndAsk(run);
  } else {
    ctx.state.pending = null;
  }
}

// ---------------------------------------------------------------------------
// Pending-state routing
// ---------------------------------------------------------------------------

function resolveCandidate(text: string, candidates: CandidateSuggestion[]): number | undefined {
  const lower = text.toLowerCase();
  // exact id or name mention
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const n = c.name.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (lower.includes(c.id.toLowerCase()) || (n && lower.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').includes(n))) return i;
  }
  // partial name match on meaningful words
  const stop = new Set(['the', 'and', 'from', 'please', 'order', 'restaurant', 'one', 'that', 'this', 'with', 'for', 'get', 'want', 'lets', 'let', 'option', 'number']);
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w));
  if (words.length === 0) return undefined;
  const scored = candidates
    .map((c, i) => ({ i, score: words.filter((w) => c.name.toLowerCase().includes(w)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length > 0 && (scored.length === 1 || scored[0].score > scored[1].score)) return scored[0].i;
  return undefined;
}

/** Returns true when the pending state handled the message; false lets the router treat it as a new request. */
async function handlePending(run: RunState, pending: Pending, p: ParsedMessage, negOnly: boolean): Promise<boolean> {
  const ctx = run.ctx;
  const hasSignals = p.constraints.signals.length > 0;

  if (pending.type === 'confirm_order') {
    if (p.affirm && !p.deny) {
      await handleConfirmAccept(run, pending, true);
      return true;
    }
    if (p.deny) {
      ctx.state.pending = null;
      if (hasSignals && !negOnly) {
        await handleOrderRequest(run, p.constraints, {});
        return true;
      }
      if (hasSignals) {
        ctx.state.pending = pending;
        say(run, `Okay — I won't place this order. Shall I look for ${describeWanted(p.constraints)} instead? Reply yes or no.`);
        return true;
      }
      say(run, "Okay — I won't place it. Your cart is still saved. Tell me what you'd like to change, or say 'preview' when you want to review it again.");
      return true;
    }
    if (hasSignals) return false;
    ctx.state.pending = pending;
    say(run, `Shall I place your order for ${rupee(pending.total)}? Reply yes to confirm or no to cancel.`);
    return true;
  }

  if (pending.type === 'offer_alternative') {
    const alts = pending.alternatives;
    if (p.pickIndex != null) {
      const idx = p.pickIndex === 99 ? alts.length - 1 : p.pickIndex - 1;
      const alt = alts[idx];
      if (!alt) {
        ctx.state.pending = pending;
        say(run, `I only listed ${alts.length} option${alts.length === 1 ? '' : 's'} — reply 1${alts.length > 1 ? ` to ${alts.length}` : ''}, or no.`);
        return true;
      }
      await acceptAlternative(run, pending, alt);
      return true;
    }
    if (p.affirm && !p.deny) {
      await acceptAlternative(run, pending, alts[0]);
      return true;
    }
    if (p.deny) {
      ctx.state.pending = null;
      if (hasSignals) {
        await handleOrderRequest(run, p.constraints, {});
        return true;
      }
      say(run, "No problem — I didn't add anything. Tell me what else you're craving and I'll look again.");
      return true;
    }
    if (hasSignals) return false;
    ctx.state.pending = pending;
    say(run, `Want me to add ${alts[0].name} from ${alts[0].restaurant_name}? Reply yes or no — or 2/3 for another option.`);
    return true;
  }

  // pending.type === 'clarify'
  const kind = pending.kind;

  if (kind === 'pick_restaurant') {
    const cands = pending.candidates ?? [];
    if (p.deny) {
      ctx.state.pending = null;
      if (hasSignals) return false;
      say(run, "No problem — tell me what you're craving instead and I'll search again.");
      return true;
    }
    let idx: number | undefined;
    if (p.pickIndex != null) idx = p.pickIndex === 99 ? cands.length - 1 : p.pickIndex - 1;
    else {
      const lead = /^\s*([1-9])[.)]\s+\S/.exec(p.raw);
      if (lead) idx = parseInt(lead[1], 10) - 1;
      else if (!hasSignals) idx = resolveCandidate(p.raw, cands);
      else {
        // Even when the text looks like a food request, an exact candidate name or id wins.
        const lower = p.raw.toLowerCase().replace(/\s+/g, ' ');
        const exact = cands.findIndex((c) => lower.includes(c.id.toLowerCase()) || lower.includes(c.name.toLowerCase()));
        if (exact >= 0) idx = exact;
      }
    }
    if (idx == null && p.affirm && !p.deny && !hasSignals) idx = 0;
    if (idx != null) {
      if (idx >= 0 && idx < cands.length) {
        const carry = pending.carry ?? { constraints: { extraAllergens: [], signals: [] }, quantity: 1 };
        await handleRestaurantPicked(run, cands[idx].id, carry.constraints, carry.quantity);
        return true;
      }
      ctx.state.pending = pending;
      say(run, `I only listed ${cands.length} option${cands.length === 1 ? '' : 's'} — reply with a number from 1 to ${cands.length}, or say no to search again.`);
      return true;
    }
    if (hasSignals) return false;
    ctx.state.pending = pending;
    say(run, `Which one should I look at? Reply with a number from 1 to ${cands.length}${cands.length ? ` (1 = ${cands[0].name})` : ''}, or type the name.`);
    return true;
  }

  if (kind === 'replace_cart') {
    const add = pending.pendingAdd;
    if (p.affirm && !p.deny && add) {
      const res = await callTool(run, 'add_to_cart', { dish_id: add.dish_id, quantity: add.quantity, replace_cart: true });
      ctx.state.pending = null;
      if (!res.ok) {
        say(run, `I couldn't add ${add.dishName ?? add.dish_id}: ${res.data.message ?? 'unknown error'}`);
        return true;
      }
      say(run, `Replaced your cart with ${add.quantity} × ${add.dishName ?? add.dish_id}.`);
      await previewAndAsk(run);
      return true;
    }
    if (p.deny) {
      ctx.state.pending = null;
      if (hasSignals) {
        say(run, 'Okay — I kept your current cart.');
        return false;
      }
      say(run, "Okay — I kept your current cart. Tell me what you'd like to do instead.");
      return true;
    }
    if (hasSignals) return false;
    ctx.state.pending = pending;
    say(
      run,
      `Your cart already has items from ${pending.currentName ?? 'another restaurant'}. Should I empty it and add ${add ? `${add.quantity} × ${add.dishName ?? add.dish_id}` : 'the new dish'} instead? Reply yes or no.`,
    );
    return true;
  }

  if (kind === 'cart_empty') {
    if (hasSignals) return false;
    if (p.deny) {
      ctx.state.pending = null;
      say(run, 'Okay — nothing added. Tell me whenever you want to order.');
      return true;
    }
    ctx.state.pending = pending;
    say(run, pending.pendingQuantity ? `What should I order ${pending.pendingQuantity} of?` : 'Your cart is empty — what would you like to order?');
    return true;
  }

  // kind === 'generic'
  if (pending.pendingQtyChange) {
    if (p.pickIndex != null) {
      const idx = p.pickIndex === 99 ? -1 : p.pickIndex - 1;
      await handleQtyChange(run, pending.pendingQtyChange, idx >= 0 ? idx : undefined, { rePreview: true });
      return true;
    }
    if (p.deny) {
      ctx.state.pending = null;
      say(run, "Okay — I've left your cart unchanged.");
      return true;
    }
  }
  if (hasSignals) return false;
  ctx.state.pending = pending;
  say(run, "Could you tell me a bit more — what are you in the mood for?");
  return true;
}

// ---------------------------------------------------------------------------
// Routing + suggestions
// ---------------------------------------------------------------------------

const HELP_TEXT = [
  "I'm Genie, your Twiggy food-ordering assistant. I order through Twiggy's MCP tools and always respect your diet and allergens.",
  `Try things like:\n• "something spicy under ₹300"\n• "veg chinese for two"\n• "order from Spice House 7, whatever they recommend"\n• "a light jain lunch" or "dessert under ₹150"`,
  "I'll always show you a preview and wait for your yes before placing an order. After ordering you can say ",
  '"track my order", "cancel order TWG-XXXX", "order my usual", "my past orders", or change things like "make it two", "swap the naan for kulcha", "remove the naan", "clear cart".',
].join('\n');

function isNegativeOnly(p: ParsedMessage): boolean {
  // A denial that carries no *new* request (only filler words such as "no", "cancel", "stop").
  const raw = p.constraints;
  const hasAny = Boolean(raw.query || raw.cuisine || raw.course || raw.maxPrice != null || raw.minSpice != null || raw.maxSpice != null || raw.maxEta != null || raw.extraAllergens.length || raw.restaurant || raw.cheap || raw.light || raw.recommend);
  return !hasAny;
}

async function route(run: RunState): Promise<void> {
  const ctx = run.ctx;
  const lastMsg = ctx.history.length ? ctx.history[ctx.history.length - 1] : undefined;
  const p = parseMessage(lastMsg?.role === 'user' ? lastMsg.content : '');
  const pending = ctx.state.pending ?? null;
  const hasSignals = p.constraints.signals.length > 0;

  // 1. Modifications to the cart take priority over yes/no/pending interpretation.
  if (p.qtyChange) {
    if (pending && pending.type === 'clarify' && pending.kind === 'generic' && pending.pendingQtyChange && p.pickIndex != null) {
      ctx.state.pending = null;
      await handleQtyChange(run, pending.pendingQtyChange, p.pickIndex === 99 ? -1 : p.pickIndex - 1, { rePreview: true });
      return;
    }
    await handleQtyChange(run, p.qtyChange);
    return;
  }
  if (p.swap) {
    await handleSwap(run, p.swap, p.constraints);
    return;
  }
  if (p.removeDish) {
    await handleRemoveDish(run, p);
    return;
  }

  // 2. Greetings / help / thanks.
  if (p.help) {
    ctx.state.pending = pending;
    say(run, HELP_TEXT);
    return;
  }
  if (p.thanks && !pending && !hasSignals && !p.isModification) {
    say(run, "You're welcome! Anything else I can get you?");
    return;
  }
  if (p.greeting && !pending) {
    const name = (ctx.user.name ?? '').split(' ')[0];
    if (p.clearCart || p.cancelOrder || p.track || p.showCart || p.history || p.preview || p.usual) {
      // Mixed greeting + command: fall through to the command handlers below.
    } else {
      const city = ctx.user.city;
      const diet = DIET_LABELS[ctx.user.diet] ?? ctx.user.diet;
      say(run, `Hi${name ? ` ${name}` : ''}! I'm Genie — I can order ${diet} food in ${city} that's safe for your allergies, or track an order for you. What are you craving today?`);
      return;
    }
  }

  // 3. Cart clearing and read-only questions can happen at any time.
  if (p.clearCart) {
    await handleClearCart(run);
    return;
  }
  if (p.showCart && !p.preview) {
    ctx.state.pending = pending;
    await handleShowCart(run);
    return;
  }
  if (p.preview) {
    ctx.state.pending = null;
    await handlePreviewIntent(run);
    return;
  }
  if (p.track && !p.cancelOrder) {
    ctx.state.pending = pending;
    await handleTrack(run, p.orderId);
    return;
  }
  // "cancel my order" / "cancel order TWG-..." — but while a preview is awaiting yes/no, "cancel" is a denial.
  if (p.cancelOrder && !(pending && (pending.type === 'confirm_order' || pending.type === 'offer_alternative'))) {
    ctx.state.pending = pending;
    await handleCancelOrder(run, p);
    return;
  }
  if (p.usual && !(pending && (pending.type === 'confirm_order' || pending.type === 'offer_alternative'))) {
    ctx.state.pending = null;
    await handleUsual(run);
    return;
  }
  if (p.history && !p.usual && !p.cancelOrder) {
    ctx.state.pending = pending;
    await handleHistory(run);
    return;
  }

  // 4. Pending multi-turn state.
  if (pending) {
    // The pending object is only re-attached if the handler chooses to keep it.
    ctx.state.pending = null;
    const handled = await handlePending(run, pending, p, isNegativeOnly(p));
    if (handled) return;
  }

  // 5. Bare yes/no with nothing pending.
  if (p.affirm && !p.deny && !hasSignals) {
    say(run, "Great! What would you like to order? Tell me a craving, a cuisine, a restaurant, or your budget — or say 'help' to see what I can do.");
    return;
  }
  if (p.deny && !hasSignals) {
    say(run, "No problem — nothing was ordered. Tell me if you'd like to change anything.");
    return;
  }

  // 6. Fresh order request (vague requests ask one focused clarifying question).
  await handleOrderRequest(run, p.constraints, {
    defaultQty: pending && pending.type === 'clarify' ? pending.pendingQuantity : undefined,
  });
}

function buildSuggestions(run: RunState): string[] {
  const pending = run.ctx.state.pending ?? null;
  const order = run.order;
  if (pending?.type === 'confirm_order') {
    return ['Yes, place it', 'No, cancel'];
  }
  if (pending?.type === 'offer_alternative') {
    const a = pending.alternatives[0];
    return [`Yes, add ${a.name}`, 'No, something else'];
  }
  if (pending?.type === 'clarify') {
    if (pending.kind === 'pick_restaurant' && pending.candidates?.length) return pending.candidates.slice(0, 3).map((c, i) => `${i + 1}. ${c.name}`);
    if (pending.kind === 'cart_empty' && pending.pendingQuantity) return ['Dosa', 'Paneer curry', 'Biryani'];
    return ['Something spicy under ₹300', 'A light jain lunch', 'Dessert under ₹150'];
  }
  if (order && ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY'].includes(order.status)) {
    return ['Track my order', 'Order my usual', 'Order something spicy under ₹300'];
  }
  return ['Something spicy under ₹300', 'A light jain lunch', 'Dessert under ₹150', 'Order my usual'];
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function runDeterministicAgent(ctx: AgentContext): Promise<AgentRunResult> {
  const run: RunState = { ctx, toolCalls: [], text: '', cart: null, order: null, counter: 0 };
  try {
    await route(run);
  } catch (err) {
    ctx.state.pending = null;
    say(run, `Something went wrong while handling that (${err instanceof Error ? err.message : String(err)}). Please try again.`);
  }
  if (!run.text.trim()) {
    say(run, "Sorry, I didn't quite catch that. What would you like to order?");
  }
  let suggestions: string[] = [];
  try {
    suggestions = buildSuggestions(run);
  } catch {
    suggestions = [];
  }
  return {
    reply: run.text,
    toolCalls: run.toolCalls,
    cart: run.cart,
    order: run.order,
    pending: ctx.state.pending ?? null,
    suggestions,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}
