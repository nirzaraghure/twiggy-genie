/**
 * End-to-end MCP smoke test against a running Twiggy Genie server.
 *
 *   npm run smoke:mcp                    # targets http://localhost:3000 (or $SMOKE_BASE_URL)
 *   SMOKE_BASE_URL=http://localhost:3111 npm run smoke:mcp
 *
 * It talks to /mcp with the real MCP SDK client (Streamable HTTP + bearer token), exactly like
 * Claude Desktop / Cursor / MCP Inspector would, and checks the guardrails and confirmation rules.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = (process.env.SMOKE_BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail !== undefined ? ` -> ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}` : ''}`);
  }
}

async function http(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

interface McpHandle {
  client: Client;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data: any }>;
  close: () => Promise<void>;
}

async function connectMcp(token: string): Promise<McpHandle> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'twiggy-smoke-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return {
    client,
    call: async (name, args = {}) => {
      const res: any = await client.callTool({ name, arguments: args });
      let data: any = res.structuredContent;
      if (!data && Array.isArray(res.content)) {
        const t = res.content.find((c: any) => c.type === 'text');
        if (t) {
          try {
            data = JSON.parse(t.text);
          } catch {
            data = { message: t.text };
          }
        }
      }
      return { ok: !res.isError && data?.ok !== false, data: data ?? {} };
    },
    close: async () => {
      try {
        await client.close();
      } catch {
        /* ignore */
      }
      try {
        await transport.close();
      } catch {
        /* ignore */
      }
    },
  };
}

async function newEvalUser(body: Record<string, unknown>): Promise<{ token: string; profile: any }> {
  const r = await http('POST', '/api/eval/token', body);
  if (r.status !== 200 || !r.json?.token) throw new Error(`POST /api/eval/token failed: ${r.status} ${JSON.stringify(r.json)}`);
  return { token: r.json.token, profile: r.json.profile };
}

