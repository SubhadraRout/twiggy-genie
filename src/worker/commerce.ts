import type { D1Database, D1PreparedStatement, Env } from './env';
import {
  allRows,
  firstRow,
  loadCatalog,
  nowMs,
  randomId,
  sha256Hex,
  type Dish,
  type Restaurant,
  type User,
} from './db';
import { checkDishSafety } from './catalog';
import {
  CONFIRMATION_TTL_SECONDS,
  DELIVERY_SPEED_KMH,
  HIGH_VALUE_LIMIT,
  MAX_ITEM_QTY,
  ORDER_STATUSES,
  priceCart,
  travelMinutes,
  haversineKm,
  roundKm,
} from '../shared/core';

export interface ToolError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}
export interface ToolResult {
  ok: boolean;
  error?: ToolError;
  [key: string]: unknown;
}

export function fail(code: string, message: string, details?: Record<string, unknown>): ToolResult {
  return { ok: false, error: { code, message, ...(details ? { details } : {}) } };
}

interface CartRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  created_at: number;
  updated_at: number;
}
interface CartItemRow {
  cart_id: string;
  dish_id: string;
  quantity: number;
  added_at: number;
}
interface ConfirmationRow {
  id: string;
  user_id: string;
  cart_hash: string;
  restaurant_id: string;
  subtotal: number;
  total: number;
  requires_extra_confirmation: number;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
}
export interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  confirmation_id: string;
  status: string;
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  address: string;
  eta_minutes: number;
  placed_at: number;
  updated_at: number;
  delivered_at: number | null;
  cancelled_at: number | null;
}

export interface PricedCartItem {
  dish: Dish;
  quantity: number;
  line_total: number;
  eta_minutes: number;
}

export async function getCartRow(db: D1Database, userId: string): Promise<CartRow | null> {
  return firstRow<CartRow>(db, `SELECT * FROM carts WHERE user_id = ?`, userId);
}

export async function getCartItemRows(db: D1Database, cartId: string): Promise<CartItemRow[]> {
  return allRows<CartItemRow>(db, `SELECT * FROM cart_items WHERE cart_id = ? ORDER BY added_at, dish_id`, cartId);
}

export async function getPricedItems(db: D1Database, user: User, cart: CartRow | null): Promise<PricedCartItem[]> {
  if (!cart) return [];
  const catalog = await loadCatalog(db);
  const restaurant = catalog.restaurantById.get(cart.restaurant_id);
  if (!restaurant) return [];
  const origin = { lat: user.lat, lng: user.lng };
  const travel = restaurant.city === user.city
    ? travelMinutes(haversineKm(origin, { lat: restaurant.lat, lng: restaurant.lng }))
    : travelMinutes(haversineKm(origin, { lat: restaurant.lat, lng: restaurant.lng }));
  const rows = await getCartItemRows(db, cart.id);
  const items: PricedCartItem[] = [];
  for (const row of rows) {
    const dish = catalog.dishById.get(row.dish_id);
    if (!dish) continue;
    items.push({
      dish,
      quantity: row.quantity,
      line_total: dish.price * row.quantity,
      eta_minutes: dish.prep_minutes + travel,
    });
  }
  return items;
}

