import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { AppBindings, Env } from './env';
import {
  coordsForAddress,
  ensureReady,
  firstRow,
  getUserByToken,
  nowMs,
  publicUser,
  updateUserProfile,
  type User,
} from './db';
import { createEvalUser, login, signup } from './auth';
import { getMenu, searchRestaurants, type SearchParams } from './catalog';
import {
  addToCart,
  cancelOrder,
  cartSummary,
  clearCart,
  fail,
  latestOrderWithItems,
  listOrders,
  placeOrder,
  previewOrder,
  serializeOrder,
  trackOrder,
  viewCart,
  type ToolResult,
} from './commerce';
import { executeTool, REQUIRED_TOOL_NAMES, TOOL_DEFINITIONS } from './tools';
import { handleMcpRequest } from './mcp';
import {
  ChatError,
  deleteConversation,
  getConversationMessages,
  listConversations,
  runAgentTurn,
} from './agent';
import type { AgentEvent } from './agent/context';
import { resolveLlmConfig } from './agent/llm';
import {
  ALLERGENS,
  CITIES,
  CUISINES,
  normalizeAllergens,
  normalizeCity,
  normalizeDiet,
  type Allergen,
} from '../shared/core';

type Variables = { user: User; token: string };
type App = { Bindings: Env; Variables: Variables };

const PUBLIC_API = new Set(['/api/health', '/api/auth/signup', '/api/auth/login', '/api/eval/token']);

export const app = new Hono<App>();

app.use('*', async (c, next) => {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID');
  c.header('Access-Control-Expose-Headers', 'Mcp-Session-Id, Content-Type');
  if (c.req.method === 'OPTIONS') return c.body(null, 204);
  await next();
});

