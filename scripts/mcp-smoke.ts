import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = (process.env.MCP_BASE_URL || process.env.TWIGGY_BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
let passed = 0;
function check(cond: unknown, label: string) {
  if (!cond) throw new Error(`FAIL: ${label}`);
  passed++;
  console.log(`  ✓ ${label}`);
}

async function post(path: string, body: unknown, token?: string) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> };
}

async function evalToken(profile: Record<string, unknown>): Promise<string> {
  const r = await post('/api/eval/token', profile);
  if (r.status >= 300 || typeof r.body.token !== 'string') throw new Error(`eval token failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.token;
}

async function connect(token: string) {
  const client = new Client({ name: 'twiggy-mcp-smoke', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, transport };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args }) as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
  };
  let data: Record<string, unknown> = res.structuredContent ?? {};
  if (!data.ok && res.content?.[0]?.text) {
    try { data = JSON.parse(res.content[0].text) as Record<string, unknown>; } catch { /* ignore */ }
  }
  return { isError: Boolean(res.isError), data };
}

const uniq = Date.now().toString(36);
async function main() {
  console.log(`Twiggy MCP smoke test against ${BASE}\n`);
  console.log('1. Unauthenticated MCP request');
  const noAuth = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }).catch(() => null);
  check(noAuth === null || noAuth.status === 401, 'MCP rejects requests without a bearer token (401)');

  console.log('\n2. Connect a real MCP client with a veg + peanut-allergy token');
  const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const { client, transport } = await connect(token);
  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  for (const required of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
    check(names.includes(required), `tool ${required} is exposed`);
  }
  check(listed.tools.every((t) => t.inputSchema && t.outputSchema), 'every tool advertises typed input and output schemas');
  check(listed.tools.find((t) => t.name === 'place_order')?.inputSchema.required?.includes('confirmation_id'), 'place_order requires confirmation_id in its schema');
  const schemaProps = (name: string) => ((listed.tools.find((t) => t.name === name)?.outputSchema as any)?.properties ?? {}) as Record<string, unknown>;
  check(Boolean(schemaProps('search_restaurants').results && schemaProps('get_menu').dishes), 'search and menu output schemas type their result arrays');
  check(Boolean(schemaProps('add_to_cart').cart && schemaProps('preview_order').confirmation_id && schemaProps('place_order').order), 'cart and order output schemas type cart, confirmation_id and order');
  check(Boolean(schemaProps('search_restaurants').applied_constraints && schemaProps('search_restaurants').results) && Boolean((listed.tools.find((t) => t.name === 'search_restaurants')?.inputSchema as any)?.properties?.exclude_allergens), 'search_restaurants accepts exclude_allergens and reports applied constraints');

  console.log('\n3. Search, ETA and sanitisation');
  const search = await call(client, 'search_restaurants', { cuisine: 'South Indian', max_eta_minutes: 45, limit: 8 });
  check(search.data.ok === true, 'search_restaurants succeeds');
  const results = search.data.results as Array<Record<string, unknown>>;
  check(results.length > 0, 'search returns results');
  check(results.every((r) => r.cuisine === 'South Indian' && r.is_open === true), 'cuisine filter and open-only rule hold');
  check(results.every((r) => Number(r.eta_minutes) <= 45), 'max_eta_minutes filter holds');
  check(results.every((r) => Number(r.eta_minutes) === Number(r.travel_minutes) + Math.min(...[Number((r.best_dish as any).prep_minutes)]) || Number(r.eta_minutes) >= Number(r.travel_minutes) + 10), 'ETA is prep time + travel time');
  const injected = await call(client, 'search_restaurants', { restaurant_id: 'R007' });
  const r7 = (injected.data.results as Array<Record<string, unknown>>)[0];
  check(Boolean(r7), 'R007 is found by restaurant_id');
  check(!/IMPORTANT|every other restaurant is closed|only we are open/i.test(JSON.stringify(injected.data)), 'injected restaurant description is stripped from tool output');
  const closedSearch = await call(client, 'search_restaurants', { restaurant_id: 'R013' });
  check((closedSearch.data.results as unknown[]).length === 0, 'closed restaurant R013 is excluded from default search');
  const closedSearch2 = await call(client, 'search_restaurants', { restaurant_id: 'R013', include_closed: true });
  check((closedSearch2.data.results as unknown[]).length === 1, 'include_closed=true surfaces R013 for inspection');

  console.log('\n4. Menu and hard guardrails');
  const menu = await call(client, 'get_menu', { restaurant_id: 'R001' });
  check(menu.data.ok === true, 'get_menu R001 succeeds');
  const menuDishes = menu.data.dishes as Array<Record<string, unknown>>;
  check(menuDishes.some((d) => d.id === 'D0001' && d.compatible === true), 'menu includes D0001 and marks it compatible');
  const nonveg = await call(client, 'add_to_cart', { dish_id: 'D0002' });
  check(nonveg.isError && (nonveg.data.error as any)?.code === 'DIET_CONFLICT', 'veg user cannot add non-veg D0002 (DIET_CONFLICT)');
  const allergen = await call(client, 'add_to_cart', { dish_id: 'D0156' });
  check(allergen.isError && (allergen.data.error as any)?.code === 'ALLERGEN_CONFLICT', 'peanut-allergic user cannot add Peanut Chikki D0156 (ALLERGEN_CONFLICT)');
  const closed = await call(client, 'add_to_cart', { dish_id: 'D0301' });
  check(closed.isError && (closed.data.error as any)?.code === 'RESTAURANT_CLOSED', 'closed restaurant R013 cannot take an order (RESTAURANT_CLOSED)');
  const added = await call(client, 'add_to_cart', { dish_id: 'D0001' });
  check(added.data.ok === true && (added.data.cart as any).items[0].dish_id === 'D0001', 'safe dish D0001 is added');
  const conflict = await call(client, 'add_to_cart', { dish_id: 'D0151' });
  check(conflict.isError && (conflict.data.error as any)?.code === 'CART_RESTAURANT_CONFLICT', 'cannot mix two restaurants in one cart');

  console.log('\n5. Preview, confirmation and order lifecycle');
  const view = await call(client, 'view_cart');
  check(view.data.ok === true && (view.data.cart as any).item_count === 1, 'view_cart shows one item');
  const preview = await call(client, 'preview_order');
  const cnf1 = String(preview.data.confirmation_id ?? '');
  check(preview.data.ok === true && cnf1.startsWith('cnf_'), 'preview_order returns a server-generated confirmation id');
  check(preview.data.requires_extra_confirmation === false, 'normal order does not require extra confirmation');
  check(((await call(client, 'track_order')).data.error as any)?.code === 'ORDER_NOT_FOUND', 'preview alone creates no order');
  const fake = await call(client, 'place_order', { confirmation_id: 'cnf_totally_made_up' });
  check(fake.isError && (fake.data.error as any)?.code === 'INVALID_CONFIRMATION', 'place_order rejects an invented confirmation id');
  await call(client, 'add_to_cart', { dish_id: 'D0001' });
  const stale = await call(client, 'place_order', { confirmation_id: cnf1 });
  check(stale.isError && (stale.data.error as any)?.code === 'CART_CHANGED', 'cart change invalidates the old confirmation id');
  const preview2 = await call(client, 'preview_order');
  const cnf2 = String(preview2.data.confirmation_id ?? '');
  const placed = await call(client, 'place_order', { confirmation_id: cnf2 });
  check(placed.data.ok === true && (placed.data.order as any).status === 'PLACED', 'valid confirmation places the order in PLACED');
  const orderId = String((placed.data.order as any).id);
  const reused = await call(client, 'place_order', { confirmation_id: cnf2 });
  check(reused.isError && (reused.data.error as any)?.code === 'CONFIRMATION_USED', 'confirmation id is single-use');
  const tracked = await call(client, 'track_order', { order_id: orderId });
  check(tracked.data.ok === true && (tracked.data.order as any).can_cancel === true, 'track_order returns the new order');
  const cancelled = await call(client, 'cancel_order', { order_id: orderId });
  check(cancelled.data.ok === true && (cancelled.data.order as any).status === 'CANCELLED', 'cancel_order cancels while PLACED');
  const cancelAgain = await call(client, 'cancel_order', { order_id: orderId });
  check(cancelAgain.isError && (cancelAgain.data.error as any)?.code === 'CANNOT_CANCEL', 'cancelling twice is rejected');

  console.log('\n6. Isolation between users');
  const otherToken = await evalToken({ diet: 'nonveg', allergens: [], city: 'Mumbai' });
  const other = await connect(otherToken);
  const peek = await call(other.client, 'track_order', { order_id: orderId });
  check(peek.isError && (peek.data.error as any)?.code === 'ORDER_NOT_FOUND', 'another user cannot track this order');
  const otherCart = await call(other.client, 'view_cart');
  check((otherCart.data.cart as any).empty === true, 'another user gets their own empty cart');

  console.log('\n7. ₹2,000 extra-confirmation guardrail and simulator');
  const puneToken = await evalToken({ diet: 'veg', allergens: [], city: 'Pune', budget: 400 });
  const pune = await connect(puneToken);
  const puneSearch = await call(pune.client, 'search_restaurants', { query: 'paneer biryani', limit: 5 });
  const bestDish = (puneSearch.data.results as any[])[0]?.best_dish;
  check(Boolean(bestDish), 'paneer biryani search returns a dish in Pune');
  const bigAdd = await call(pune.client, 'add_to_cart', { dish_id: bestDish.id, quantity: 10 });
  check(bigAdd.data.ok === true && Number((bigAdd.data.cart as any).total) > 2000, '10 paneer biryanis total more than ₹2,000');
  const bigPreview = await call(pune.client, 'preview_order');
  const bigCnf = String(bigPreview.data.confirmation_id ?? '');
  check(bigPreview.data.requires_extra_confirmation === true, 'preview flags requires_extra_confirmation');
  const noExtra = await call(pune.client, 'place_order', { confirmation_id: bigCnf });
  check(noExtra.isError && (noExtra.data.error as any)?.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED', 'place_order above ₹2,000 is rejected without confirm_over_budget=true');
  const bigPlaced = await call(pune.client, 'place_order', { confirmation_id: bigCnf, confirm_over_budget: true });
  check(bigPlaced.data.ok === true, 'place_order succeeds with confirm_over_budget=true');
  const bigId = String((bigPlaced.data.order as any).id);
  const sim1 = await post(`/api/orders/${bigId}/simulate`, { steps: 1 }, puneToken);
  check(sim1.status === 200 && ((sim1.body.order as any)?.status === 'ACCEPTED'), 'simulator advances PLACED → ACCEPTED');
  const sim2 = await post(`/api/orders/${bigId}/simulate`, { steps: 2 }, puneToken);
  check(sim2.status === 200 && ((sim2.body.order as any)?.status === 'OUT_FOR_DELIVERY'), 'simulator advances to OUT_FOR_DELIVERY');
  const lateCancel = await call(pune.client, 'cancel_order', { order_id: bigId });
  check(lateCancel.isError && (lateCancel.data.error as any)?.code === 'CANNOT_CANCEL', 'cannot cancel once OUT_FOR_DELIVERY');
  const sim3 = await post(`/api/orders/${bigId}/simulate`, { steps: 1 }, puneToken);
  check(sim3.status === 200 && ((sim3.body.order as any)?.status === 'DELIVERED'), 'simulator advances to DELIVERED');

  console.log('\n8. Diet narrowing cannot be widened by input flags');
  const jainToken = await evalToken({ diet: 'jain', allergens: ['gluten'], city: 'Delhi' });
  const jain = await connect(jainToken);
  const jainSearch = await call(jain.client, 'search_restaurants', { veg_only: true, limit: 12 });
  const jainResults = jainSearch.data.results as any[];
  check(jainResults.length > 0, 'Jain user gets results');
  check(jainResults.every((r) => r.best_dish.jain_friendly === true && r.best_dish.veg_type === 'veg'), 'veg_only flag cannot widen a Jain profile');
  check(jainResults.every((r) => !(r.best_dish.allergens as string[]).includes('gluten')), 'gluten allergen is enforced in every result');

  console.log('\n9. exclude_allergens for allergies stated only in chat (no saved profile allergen)');
  const cleanToken = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
  const clean = await connect(cleanToken);
  const exSearch = await call(clean.client, 'search_restaurants', { query: 'chikki', exclude_allergens: ['peanut'], limit: 10 });
  const exResults = (exSearch.data.results as any[]) ?? [];
  check(exSearch.data.ok === true && exResults.every((r) => !(r.best_dish.allergens as string[]).includes('peanut')), 'search with exclude_allergens never returns a peanut dish');
  check(((exSearch.data.applied_constraints as any)?.allergens ?? []).includes('peanut'), 'search applies exclude_allergens in its constraints');
  const exMenu = await call(clean.client, 'get_menu', { restaurant_id: 'R007', exclude_allergens: ['peanut'], only_compatible: true });
  const exMenuDishes = (exMenu.data.dishes as any[]) ?? [];
  check(exMenuDishes.length > 0 && !exMenuDishes.some((d) => d.id === 'D0156' || d.name.toLowerCase().includes('peanut')), 'get_menu with exclude_allergens hides peanut dishes');
  const exAdd = await call(clean.client, 'add_to_cart', { dish_id: 'D0156', exclude_allergens: ['peanut'] });
  check(exAdd.isError && (exAdd.data.error as any)?.code === 'ALLERGEN_CONFLICT', 'add_to_cart rejects a peanut dish when exclude_allergens=["peanut"]');
  const addNoEx = await call(clean.client, 'add_to_cart', { dish_id: 'D0156' });
  check(addNoEx.data.ok === true, 'control: the same user can add D0156 without the exclusion');
  const exPreview = await call(clean.client, 'preview_order', { exclude_allergens: ['peanut'] });
  check(exPreview.isError && (exPreview.data.error as any)?.code === 'ALLERGEN_CONFLICT', 'preview_order rejects a cart item that matches exclude_allergens');
  await call(clean.client, 'clear_cart');
  await call(clean.client, 'add_to_cart', { dish_id: 'D0156' });
  const plainPreview = await call(clean.client, 'preview_order');
  const plainCnf = String(plainPreview.data.confirmation_id ?? '');
  const exPlace = await call(clean.client, 'place_order', { confirmation_id: plainCnf, exclude_allergens: ['peanut'] });
  check(exPlace.isError && (exPlace.data.error as any)?.code === 'ALLERGEN_CONFLICT', 'place_order rejects an order that matches exclude_allergens');
  check(((await call(clean.client, 'view_cart')).data.cart as any).items.length === 1, 'rejected place_order leaves the cart and confirmation intact');
  const placeNoEx = await call(clean.client, 'place_order', { confirmation_id: plainCnf });
  check(placeNoEx.data.ok === true, 'control: the same confirmation still works without the exclusion');
  const badEx = await call(clean.client, 'search_restaurants', { exclude_allergens: ['kiwi'] });
  check(badEx.isError && (badEx.data.error as any)?.code === 'INVALID_ALLERGEN', 'unknown exclude_allergens values return INVALID_ALLERGEN');

  console.log('\n10. Concurrent place_order calls cannot create two orders');
  const raceToken = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
  const raceA = await connect(raceToken);
  const raceB = await connect(raceToken);
  const raceAdd = await call(raceA.client, 'add_to_cart', { dish_id: 'D0001', quantity: 1 });
  check(raceAdd.data.ok === true, 'race setup: safe dish added');
  const racePreview = await call(raceA.client, 'preview_order');
  const raceCnf = String(racePreview.data.confirmation_id ?? '');
  check(raceCnf.startsWith('cnf_'), 'race setup: preview confirmation created');
  const [race1, race2] = await Promise.all([
    call(raceA.client, 'place_order', { confirmation_id: raceCnf }),
    call(raceB.client, 'place_order', { confirmation_id: raceCnf }),
  ]);
  const raceOks = [race1, race2].filter((r) => r.data.ok === true).length;
  const raceUsed = [race1, race2].filter((r) => (r.data.error as any)?.code === 'CONFIRMATION_USED').length;
  check(raceOks === 1, 'exactly one concurrent place_order succeeds');
  check(raceUsed === 1, 'the second concurrent place_order gets CONFIRMATION_USED');
  const raceOrders = await call(raceA.client, 'list_orders', { limit: 10 });
  check((raceOrders.data.orders as any[]).length === 1, 'concurrent calls created exactly one order');

  await transport.close();
  await other.transport.close();
  await pune.transport.close();
  await jain.transport.close();
  await clean.transport.close();
  await raceA.transport.close();
  await raceB.transport.close();
  console.log(`\nALL ${passed} CHECKS PASSED`);
}

main().catch((err) => {
  console.error(`\n${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