export async function cartSummary(db: D1Database, user: User) {
  const cart = await getCartRow(db, user.id);
  const catalog = await loadCatalog(db);
  const priced = await getPricedItems(db, user, cart);
  const restaurant = cart ? catalog.restaurantById.get(cart.restaurant_id) ?? null : null;
  const breakdown = priceCart(priced.map((p) => ({ price: p.dish.price, quantity: p.quantity })));

  if (!cart || priced.length === 0 || !restaurant) {
    return {
      empty: true,
      cart_id: null as string | null,
      restaurant: null as null | Record<string, unknown>,
      items: [] as Array<Record<string, unknown>>,
      item_count: 0,
      subtotal: 0,
      delivery_fee: 0,
      tax: 0,
      total: 0,
      currency: 'INR',
      budget: user.budget,
      over_budget: false,
      high_value_threshold: HIGH_VALUE_LIMIT,
      requires_extra_confirmation: false,
      can_order: false,
      city_ok: true,
    };
  }

  const items = priced.map(({ dish, quantity, line_total, eta_minutes }) => ({
    dish_id: dish.id,
    name: dish.name,
    quantity,
    unit_price: dish.price,
    line_total,
    veg_type: dish.veg_type,
    jain_friendly: dish.jain_friendly,
    spice_level: dish.spice_level,
    allergens: dish.allergens,
    prep_minutes: dish.prep_minutes,
    eta_minutes,
  }));
  const itemCount = items.reduce((s, i) => s + i.quantity, 0);
  const requiresExtra = breakdown.total > HIGH_VALUE_LIMIT;
  const cityOk = restaurant.city === user.city;
  return {
    empty: false,
    cart_id: cart.id,
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      is_open: restaurant.is_open,
      open_hours: restaurant.open_hours,
    },
    items,
    item_count: itemCount,
    subtotal: breakdown.subtotal,
    delivery_fee: breakdown.delivery_fee,
    tax: breakdown.tax,
    total: breakdown.total,
    currency: 'INR',
    budget: user.budget,
    over_budget: breakdown.total > user.budget,
    high_value_threshold: HIGH_VALUE_LIMIT,
    requires_extra_confirmation: requiresExtra,
    can_order: restaurant.is_open && cityOk,
    city_ok: cityOk,
    delivery_estimate_minutes: Math.max(...priced.map((p) => p.eta_minutes)),
  };
}

export async function computeCartHash(
  restaurantId: string,
  items: Array<{ dish_id: string; quantity: number; unit_price: number }>,
  total: number,
): Promise<string> {
  const parts = items
    .map((i) => `${i.dish_id}:${i.quantity}:${i.unit_price}`)
    .sort()
    .join('|');
  return sha256Hex(`v1|${restaurantId}|${parts}|${total}`);
}

/** Remove every open preview confirmation for one user. Used by cart edits and by new chat restrictions. */
export async function invalidateConfirmationsForUser(db: D1Database, userId: string): Promise<void> {
  await db.prepare(`DELETE FROM confirmations WHERE user_id = ? AND consumed_at IS NULL`).bind(userId).run();
}

/**
 * Remove cart items that are no longer safe after a new chat restriction (allergy or narrower diet).
 * Returns the removed items so the agent can tell the user exactly what changed.
 */
export async function removeUnsafeCartItems(
  db: D1Database,
  user: User,
): Promise<{ removed: Array<{ dish_id: string; name: string; allergens: string[]; reasons: string[] }> }> {
  const cart = await getCartRow(db, user.id);
  if (!cart) return { removed: [] };
  const catalog = await loadCatalog(db);
  const rows = await getCartItemRows(db, cart.id);
  const removed: Array<{ dish_id: string; name: string; allergens: string[]; reasons: string[] }> = [];
  for (const row of rows) {
    const dish = catalog.dishById.get(row.dish_id);
    if (!dish) continue;
    const safety = checkDishSafety(user, dish);
    if (!safety.compatible) {
      removed.push({ dish_id: dish.id, name: dish.name, allergens: dish.allergens, reasons: safety.reasons });
    }
  }
  if (removed.length > 0) {
    for (const item of removed) {
      await db.prepare(`DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?`).bind(cart.id, item.dish_id).run();
    }
    const remaining = await getCartItemRows(db, cart.id);
    if (remaining.length === 0) {
      await db.prepare(`DELETE FROM carts WHERE id = ?`).bind(cart.id).run();
    } else {
      await db.prepare(`UPDATE carts SET updated_at = ? WHERE id = ?`).bind(nowMs(), cart.id).run();
    }
  }
  return { removed };
}

function cartEnvelope(summary: Awaited<ReturnType<typeof cartSummary>>): Record<string, unknown> {
  return { cart: summary, ...summary };
}

export async function viewCart(db: D1Database, user: User): Promise<ToolResult> {
  const summary = await cartSummary(db, user);
  return { ok: true, ...cartEnvelope(summary) };
}

export interface AddToCartInput {
  dish_id: string;
  quantity?: number;
  set_quantity?: boolean;
}