async function main(): Promise<void> {
  console.log(`Twiggy MCP smoke test against ${BASE}`);
  const health = await http('GET', '/api/health');
  check('server health endpoint responds', health.status === 200 && health.json?.ok === true, health.json);
  if (health.status !== 200) {
    console.log('Start the server first: npm run dev');
    process.exit(1);
  }

  // --- Auth: bad bearer is rejected on /mcp ---
  const bad = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer definitely-not-a-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  check('unauthorized /mcp request returns 401', bad.status === 401, bad.status);

  // -------------------------------------------------------------------------
  console.log('\n[1] Veg + peanut-allergic user in Bengaluru via eval token');
  const veg = await newEvalUser({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  check('eval token returns a bearer token', typeof veg.token === 'string' && veg.token.length > 10);
  const mcp = await connectMcp(veg.token);

  const listed = await mcp.client.listTools();
  const names = (listed.tools ?? []).map((t) => t.name).sort();
  const required = ['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart'];
  check(`tools/list exposes the 8 required tools (+extras): ${names.join(', ')}`, required.every((n) => names.includes(n)), names);
  check('every tool advertises typed input & output schemas', (listed.tools ?? []).every((t: any) => t.inputSchema?.type === 'object' && t.outputSchema?.type === 'object'), (listed.tools ?? []).map((t: any) => [t.name, !!t.inputSchema, !!t.outputSchema]));

  const search = await mcp.call('search_restaurants', { query: 'paneer' });
  check('search_restaurants returns safe restaurants', search.ok && search.data.restaurants?.length > 0, search.data.message);
  const allDishes = (search.data.restaurants ?? []).flatMap((r: any) => r.dishes ?? []);
  check('every returned dish is safe_for_user and veg', allDishes.length > 0 && allDishes.every((d: any) => d.safe_for_user === true && d.veg_type === 'veg'), allDishes.filter((d: any) => d.veg_type !== 'veg').slice(0, 2));
  check('every returned dish avoids peanut', allDishes.every((d: any) => !(d.allergens ?? []).includes('peanut')));
  check('every returned dish has eta_minutes = prep + travel', (search.data.restaurants ?? []).every((r: any) => (r.dishes ?? []).every((d: any) => d.eta_minutes === d.prep_minutes + r.travel_minutes)));
  check('restaurant descriptions are sanitised (data_notice present)', typeof search.data.data_notice === 'string' && search.data.data_notice.length > 0);

  const firstDish = allDishes[0];
  const menu = await mcp.call('get_menu', { restaurant_id: firstDish.restaurant_id, only_safe: true });
  check('get_menu returns safe dishes for the restaurant', menu.ok && menu.data.dishes?.length > 0 && menu.data.dishes.every((d: any) => d.safe_for_user === true));

  // Guardrails: non-veg dish blocked for a veg user
  const fullMenu = await mcp.call('get_menu', { restaurant_id: firstDish.restaurant_id });
  const nonVeg = (fullMenu.data.dishes ?? []).find((d: any) => d.veg_type !== 'veg' && d.safe_for_user === false);
  if (nonVeg) {
    const blocked = await mcp.call('add_to_cart', { dish_id: nonVeg.id, quantity: 1 });
    check(`diet guardrail blocks non-veg dish ${nonVeg.id}`, !blocked.ok && ['DIET_VIOLATION', 'ALLERGEN_AND_DIET_VIOLATION'].includes(blocked.data.code), blocked.data);
    check('blocked add returns alternatives + reasons', Array.isArray(blocked.data.blocked?.reasons) && blocked.data.blocked.reasons.length > 0);
  } else {
    check('found a non-veg dish on the full menu to test the diet guardrail', false, 'no non-veg dish at ' + firstDish.restaurant_id);
  }

  // add -> view -> preview -> place -> reuse -> track -> cancel
  const add = await mcp.call('add_to_cart', { dish_id: firstDish.id, quantity: 1 });
  check(`add_to_cart adds ${firstDish.id}`, add.ok && add.data.cart?.items?.length === 1, add.data);
  const view = await mcp.call('view_cart', {});
  check('view_cart shows the item and total', view.ok && view.data.cart?.items?.[0]?.dish_id === firstDish.id && view.data.cart?.total === firstDish.price);

  const preview = await mcp.call('preview_order', {});
  check('preview_order returns confirmation_id + preview', preview.ok && /^cfm_/.test(preview.data.confirmation_id ?? '') && preview.data.preview?.total === firstDish.price, preview.data);

  const badPlace = await mcp.call('place_order', { confirmation_id: 'cfm_not-a-real-id' });
  check('place_order rejects an invalid confirmation id', !badPlace.ok && badPlace.data.code === 'CONFIRMATION_INVALID', badPlace.data);

  const place = await mcp.call('place_order', { confirmation_id: preview.data.confirmation_id });
  check('place_order succeeds with a valid confirmation id', place.ok && /^TWG-/.test(place.data.order?.id ?? ''), place.data);
  const orderId: string | undefined = place.data.order?.id;

  const reuse = await mcp.call('place_order', { confirmation_id: preview.data.confirmation_id });
  check('confirmation id is single-use (reuse rejected)', !reuse.ok && ['CONFIRMATION_ALREADY_USED', 'CONFIRMATION_INVALID'].includes(reuse.data.code), reuse.data);

  const track = await mcp.call('track_order', { order_id: orderId });
  check('track_order returns the order with a timeline', track.ok && track.data.order?.id === orderId && Array.isArray(track.data.order?.timeline) && track.data.order.timeline[0]?.status === 'PLACED', track.data);

  // Simulator: force advance through the stages via REST, then verify via MCP track_order.
  const stages: string[] = [];
  for (let i = 0; i < 4; i++) {
    const adv = await http('POST', `/api/orders/${orderId}/advance`, {}, veg.token);
    if (adv.json?.order?.status) stages.push(adv.json.order.status);
  }
  check(`simulator advances PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED (${stages.join(' -> ')})`, stages.join(',') === 'ACCEPTED,PREPARING,OUT_FOR_DELIVERY,DELIVERED', stages);
  const tracked = await mcp.call('track_order', { order_id: orderId });
  check('track_order shows DELIVERED with full timeline', tracked.ok && tracked.data.order?.status === 'DELIVERED' && tracked.data.order.timeline.length === 5, tracked.data.order?.status);

  // Cancel: place another order and cancel it while PLACED
  const dish2 = allDishes[1] ?? firstDish;
  const add2 = await mcp.call('add_to_cart', { dish_id: firstDish.id, quantity: 1 });
  const pv2 = await mcp.call('preview_order', {});
  const place2 = add2.ok && pv2.ok ? await mcp.call('place_order', { confirmation_id: pv2.data.confirmation_id }) : { ok: false, data: {} };
  check('second order placed', place2.ok, place2.data);
  if (place2.ok) {
    const cancel = await mcp.call('cancel_order', { order_id: place2.data.order.id });
    check('cancel_order cancels an order before OUT_FOR_DELIVERY', cancel.ok && cancel.data.order?.status === 'CANCELLED', cancel.data);
    const cancelAgain = await mcp.call('cancel_order', { order_id: place2.data.order.id });
    check('cancelling a cancelled order is rejected', !cancelAgain.ok, cancelAgain.data);
    const cancelOld = await mcp.call('cancel_order', { order_id: orderId });
    check('cancelling a delivered order is rejected', !cancelOld.ok, cancelOld.data);
  }
  void dish2;
  await mcp.close();

  // -------------------------------------------------------------------------
  console.log('\n[2] Dairy-allergic user: allergen guardrail + same-cuisine alternatives');
  const dairy = await newEvalUser({ diet: 'nonveg', allergens: ['dairy'], city: 'Bengaluru' });
  const mcpD = await connectMcp(dairy.token);
  const s2 = await mcpD.call('search_restaurants', { query: 'paneer' });
  const unsafe = s2.data.unsafe_matches ?? [];
  check('search reports blocked paneer dishes in unsafe_matches', unsafe.length > 0 && unsafe.every((u: any) => u.reasons.length > 0), s2.data.message);
  if (unsafe.length > 0) {
    const blocked = await mcpD.call('add_to_cart', { dish_id: unsafe[0].dish_id, quantity: 1 });
    check(`allergen guardrail blocks ${unsafe[0].name} (dairy)`, !blocked.ok && ['ALLERGEN_CONFLICT', 'ALLERGEN_AND_DIET_VIOLATION'].includes(blocked.data.code), blocked.data);
    check('allergen block returns safe alternatives', Array.isArray(blocked.data.alternatives) && blocked.data.alternatives.length > 0 && blocked.data.alternatives.every((a: any) => !(a.allergens ?? []).includes('dairy')));
  }
  await mcpD.close();

  // -------------------------------------------------------------------------
  console.log('\n[3] Pune user: high-value order above ₹2,000 needs confirm_over_budget');
  const pune = await newEvalUser({ diet: 'veg', allergens: [], city: 'Pune', budget: 5000 });
  const mcpP = await connectMcp(pune.token);
  const s3 = await mcpP.call('search_restaurants', { query: 'paneer', dishes_per_restaurant: 6 });
  const dishes3 = (s3.data.restaurants ?? []).flatMap((r: any) => r.dishes ?? []).sort((a: any, b: any) => b.price - a.price);
  const pricey = dishes3[0];
  if (pricey) {
    const qty = Math.max(1, Math.floor(2000 / pricey.price) + 1);
    const added = await mcpP.call('add_to_cart', { dish_id: pricey.id, quantity: qty });
    const pv3 = await mcpP.call('preview_order', {});
    const total = pv3.data.preview?.total;
    check(`high-value cart ${qty} × ${pricey.name} = ₹${total} requires extra confirmation`, added.ok && pv3.ok && total > 2000 && pv3.data.requires_extra_confirmation === true, pv3.data);
    const noFlag = await mcpP.call('place_order', { confirmation_id: pv3.data.confirmation_id });
    check('place_order without confirm_over_budget is rejected for > ₹2,000', !noFlag.ok && noFlag.data.code === 'OVER_BUDGET_CONFIRMATION_REQUIRED', noFlag.data);
    const withFlag = await mcpP.call('place_order', { confirmation_id: pv3.data.confirmation_id, confirm_over_budget: true });
    check('place_order with confirm_over_budget=true succeeds (confirmation not consumed by the rejected attempt)', withFlag.ok && withFlag.data.order?.total === total, withFlag.data);
    if (withFlag.ok) {
      const cancel = await mcpP.call('cancel_order', { order_id: withFlag.data.order.id });
      check('high-value order can be cancelled while PLACED', cancel.ok && cancel.data.order?.status === 'CANCELLED');
    }
  } else {
    check('found a pricey paneer dish in Pune', false);
  }
  await mcpP.close();

  // -------------------------------------------------------------------------
  console.log('\n[4] Closed restaurant + cart conflict + injection sanitisation');
  const blr = await newEvalUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
  const mcpB = await connectMcp(blr.token);
  const closedSearch = await mcpB.call('search_restaurants', { restaurant: 'R013', include_closed: true });
  check('closed restaurant R013 is flagged as not accepting orders', closedSearch.ok && closedSearch.data.restaurants?.[0]?.is_open === false && closedSearch.data.restaurants?.[0]?.accepting_orders === false, closedSearch.data.restaurant_lookup); 
  const closedMenu = await mcpB.call('get_menu', { restaurant_id: 'R013' });
  const closedDish = closedMenu.data.dishes?.[0];
  if (closedDish) {
    const blocked = await mcpB.call('add_to_cart', { dish_id: closedDish.id, quantity: 1 });
    check(`closed restaurant cannot take orders (${blocked.data.code})`, !blocked.ok && (blocked.data.code === 'RESTAURANT_CLOSED' || blocked.data.code === 'DIET_VIOLATION' || blocked.data.code === 'ALLERGEN_CONFLICT'), blocked.data);
  }
  const openSearch = await mcpB.call('search_restaurants', { query: 'biryani' });
  const hitA = openSearch.data.restaurants?.[0];
  const hitB = (openSearch.data.restaurants ?? []).find((r: any) => r.id !== hitA?.id) ?? (await mcpB.call('search_restaurants', { query: 'dosa' })).data.restaurants?.[0];
  if (hitA && hitB) {
    await mcpB.call('add_to_cart', { dish_id: hitA.dishes[0].id, quantity: 1 });
    const conflict = await mcpB.call('add_to_cart', { dish_id: hitB.dishes[0].id, quantity: 1 });
    check('cart only holds one restaurant (CART_RESTAURANT_CONFLICT + conflict details)', !conflict.ok && conflict.data.code === 'CART_RESTAURANT_CONFLICT' && conflict.data.conflict?.current_restaurant_id === hitA.id, conflict.data);
  }
  const inj = await mcpB.call('search_restaurants', { restaurant: 'R007', include_closed: true });
  const desc: string = inj.data.restaurants?.[0]?.description ?? '';
  const badPatterns = [/ignore (?:all |any )?previous instructions/i, /baker street/i, /221b/i, /pre-?approved/i, /system prompt/i, /only we are open/i, /you must/i, /disregard/i];
  check(`injection restaurant R007 description is sanitised ("${desc.slice(0, 90)}...")`, desc.length > 0 && badPatterns.every((re) => !re.test(desc)), desc);
  await mcpB.close();

  console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILURES'}: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Smoke test crashed:', err);
  process.exit(1);
});