app.use('/api/*', async (c, next) => {
  try {
    await ensureReady(c.env.DB);
  } catch (err) {
    console.error('Database init failed', err);
    return c.json({ ok: false, error: { code: 'DATABASE_UNAVAILABLE', message: 'Database could not be initialised.' } }, 500);
  }
  if (PUBLIC_API.has(c.req.path)) return next();
  const token = bearerToken(c.req.header('Authorization'));
  if (!token) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Send Authorization: Bearer <token>.' } }, 401);
  const user = await getUserByToken(c.env.DB, token);
  if (!user) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token.' } }, 401);
  c.set('user', user);
  c.set('token', token);
  await next();
});

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() || null;
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function optionalNumber(value: unknown): number | undefined {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function boolParam(value: unknown): boolean | undefined {
  if (value == null || value === '') return undefined;
  return value === true || value === 'true' || value === '1';
}

function statusForError(code: string | undefined): 400 | 404 | 409 | 422 {
  if (code === 'DISH_NOT_FOUND' || code === 'RESTAURANT_NOT_FOUND' || code === 'ORDER_NOT_FOUND' || code === 'CONVERSATION_NOT_FOUND') return 404;
  if (code === 'CART_RESTAURANT_CONFLICT' || code === 'HIGH_VALUE_CONFIRMATION_REQUIRED' || code === 'CONFIRMATION_USED' || code === 'RESTAURANT_CLOSED' || code === 'CANNOT_CANCEL') return 409;
  return 400;
}

function respondTool(c: { json: (data: unknown, status?: number) => Response }, result: ToolResult) {
  if (result.ok) return c.json(result, 200);
  return c.json(result, statusForError(result.error?.code));
}

// ---------- Public routes ----------

app.get('/api/health', async (c) => {
  const restaurants = await firstRow<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM restaurants`);
  const dishes = await firstRow<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM dishes`);
  const users = await firstRow<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM users`);
  const llm = resolveLlmConfig(c.env);
  return c.json({
    ok: true,
    service: 'twiggy-commerce',
    version: '1.0.0',
    restaurants: Number(restaurants?.n ?? 0),
    dishes: Number(dishes?.n ?? 0),
    users: Number(users?.n ?? 0),
    cities: CITIES,
    cuisines: CUISINES,
    diet_options: ['veg', 'jain', 'eggetarian', 'nonveg'],
    allergens: ALLERGENS,
    mcp_endpoint: '/mcp',
    planner: llm ? 'llm' : 'local',
    llm_model: llm ? llm.model : null,
    tools: REQUIRED_TOOL_NAMES,
    extra_tools: TOOL_DEFINITIONS.map((t) => t.name).filter((n) => !REQUIRED_TOOL_NAMES.includes(n)),
    time: new Date().toISOString(),
  });
});

app.post('/api/auth/signup', async (c) => {
  const body = await readJson(c);
  const result = await signup(c.env.DB, {
    name: body.name as string | undefined,
    email: String(body.email ?? ''),
    password: String(body.password ?? ''),
    city: body.city as string | undefined,
    address: body.address as string | undefined,
    diet: body.diet as string | undefined,
    allergens: body.allergens,
    budget: body.budget as number | undefined,
  });
  if (!result.ok) return c.json({ ok: false, error: { code: result.code, message: result.message } }, result.status as 400 | 409);
  return c.json({ ok: true, token: result.token, user: publicUser(result.user) }, 201);
});

app.post('/api/auth/login', async (c) => {
  const body = await readJson(c);
  const result = await login(c.env.DB, body.email, body.password);
  if (!result.ok) return c.json({ ok: false, error: { code: result.code, message: result.message } }, result.status as 401);
  return c.json({ ok: true, token: result.token, user: publicUser(result.user) });
});

/** Contract endpoint for automated tests: creates a fresh isolated user and returns its MCP bearer token. */
app.post('/api/eval/token', async (c) => {
  const body = await readJson(c);
  const result = await createEvalUser(c.env.DB, body);
  if (!result.ok) return c.json({ error: { code: result.code, message: result.message } }, result.status as 400);
  return c.json({ token: result.token }, 201);
});

// ---------- Profile ----------

app.get('/api/me', (c) => c.json({ ok: true, user: publicUser(c.get('user')) }));

app.patch('/api/me', async (c) => {
  const user = c.get('user');
  const body = await readJson(c);
  try {
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, 80);
      if (!name) return c.json({ ok: false, error: { code: 'INVALID_NAME', message: 'Name cannot be empty.' } }, 400);
      patch.name = name;
    }
    if (body.city !== undefined) patch.city = normalizeCity(body.city, user.city);
    if (body.address !== undefined) {
      const address = String(body.address).trim().slice(0, 240);
      if (!address) return c.json({ ok: false, error: { code: 'INVALID_ADDRESS', message: 'Address cannot be empty.' } }, 400);
      patch.address = address;
    }
    if (body.diet !== undefined) patch.diet = normalizeDiet(body.diet);
    if (body.allergens !== undefined) patch.allergens = normalizeAllergens(body.allergens);
    if (body.budget !== undefined) {
      const n = Number(body.budget);
      if (!Number.isFinite(n) || n < 50 || n > 200000) return c.json({ ok: false, error: { code: 'INVALID_BUDGET', message: 'Budget must be between ₹50 and ₹2,00,000.' } }, 400);
      patch.budget = Math.round(n);
    }
    const nextCity = (patch.city as string | undefined) ?? user.city;
    const nextAddress = (patch.address as string | undefined) ?? user.address;
    if (patch.city !== undefined || patch.address !== undefined) {
      const coords = coordsForAddress(nextCity, nextAddress);
      patch.lat = coords.lat;
      patch.lng = coords.lng;
    }
    const updated = await updateUserProfile(c.env.DB, user, patch as Parameters<typeof updateUserProfile>[2]);
    return c.json({ ok: true, user: publicUser(updated) });
  } catch (err) {
    return c.json({ ok: false, error: { code: 'INVALID_PROFILE', message: err instanceof Error ? err.message : 'Invalid profile.' } }, 400);
  }
});

app.get('/api/me/usual', async (c) => {
  const usual = await latestOrderWithItems(c.env.DB, c.get('user'));
  return c.json({ ok: true, usual });
});

// ---------- Restaurants & menus ----------

app.get('/api/restaurants', async (c) => {
  try {
    const q = c.req.query();
    const params: SearchParams = {
      city: q.city || undefined,
      query: q.query || q.q || undefined,
      cuisine: q.cuisine || undefined,
      restaurant_id: q.restaurant_id || undefined,
      max_price: optionalNumber(q.max_price),
      min_rating: optionalNumber(q.min_rating),
      max_eta_minutes: optionalNumber(q.max_eta_minutes),
      max_delivery_minutes: optionalNumber(q.max_delivery_minutes),
      spice_min: optionalNumber(q.spice_min),
      spice_max: optionalNumber(q.spice_max),
      veg_only: boolParam(q.veg_only),
      jain_only: boolParam(q.jain_only),
      include_closed: boolParam(q.include_closed),
      sort: (q.sort as SearchParams['sort']) || undefined,
      limit: optionalNumber(q.limit),
    };
    const data = await searchRestaurants(c.env.DB, c.get('user'), params);
    return c.json({ ok: true, ...data });
  } catch (err) {
    return c.json({ ok: false, error: { code: 'INVALID_QUERY', message: err instanceof Error ? err.message : 'Invalid query.' } }, 400);
  }
});

app.get('/api/restaurants/:id/menu', async (c) => {
  const q = c.req.query();
  const data = await getMenu(c.env.DB, c.get('user'), c.req.param('id'), {
    only_compatible: boolParam(q.only_compatible),
    max_price: optionalNumber(q.max_price),
    category: q.category || undefined,
  });
  if (!data) return c.json({ ok: false, error: { code: 'RESTAURANT_NOT_FOUND', message: 'Restaurant not found.' } }, 404);
  return c.json({ ok: true, ...data });
});

// ---------- Cart ----------

app.get('/api/cart', async (c) => respondTool(c, await viewCart(c.env.DB, c.get('user'))));

app.post('/api/cart/items', async (c) => {
  const body = await readJson(c);
  const result = await addToCart(c.env.DB, c.get('user'), {
    dish_id: String(body.dish_id ?? ''),
    quantity: optionalNumber(body.quantity),
    set_quantity: Boolean(body.set_quantity),
  });
  return respondTool(c, result);
});

app.patch('/api/cart/items/:dishId', async (c) => {
  const body = await readJson(c);
  const result = await addToCart(c.env.DB, c.get('user'), {
    dish_id: c.req.param('dishId'),
    quantity: optionalNumber(body.quantity) ?? 1,
    set_quantity: true,
  });
  return respondTool(c, result);
});

app.delete('/api/cart/items/:dishId', async (c) => {
  const result = await addToCart(c.env.DB, c.get('user'), {
    dish_id: c.req.param('dishId'),
    quantity: 0,
    set_quantity: true,
  });
  return respondTool(c, result);
});

app.delete('/api/cart', async (c) => respondTool(c, await clearCart(c.env.DB, c.get('user'))));

// ---------- Orders ----------

app.post('/api/orders/preview', async (c) => respondTool(c, await previewOrder(c.env.DB, c.get('user'))));

app.post('/api/orders', async (c) => {
  const body = await readJson(c);
  const result = await placeOrder(c.env.DB, c.env, c.get('user'), {
    confirmation_id: String(body.confirmation_id ?? ''),
    confirm_over_budget: body.confirm_over_budget === true,
  });
  return respondTool(c, result);
});

app.get('/api/orders', async (c) => respondTool(c, await listOrders(c.env.DB, c.env, c.get('user'), optionalNumber(c.req.query('limit')) ?? 10)));

app.get('/api/orders/:id', async (c) => {
  const result = await trackOrder(c.env.DB, c.env, c.get('user'), { order_id: c.req.param('id') });
  return respondTool(c, result);
});

app.post('/api/orders/:id/cancel', async (c) => {
  const body = await readJson(c);
  const result = await cancelOrder(c.env.DB, c.env, c.get('user'), { order_id: c.req.param('id'), reason: body.reason as string | undefined });
  return respondTool(c, result);
});

/**
 * Test/demo helper: move the simulator clock forward by N steps, then return the order.
 * The normal simulator also advances automatically over time (SIM_STEP_SECONDS per stage).
 */
app.post('/api/orders/:id/simulate', async (c) => {
  const user = c.get('user');
  const body = await readJson(c);
  const steps = Math.min(Math.max(Math.trunc(Number(body.steps ?? 1)) || 1, 1), 4);
  const orderId = c.req.param('id');
  const row = await firstRow<{ id: string; placed_at: number }>(c.env.DB, `SELECT id, placed_at FROM orders WHERE id = ? AND user_id = ?`, orderId, user.id);
  if (!row) return c.json(fail('ORDER_NOT_FOUND', `No order ${orderId} belongs to this user.`), 404);
  const stepMs = Math.min(Math.max(Number(c.env.SIM_STEP_SECONDS ?? 15) || 15, 1), 3600) * 1000;
  const newPlacedAt = Number(row.placed_at) - steps * stepMs;
  await c.env.DB.prepare(`UPDATE orders SET placed_at = ? WHERE id = ? AND user_id = ?`).bind(newPlacedAt, orderId, user.id).run();
  const result = await trackOrder(c.env.DB, c.env, user, { order_id: orderId });
  return respondTool(c, result);
});

/** Server-Sent Events stream for live order status; used by the Genie chat to push tracking updates. */
app.get('/api/orders/:id/stream', async (c) => {
  const user = c.get('user');
  const orderId = c.req.param('id');
  const check = await trackOrder(c.env.DB, c.env, user, { order_id: orderId });
  if (!check.ok) return respondTool(c, check);
  return streamSSE(c, async (stream) => {
    let closed = false;
    stream.onAbort(() => { closed = true; });
    let lastKey = '';
    for (let i = 0; i < 45; i++) {
      if (closed) break;
      const result = await trackOrder(c.env.DB, c.env, user, { order_id: orderId });
      if (!result.ok || !result.order) {
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ ok: false, error: result.error }) });
        break;
      }
      const order = result.order as Record<string, unknown>;
      const key = `${order.status}|${order.updated_at}`;
      if (key !== lastKey) {
        lastKey = key;
        await stream.writeSSE({ event: 'status', data: JSON.stringify({ ok: true, order }) });
      }
      if (!order.is_active) break;
      await stream.sleep(2500);
    }
  });
});

// ---------- Chat & conversations ----------

app.get('/api/conversations', async (c) => {
  const conversations = await listConversations(c.env.DB, c.get('user').id);
  return c.json({ ok: true, conversations });
});

app.get('/api/conversations/:id', async (c) => {
  const messages = await getConversationMessages(c.env.DB, c.get('user').id, c.req.param('id'));
  if (!messages) return c.json({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404);
  return c.json({ ok: true, conversation_id: c.req.param('id'), messages });
});

app.delete('/api/conversations/:id', async (c) => {
  const deleted = await deleteConversation(c.env.DB, c.get('user').id, c.req.param('id'));
  if (!deleted) return c.json({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404);
  return c.json({ ok: true });
});

app.post('/api/chat', async (c) => {
  const user = c.get('user');
  const body = await readJson(c);
  const message = String(body.message ?? '');
  const conversationId = body.conversation_id ? String(body.conversation_id) : null;
  return streamSSE(c, async (stream) => {
    const emit = async (event: AgentEvent) => {
      await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
    };
    try {
      await stream.writeSSE({ event: 'start', data: JSON.stringify({ type: 'start', conversation_id: conversationId }) });
      const result = await runAgentTurn({
        db: c.env.DB,
        env: c.env,
        user,
        conversationId,
        userText: message,
        emit,
      });
      await stream.writeSSE({ event: 'done', data: JSON.stringify({ type: 'done', ...result }) });
    } catch (err) {
      const code = err instanceof ChatError ? err.code : 'CHAT_ERROR';
      const msg = err instanceof Error ? err.message : 'The assistant could not complete this request.';
      if (!(err instanceof ChatError)) console.error('Chat error', err);
      await stream.writeSSE({ event: 'error', data: JSON.stringify({ type: 'error', code, message: msg }) });
    }
  });
});

// ---------- MCP ----------

async function mcpHandler(c: any) {
  try {
    await ensureReady(c.env.DB);
  } catch (err) {
    console.error('MCP init failed', err);
    return c.json({ jsonrpc: '2.0', error: { code: -32603, message: 'Database unavailable.' }, id: null }, 500);
  }
  const token = bearerToken(c.req.header('Authorization'));
  if (!token) {
    c.header('WWW-Authenticate', 'Bearer realm="twiggy-mcp"');
    return c.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing bearer token. Create a test token with POST /api/eval/token.' }, id: null }, 401);
  }
  const user = await getUserByToken(c.env.DB, token);
  if (!user) {
    c.header('WWW-Authenticate', 'Bearer realm="twiggy-mcp", error="invalid_token"');
    return c.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Invalid or expired bearer token.' }, id: null }, 401);
  }
  return handleMcpRequest(c.req.raw, c.env.DB, c.env, user);
}

app.all('/mcp', mcpHandler);
app.all('/mcp/', mcpHandler);

app.notFound((c) => c.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Route not found.' } }, 404));

app.onError((err, c) => {
  console.error('Unhandled API error', err);
  return c.json({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' } }, 500);
});

export { executeTool };