export async function addToCart(db: D1Database, user: User, input: AddToCartInput): Promise<ToolResult> {
  const dishId = String(input.dish_id ?? '').trim();
  const quantity = Math.trunc(Number(input.quantity ?? 1));
  const setQuantity = Boolean(input.set_quantity);
  const catalog = await loadCatalog(db);
  const dish = catalog.dishById.get(dishId);
  if (!dish) return fail('DISH_NOT_FOUND', `No dish exists with id ${dishId}. Use search_restaurants or get_menu to find valid dish ids.`);
  const restaurant = catalog.restaurantById.get(dish.restaurant_id);
  if (!restaurant) return fail('RESTAURANT_NOT_FOUND', `Restaurant ${dish.restaurant_id} was not found.`);

  if (!Number.isFinite(quantity) || quantity < 0 || quantity > MAX_ITEM_QTY) {
    return fail('INVALID_QUANTITY', `quantity must be between 0 and ${MAX_ITEM_QTY}. Use 0 with set_quantity=true to remove an item.`);
  }

  const existingCart = await getCartRow(db, user.id);

  if (quantity === 0) {
    if (!existingCart) return fail('ITEM_NOT_IN_CART', 'Your cart is empty.');
    if (existingCart.restaurant_id !== dish.restaurant_id) {
      return fail('ITEM_NOT_IN_CART', `${dish.name} is not in your cart.`);
    }
    const existingItem = await getCartItemRows(db, existingCart.id);
    if (!existingItem.some((i) => i.dish_id === dishId)) {
      return fail('ITEM_NOT_IN_CART', `${dish.name} is not in your cart.`);
    }
    await db.prepare(`DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?`).bind(existingCart.id, dishId).run();
    const remaining = await getCartItemRows(db, existingCart.id);
    if (remaining.length === 0) {
      await db.prepare(`DELETE FROM carts WHERE id = ?`).bind(existingCart.id).run();
    } else {
      await db.prepare(`UPDATE carts SET updated_at = ? WHERE id = ?`).bind(nowMs(), existingCart.id).run();
    }
    const summary = await cartSummary(db, user);
    return { ok: true, removed: { dish_id: dish.id, name: dish.name }, ...cartEnvelope(summary) };
  }

  if (restaurant.city !== user.city) {
    return fail(
      'CITY_MISMATCH',
      `${restaurant.name} is in ${restaurant.city}, but your delivery city is ${user.city}. Twiggy only delivers within the same city.`,
    );
  }
  if (!restaurant.is_open) {
    return fail('RESTAURANT_CLOSED', `${restaurant.name} is currently closed and cannot take orders.`);
  }
  const safety = checkDishSafety(user, dish);
  if (!safety.compatible) {
    return fail(
      safety.code ?? 'DIET_CONFLICT',
      `Cannot add ${dish.name}: ${safety.reasons.join('; ')}.`,
      {
        dish_id: dish.id,
        dish_name: dish.name,
        allergens: dish.allergens,
        veg_type: dish.veg_type,
        jain_friendly: dish.jain_friendly,
        reasons: safety.reasons,
      },
    );
  }
  if (existingCart && existingCart.restaurant_id !== dish.restaurant_id) {
    const currentRestaurant = catalog.restaurantById.get(existingCart.restaurant_id);
    return fail(
      'CART_RESTAURANT_CONFLICT',
      `Your cart already has items from ${currentRestaurant?.name ?? existingCart.restaurant_id}. Clear the cart first to start an order from ${restaurant.name}.`,
      { cart_restaurant_id: existingCart.restaurant_id, requested_restaurant_id: restaurant.id },
    );
  }

  const now = nowMs();
  let cart = existingCart;
  if (!cart) {
    cart = { id: randomId('cart'), user_id: user.id, restaurant_id: restaurant.id, created_at: now, updated_at: now };
    await db
      .prepare(`INSERT INTO carts (id, user_id, restaurant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(cart.id, cart.user_id, cart.restaurant_id, cart.created_at, cart.updated_at)
      .run();
  }
  const itemRows = await getCartItemRows(db, cart.id);
  const existingQty = itemRows.find((i) => i.dish_id === dishId)?.quantity ?? 0;
  const newQty = setQuantity ? quantity : existingQty + quantity;
  if (newQty > MAX_ITEM_QTY) {
    return fail('INVALID_QUANTITY', `You can order at most ${MAX_ITEM_QTY} of one dish.`);
  }
  await db
    .prepare(
      `INSERT INTO cart_items (cart_id, dish_id, quantity, added_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(cart_id, dish_id) DO UPDATE SET quantity = excluded.quantity, added_at = excluded.added_at`,
    )
    .bind(cart.id, dishId, newQty, now)
    .run();
  await db.prepare(`UPDATE carts SET updated_at = ? WHERE id = ?`).bind(now, cart.id).run();

  const summary = await cartSummary(db, user);
  const warnings: string[] = [];
  if (summary.over_budget) {
    warnings.push(`Cart total is above your default budget of ₹${user.budget}.`);
  }
  if (summary.requires_extra_confirmation) {
    warnings.push(`Cart total is above ₹${HIGH_VALUE_LIMIT}; explicit extra confirmation is required before placing the order.`);
  }
  return {
    ok: true,
    added: {
      dish_id: dish.id,
      name: dish.name,
      quantity: newQty,
      unit_price: dish.price,
      line_total: dish.price * newQty,
      allergens: dish.allergens,
      veg_type: dish.veg_type,
      spice_level: dish.spice_level,
    },
    warnings,
    ...cartEnvelope(summary),
  };
}

export async function clearCart(db: D1Database, user: User): Promise<ToolResult> {
  const cart = await getCartRow(db, user.id);
  if (cart) {
    await db.batch([
      db.prepare(`DELETE FROM cart_items WHERE cart_id = ?`).bind(cart.id),
      db.prepare(`DELETE FROM carts WHERE id = ?`).bind(cart.id),
    ]);
  }
  await invalidateConfirmationsForUser(db, user.id);
  const summary = await cartSummary(db, user);
  return { ok: true, cleared: true, ...cartEnvelope(summary) };
}

export async function previewOrder(db: D1Database, user: User): Promise<ToolResult> {
  const summary = await cartSummary(db, user);
  if (summary.empty) return fail('EMPTY_CART', 'Your cart is empty. Add a dish before previewing an order.');
  if (!summary.city_ok) {
    return fail('CITY_MISMATCH', 'This restaurant is outside your delivery city.');
  }
  if (!summary.can_order) {
    return fail('RESTAURANT_CLOSED', `${summary.restaurant?.name ?? 'This restaurant'} is currently closed and cannot take orders.`);
  }
  const priced = await getPricedItems(db, user, await getCartRow(db, user.id));
  for (const p of priced) {
    const safety = checkDishSafety(user, p.dish);
    if (!safety.compatible) {
      return fail(safety.code ?? 'DIET_CONFLICT', `${p.dish.name} is no longer safe for your profile: ${safety.reasons.join('; ')}. Remove it before ordering.`);
    }
  }
  const previewRestaurant = summary.restaurant;
  if (!previewRestaurant) return fail('EMPTY_CART', 'Your cart is empty. Add a dish before previewing an order.');
  const hash = await computeCartHash(
    String(previewRestaurant.id),
    summary.items.map((i) => ({ dish_id: String(i.dish_id), quantity: Number(i.quantity), unit_price: Number(i.unit_price) })),
    summary.total,
  );
  const now = nowMs();
  const expiresAt = now + CONFIRMATION_TTL_SECONDS * 1000;
  const confirmationId = randomId('cnf', 18);
  await invalidateConfirmationsForUser(db, user.id);
  await db
    .prepare(
      `INSERT INTO confirmations (id, user_id, cart_hash, restaurant_id, subtotal, total, requires_extra_confirmation, expires_at, consumed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(
      confirmationId, user.id, hash, previewRestaurant.id, summary.subtotal, summary.total,
      summary.requires_extra_confirmation ? 1 : 0, expiresAt, now,
    )
    .run();

  const warning = summary.requires_extra_confirmation
    ? `This order total is ₹${summary.total}, which is above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm the higher amount explicitly before placing it.`
    : null;

  return {
    ok: true,
    confirmation_id: confirmationId,
    expires_at: new Date(expiresAt).toISOString(),
    expires_in_seconds: CONFIRMATION_TTL_SECONDS,
    requires_extra_confirmation: summary.requires_extra_confirmation,
    warning,
    high_value_threshold: HIGH_VALUE_LIMIT,
    next_step: summary.requires_extra_confirmation
      ? 'Show this preview and the above-₹2,000 warning to the user. Only after they explicitly confirm the higher amount, call place_order with this confirmation_id and confirm_over_budget=true.'
      : 'Show this preview to the user and wait for an explicit yes. Then call place_order with this confirmation_id.',
    ...cartEnvelope(summary),
  };
}

function statusRank(status: string): number {
  return (ORDER_STATUSES as readonly string[]).indexOf(status);
}

function simStepMs(env?: Env): number {
  const parsed = Number(env?.SIM_STEP_SECONDS ?? 15);
  const seconds = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 3600) : 15;
  return seconds * 1000;
}

const STAGE_NOTES: Record<string, string> = {
  ACCEPTED: 'Restaurant accepted your order.',
  PREPARING: 'Kitchen is preparing your food.',
  OUT_FOR_DELIVERY: 'Rider picked up your order and is on the way.',
  DELIVERED: 'Order delivered. Enjoy your meal!',
};

export async function getOrderRow(db: D1Database, userId: string, orderId: string): Promise<OrderRow | null> {
  return firstRow<OrderRow>(db, `SELECT * FROM orders WHERE id = ? AND user_id = ?`, orderId, userId);
}

/** Time-based simulator: advances PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED. */
export async function advanceOrder(db: D1Database, env: Env | undefined, row: OrderRow): Promise<OrderRow> {
  if (row.status === 'CANCELLED' || row.status === 'DELIVERED') return row;
  const stepMs = simStepMs(env);
  const now = nowMs();
  const currentRank = Math.max(0, statusRank(row.status));
  const targetRank = Math.min(4, Math.floor(Math.max(0, now - row.placed_at) / stepMs));
  if (targetRank <= currentRank) {
    if (row.status === 'PLACED' && currentRank === 0) {
      // still PLACED
    }
    return row;
  }
  const newStatus = ORDER_STATUSES[targetRank];
  const statements: D1PreparedStatement[] = [];
  for (let rank = currentRank + 1; rank <= targetRank; rank++) {
    const stage = ORDER_STATUSES[rank];
    statements.push(
      db.prepare(`INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)`).bind(
        row.id, stage, row.placed_at + rank * stepMs, STAGE_NOTES[stage] ?? stage,
      ),
    );
  }
  statements.push(
    db.prepare(`UPDATE orders SET status = ?, updated_at = ?, delivered_at = ? WHERE id = ? AND status = ?`).bind(
      newStatus, now, targetRank === 4 ? now : null, row.id, row.status,
    ),
  );
  await db.batch(statements);
  return { ...row, status: newStatus, updated_at: now, delivered_at: targetRank === 4 ? now : row.delivered_at };
}

export async function serializeOrder(db: D1Database, env: Env | undefined, row: OrderRow) {
  const items = await allRows<Record<string, unknown>>(db, `SELECT * FROM order_items WHERE order_id = ? ORDER BY name`, row.id);
  const events = await allRows<{ status: string; at: number; note: string }>(
    db, `SELECT status, at, note FROM order_events WHERE order_id = ? ORDER BY at, id`, row.id,
  );
  const stepMs = simStepMs(env);
  const rank = statusRank(row.status);
  const active = row.status !== 'DELIVERED' && row.status !== 'CANCELLED';
  const terminalAt = row.cancelled_at ?? row.delivered_at;
  const history = events.map((e) => ({
    status: e.status,
    at: new Date(Number(e.at)).toISOString(),
    note: e.note,
  }));
  if (row.status === 'CANCELLED') {
    history.push({
      status: 'CANCELLED',
      at: new Date(Number(row.cancelled_at ?? row.updated_at)).toISOString(),
      note: 'Order cancelled.',
    });
  }
  // Ensure the current status is always visible even if a legacy row has no event.
  if (!history.some((h) => h.status === row.status) && row.status !== 'CANCELLED') {
    history.push({ status: row.status, at: new Date(Number(row.updated_at)).toISOString(), note: STAGE_NOTES[row.status] ?? row.status });
  }
  return {
    id: row.id,
    user_id: row.user_id,
    restaurant: { id: row.restaurant_id, name: row.restaurant_name },
    confirmation_id: row.confirmation_id,
    status: row.status,
    item_count: Number(row.item_count),
    items: items.map((i) => ({
      dish_id: String(i.dish_id),
      name: String(i.name),
      quantity: Number(i.quantity),
      unit_price: Number(i.unit_price),
      line_total: Number(i.line_total),
      veg_type: String(i.veg_type),
      allergens: JSON.parse(String(i.allergens ?? '[]')),
      spice_level: Number(i.spice_level),
      prep_minutes: Number(i.prep_minutes),
    })),
    subtotal: Number(row.subtotal),
    delivery_fee: Number(row.delivery_fee),
    tax: Number(row.tax),
    total: Number(row.total),
    address: row.address,
    eta_minutes: Number(row.eta_minutes),
    placed_at: new Date(Number(row.placed_at)).toISOString(),
    updated_at: new Date(Number(row.updated_at)).toISOString(),
    estimated_delivery_at: new Date(Number(row.placed_at) + Number(row.eta_minutes) * 60_000).toISOString(),
    delivered_at: row.delivered_at ? new Date(Number(row.delivered_at)).toISOString() : null,
    cancelled_at: row.cancelled_at ? new Date(Number(row.cancelled_at)).toISOString() : null,
    terminal_at: terminalAt ? new Date(Number(terminalAt)).toISOString() : null,
    can_cancel: active && rank >= 0 && rank <= 2,
    is_active: active,
    next_update_in_seconds: active ? Math.max(0, Math.ceil((Number(row.placed_at) + (rank + 1) * stepMs - nowMs()) / 1000)) : null,
    status_history: history,
  };
}

export async function placeOrder(
  db: D1Database,
  env: Env | undefined,
  user: User,
  input: { confirmation_id: string; confirm_over_budget?: boolean },
): Promise<ToolResult> {
  const confirmationId = String(input.confirmation_id ?? '').trim();
  if (!confirmationId) {
    return fail('INVALID_CONFIRMATION', 'place_order requires a confirmation_id returned by preview_order.');
  }
  const confirmation = await firstRow<ConfirmationRow>(
    db, `SELECT * FROM confirmations WHERE id = ? AND user_id = ?`, confirmationId, user.id,
  );
  if (!confirmation) {
    return fail('INVALID_CONFIRMATION', 'No valid preview confirmation was found for this user. Call preview_order first and show it to the user.');
  }
  if (confirmation.consumed_at != null) {
    return fail('CONFIRMATION_USED', 'This confirmation id was already used. Create a new preview before placing another order.');
  }
  const now = nowMs();
  if (Number(confirmation.expires_at) <= now) {
    return fail('CONFIRMATION_EXPIRED', 'This confirmation id has expired. Call preview_order again.');
  }

  const cart = await getCartRow(db, user.id);
  const summary = await cartSummary(db, user);
  if (!cart || summary.empty) {
    // A concurrent place_order may have just consumed this confirmation and deleted the cart.
    const latest = await firstRow<{ consumed_at: number | null }>(
      db, `SELECT consumed_at FROM confirmations WHERE id = ? AND user_id = ?`, confirmationId, user.id,
    );
    if (latest?.consumed_at != null) {
      return fail('CONFIRMATION_USED', 'This confirmation id was already used. Create a new preview before placing another order.');
    }
    return fail('CART_CHANGED', 'The cart is empty or changed since the preview. Call preview_order again.');
  }

  const previewRestaurant = summary.restaurant;
  if (!previewRestaurant) return fail('CART_CHANGED', 'The cart is empty or changed since the preview. Call preview_order again.');
  const hash = await computeCartHash(
    String(previewRestaurant.id),
    summary.items.map((i) => ({ dish_id: String(i.dish_id), quantity: Number(i.quantity), unit_price: Number(i.unit_price) })),
    summary.total,
  );
  if (hash !== confirmation.cart_hash) {
    return fail('CART_CHANGED', 'The cart changed after this preview. Call preview_order again and reconfirm with the user.');
  }
  if (!summary.city_ok) return fail('CITY_MISMATCH', 'This restaurant is outside your delivery city.');
  if (!summary.can_order) {
    return fail('RESTAURANT_CLOSED', `${summary.restaurant?.name ?? 'This restaurant'} is currently closed and cannot take orders.`);
  }
  const priced = await getPricedItems(db, user, cart);
  for (const p of priced) {
    const safety = checkDishSafety(user, p.dish);
    if (!safety.compatible) {
      return fail(safety.code ?? 'DIET_CONFLICT', `${p.dish.name} is not safe for your profile: ${safety.reasons.join('; ')}.`);
    }
  }
  if (summary.requires_extra_confirmation && input.confirm_over_budget !== true) {
    return fail(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `This order total is ₹${summary.total}, above ₹${HIGH_VALUE_LIMIT}. The user must explicitly confirm the higher amount. Call place_order again with confirm_over_budget=true only after that confirmation.`,
      { total: summary.total, high_value_threshold: HIGH_VALUE_LIMIT, confirmation_id: confirmationId, confirmation_still_valid: true },
    );
  }

  const catalog = await loadCatalog(db);
  const restaurant = catalog.restaurantById.get(cart.restaurant_id) as Restaurant | undefined;
  if (!restaurant) return fail('RESTAURANT_NOT_FOUND', 'Restaurant not found.');
  const eta = Math.max(...priced.map((p) => p.eta_minutes));

  // Atomically consume the confirmation before creating the order. Two concurrent
  // place_order calls with the same id can both pass the read checks above, but only
  // one UPDATE can change consumed_at from NULL. The UNIQUE index on orders.confirmation_id
  // is a second guard against duplicate orders.
  const claim = await db
    .prepare(`UPDATE confirmations SET consumed_at = ? WHERE id = ? AND user_id = ? AND consumed_at IS NULL AND expires_at > ?`)
    .bind(now, confirmationId, user.id, now)
    .run();
  if (Number(claim.meta?.changes ?? 0) !== 1) {
    return fail('CONFIRMATION_USED', 'This confirmation id was already used or is no longer valid. Create a new preview before placing another order.');
  }
  const orderId = `TW-${Date.now().toString(36).toUpperCase().slice(-5)}${randomId('', 2).replace('_', '').toUpperCase()}`
    .replace('TW-', 'TW-')
    .slice(0, 12);
  const statements: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO orders (id, user_id, restaurant_id, restaurant_name, confirmation_id, status, item_count, subtotal, delivery_fee, tax, total, address, eta_minutes, placed_at, updated_at, delivered_at, cancelled_at)
       VALUES (?, ?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).bind(
      orderId, user.id, restaurant.id, restaurant.name, confirmationId, summary.item_count, summary.subtotal,
      summary.delivery_fee, summary.tax, summary.total, user.address, eta, now, now,
    ),
    ...priced.map((p) =>
      db.prepare(
        `INSERT INTO order_items (order_id, dish_id, name, quantity, unit_price, line_total, veg_type, allergens, spice_level, prep_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        orderId, p.dish.id, p.dish.name, p.quantity, p.dish.price, p.line_total, p.dish.veg_type,
        JSON.stringify(p.dish.allergens), p.dish.spice_level, p.dish.prep_minutes,
      ),
    ),
    db.prepare(`INSERT INTO order_events (order_id, status, at, note) VALUES (?, 'PLACED', ?, ?)`).bind(
      orderId, now, 'Order placed. Waiting for the restaurant to accept.',
    ),
    db.prepare(`DELETE FROM cart_items WHERE cart_id = ?`).bind(cart.id),
    db.prepare(`DELETE FROM carts WHERE id = ?`).bind(cart.id),
  ];
  try {
    await db.batch(statements);
  } catch (err) {
    // If the order was not created, release the claim so the client can retry safely.
    const existing = await firstRow<{ id: string }>(db, `SELECT id FROM orders WHERE confirmation_id = ?`, confirmationId);
    if (!existing) {
      await db
        .prepare(`UPDATE confirmations SET consumed_at = NULL WHERE id = ? AND user_id = ? AND consumed_at = ?`)
        .bind(confirmationId, user.id, now)
        .run()
        .catch(() => undefined);
    }
    throw err;
  }
  const row = await getOrderRow(db, user.id, orderId);
  if (!row) return fail('ORDER_NOT_FOUND', 'Order could not be loaded after creation.');
  const order = await serializeOrder(db, env, row);
  const empty = await cartSummary(db, user);
  return {
    ok: true,
    order,
    message: `Order ${orderId} placed at ${restaurant.name}. Estimated delivery in ${eta} minutes.`,
    cart: empty,
    ...empty,
  };
}

export async function trackOrder(
  db: D1Database,
  env: Env | undefined,
  user: User,
  input: { order_id?: string },
): Promise<ToolResult> {
  const requested = input.order_id?.trim();
  let row: OrderRow | null = null;
  if (requested) {
    row = await getOrderRow(db, user.id, requested);
    if (!row) return fail('ORDER_NOT_FOUND', `No order ${requested} belongs to this user.`);
  } else {
    row =
      (await firstRow<OrderRow>(
        db,
        `SELECT * FROM orders WHERE user_id = ? AND status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY placed_at DESC LIMIT 1`,
        user.id,
      )) ??
      (await firstRow<OrderRow>(db, `SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1`, user.id));
    if (!row) return fail('ORDER_NOT_FOUND', 'This user has no orders yet.');
  }
  const advanced = await advanceOrder(db, env, row);
  const order = await serializeOrder(db, env, advanced);
  return { ok: true, order };
}

export async function cancelOrder(
  db: D1Database,
  env: Env | undefined,
  user: User,
  input: { order_id?: string; reason?: string },
): Promise<ToolResult> {
  const requested = input.order_id?.trim();
  let row: OrderRow | null = null;
  if (requested) {
    row = await getOrderRow(db, user.id, requested);
    if (!row) return fail('ORDER_NOT_FOUND', `No order ${requested} belongs to this user.`);
  } else {
    row = await firstRow<OrderRow>(
      db,
      `SELECT * FROM orders WHERE user_id = ? AND status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY placed_at DESC LIMIT 1`,
      user.id,
    );
    if (!row) return fail('ORDER_NOT_FOUND', 'No active order to cancel.');
  }
  row = await advanceOrder(db, env, row);
  if (row.status === 'CANCELLED') return fail('CANNOT_CANCEL', 'This order is already cancelled.');
  if (row.status === 'DELIVERED') return fail('CANNOT_CANCEL', 'This order was already delivered.');
  if (row.status === 'OUT_FOR_DELIVERY') {
    return fail('CANNOT_CANCEL', 'The rider is already out for delivery, so this order can no longer be cancelled.');
  }
  const now = nowMs();
  const reason = String(input.reason ?? 'Cancelled by user.').slice(0, 200);
  await db.batch([
    db.prepare(`UPDATE orders SET status = 'CANCELLED', cancelled_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`).bind(now, now, row.id, user.id),
    db.prepare(`INSERT INTO order_events (order_id, status, at, note) VALUES (?, 'CANCELLED', ?, ?)`).bind(row.id, now, reason),
  ]);
  const updated = await getOrderRow(db, user.id, row.id);
  const order = await serializeOrder(db, env, updated ?? row);
  return { ok: true, order, message: `Order ${row.id} cancelled.` };
}

export async function listOrders(db: D1Database, env: Env | undefined, user: User, limit = 10): Promise<ToolResult> {
  const rows = await allRows<OrderRow>(db, `SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?`, user.id, Math.min(Math.max(limit, 1), 30));
  const orders = [];
  for (const row of rows) {
    const advanced = await advanceOrder(db, env, row);
    orders.push(await serializeOrder(db, env, advanced));
  }
  return { ok: true, orders, count: orders.length };
}

export async function latestOrderWithItems(db: D1Database, user: User) {
  const row = await firstRow<OrderRow>(db, `SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1`, user.id);
  if (!row) return null;
  const items = await allRows<{ dish_id: string; name: string; quantity: number }>(
    db, `SELECT dish_id, name, quantity FROM order_items WHERE order_id = ? ORDER BY name`, row.id,
  );
  return {
    id: row.id,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    placed_at: new Date(Number(row.placed_at)).toISOString(),
    items: items.map((i) => ({ dish_id: i.dish_id, name: i.name, quantity: Number(i.quantity) })),
  };
}
