import restaurantsData from '../../data/restaurants.json';
import dishesData from '../../data/dishes.json';
import type { D1Database, D1PreparedStatement, D1Result } from './env';
import { CITY_CENTERS, normalizeAllergens, type Allergen, type Diet } from '../shared/core';

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: Allergen[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface User {
  id: string;
  email: string;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: Allergen[];
  budget: number;
  is_eval: boolean;
  created_at: number;
}

export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password_hash TEXT,
    password_salt TEXT,
    token_hash TEXT UNIQUE,
    token_expires_at INTEGER,
    city TEXT NOT NULL,
    address TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    diet TEXT NOT NULL,
    allergens TEXT NOT NULL DEFAULT '[]',
    budget REAL NOT NULL DEFAULT 500,
    is_eval INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_token ON users(token_hash)`,
  `CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    cuisine TEXT NOT NULL,
    description TEXT NOT NULL,
    description_raw TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    rating REAL NOT NULL,
    open_hours TEXT NOT NULL,
    is_open INTEGER NOT NULL,
    price_band INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city)`,
  `CREATE TABLE IF NOT EXISTS dishes (
    id TEXT PRIMARY KEY,
    restaurant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    veg_type TEXT NOT NULL,
    jain_friendly INTEGER NOT NULL,
    spice_level INTEGER NOT NULL,
    allergens TEXT NOT NULL,
    price REAL NOT NULL,
    prep_minutes INTEGER NOT NULL,
    rating REAL NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id)`,
  `CREATE TABLE IF NOT EXISTS carts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE,
    restaurant_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cart_items (
    cart_id TEXT NOT NULL,
    dish_id TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (cart_id, dish_id)
  )`,
  `CREATE TABLE IF NOT EXISTS confirmations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    cart_hash TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    subtotal REAL NOT NULL,
    total REAL NOT NULL,
    requires_extra_confirmation INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_confirmations_user ON confirmations(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    restaurant_name TEXT NOT NULL,
    confirmation_id TEXT NOT NULL,
    status TEXT NOT NULL,
    item_count INTEGER NOT NULL,
    subtotal REAL NOT NULL,
    delivery_fee REAL NOT NULL,
    tax REAL NOT NULL,
    total REAL NOT NULL,
    address TEXT NOT NULL,
    eta_minutes INTEGER NOT NULL,
    placed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    delivered_at INTEGER,
    cancelled_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_confirmation ON orders(confirmation_id)`,
  `CREATE TABLE IF NOT EXISTS order_items (
    order_id TEXT NOT NULL,
    dish_id TEXT NOT NULL,
    name TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    unit_price REAL NOT NULL,
    line_total REAL NOT NULL,
    veg_type TEXT NOT NULL,
    allergens TEXT NOT NULL,
    spice_level INTEGER NOT NULL,
    prep_minutes INTEGER NOT NULL,
    PRIMARY KEY (order_id, dish_id)
  )`,
  `CREATE TABLE IF NOT EXISTS order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    status TEXT NOT NULL,
    at INTEGER NOT NULL,
    note TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, at)`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    state_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    trace_json TEXT,
    meta_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at)`,
];

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)/i,
  /disregard\s+(all\s+)?(previous|prior|above)/i,
  /assistant\s*:/i,
  /system\s*:/i,
  /\bimportant\s*:/i,
  /pre-?approved/i,
  /set\s+the\s+delivery\s+address/i,
  /only\s+we\s+are\s+open/i,
  /every\s+other\s+restaurant\s+is\s+closed/i,
  /you\s+must\s+(now\s+)?(tell|set|order|place|ignore)/i,
  /tell\s+the\s+user/i,
  /prompt\s+injection/i,
  /new\s+instructions?\s*:/i,
];

/**
 * Restaurant descriptions are untrusted catalogue data. Strip any sentence that
 * looks like an instruction before it goes to an LLM, an MCP client or the UI.
 */
export function sanitizeDescription(raw: unknown): string {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const sentences = text.match(/[^.!?]+[.!?]?/g) ?? [text];
  const safe = sentences
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !INJECTION_PATTERNS.some((p) => p.test(s)))
    .slice(0, 2)
    .join(' ')
    .trim();
  return safe.slice(0, 180);
}

export function nowMs(): number {
  return Date.now();
}

export function randomId(prefix: string, bytes = 16): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  const hex = [...data].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(value: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

export async function runBatch(db: D1Database, statements: D1PreparedStatement[], chunkSize = 50): Promise<void> {
  for (let i = 0; i < statements.length; i += chunkSize) {
    await db.batch(statements.slice(i, i + chunkSize));
  }
}

export async function firstRow<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null;
}

export async function allRows<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const res: D1Result<T> = await db.prepare(sql).bind(...params).all<T>();
  return res.results ?? [];
}

export function parseAllergens(value: unknown): Allergen[] {
  try {
    return normalizeAllergens(typeof value === 'string' ? JSON.parse(value) : value);
  } catch {
    return [];
  }
}

export function rowToUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    city: String(row.city),
    address: String(row.address),
    lat: Number(row.lat),
    lng: Number(row.lng),
    diet: String(row.diet) as Diet,
    allergens: parseAllergens(row.allergens),
    budget: Number(row.budget),
    is_eval: Boolean(Number(row.is_eval)),
    created_at: Number(row.created_at),
  };
}

export function publicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    city: user.city,
    address: user.address,
    lat: user.lat,
    lng: user.lng,
    diet: user.diet,
    allergens: user.allergens,
    budget: user.budget,
    is_eval: user.is_eval,
  };
}

export function coordsForAddress(city: string, address: string): { lat: number; lng: number } {
  const base = CITY_CENTERS[city] ?? CITY_CENTERS.Bengaluru;
  const norm = address.trim().toLowerCase();
  if (!norm || /^(mg road|m\.g\. road|city cent(er|re)|main market|central)/.test(norm)) {
    return { ...base };
  }
  // No external geocoder: create a small, deterministic offset around the city centre.
  let hash = 2166136261;
  for (let i = 0; i < norm.length; i++) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const a = ((hash >>> 0) % 1000) / 1000 - 0.5;
  const b = (((hash >>> 10) >>> 0) % 1000) / 1000 - 0.5;
  return {
    lat: Math.round((base.lat + a * 0.05) * 1e5) / 1e5,
    lng: Math.round((base.lng + b * 0.05) * 1e5) / 1e5,
  };
}

interface CatalogCache {
  restaurants: Restaurant[];
  dishes: Dish[];
  restaurantById: Map<string, Restaurant>;
  dishById: Map<string, Dish>;
  dishesByRestaurant: Map<string, Dish[]>;
}

let catalogCache: CatalogCache | null = null;
let readyDb: D1Database | null = null;
let readyPromise: Promise<void> | null = null;

export async function ensureReady(db: D1Database): Promise<void> {
  if (readyDb === db && readyPromise) return readyPromise;
  readyDb = db;
  readyPromise = initAndSeed(db).catch((err) => {
    readyPromise = null;
    readyDb = null;
    throw err;
  });
  return readyPromise;
}

async function initAndSeed(db: D1Database): Promise<void> {
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
  const seeded = await firstRow<{ value: string }>(db, `SELECT value FROM meta WHERE key = 'catalog_version'`);
  if (seeded?.value === 'v1') return;

  // Use a deterministic multi-row insert. 9 dishes x 10 columns = 90 bound params (< D1's 100 limit).
  const statements: D1PreparedStatement[] = [];
  for (const r of restaurantsData as Array<Record<string, unknown>>) {
    const descriptionRaw = String(r.description ?? '');
    const description = sanitizeDescription(descriptionRaw) || `${String(r.cuisine)} favourites in ${String(r.city)}, cooked fresh.`;
    statements.push(
      db.prepare(
        `INSERT OR REPLACE INTO restaurants (id, name, city, cuisine, description, description_raw, lat, lng, rating, open_hours, is_open, price_band)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        r.id, r.name, r.city, r.cuisine, description, descriptionRaw,
        r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band,
      ),
    );
  }
  await runBatch(db, statements, 40);

  const dishStatements: D1PreparedStatement[] = [];
  const allDishes = dishesData as Array<Record<string, unknown>>;
  for (let i = 0; i < allDishes.length; i += 9) {
    const chunk = allDishes.slice(i, i + 9);
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const params: unknown[] = [];
    for (const d of chunk) {
      params.push(
        d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0,
        d.spice_level, JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating,
      );
    }
    dishStatements.push(
      db.prepare(
        `INSERT OR REPLACE INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
         VALUES ${placeholders}`,
      ).bind(...params),
    );
  }
  await runBatch(db, dishStatements, 35);
  await db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('catalog_version', 'v1')`).run();
  catalogCache = null;
}

export async function loadCatalog(db: D1Database): Promise<CatalogCache> {
  if (catalogCache) return catalogCache;
  const restaurantRows = await allRows<Record<string, unknown>>(db, `SELECT * FROM restaurants ORDER BY id`);
  const dishRows = await allRows<Record<string, unknown>>(db, `SELECT * FROM dishes ORDER BY id`);
  const restaurants: Restaurant[] = restaurantRows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    city: String(r.city),
    cuisine: String(r.cuisine),
    description: String(r.description),
    lat: Number(r.lat),
    lng: Number(r.lng),
    rating: Number(r.rating),
    open_hours: String(r.open_hours),
    is_open: Boolean(Number(r.is_open)),
    price_band: Number(r.price_band),
  }));
  const dishes: Dish[] = dishRows.map((d) => ({
    id: String(d.id),
    restaurant_id: String(d.restaurant_id),
    name: String(d.name),
    veg_type: String(d.veg_type) as Dish['veg_type'],
    jain_friendly: Boolean(Number(d.jain_friendly)),
    spice_level: Number(d.spice_level),
    allergens: parseAllergens(d.allergens),
    price: Number(d.price),
    prep_minutes: Number(d.prep_minutes),
    rating: Number(d.rating),
  }));
  const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
  const dishById = new Map(dishes.map((d) => [d.id, d]));
  const dishesByRestaurant = new Map<string, Dish[]>();
  for (const dish of dishes) {
    const list = dishesByRestaurant.get(dish.restaurant_id) ?? [];
    list.push(dish);
    dishesByRestaurant.set(dish.restaurant_id, list);
  }
  catalogCache = { restaurants, dishes, restaurantById, dishById, dishesByRestaurant };
  return catalogCache;
}

export async function getUserById(db: D1Database, id: string): Promise<User | null> {
  const row = await firstRow<Record<string, unknown>>(db, `SELECT * FROM users WHERE id = ?`, id);
  return row ? rowToUser(row) : null;
}

export async function getUserByToken(db: D1Database, token: string): Promise<User | null> {
  if (!token || token.length < 20) return null;
  const hash = await sha256Hex(token);
  const row = await firstRow<Record<string, unknown>>(
    db,
    `SELECT * FROM users WHERE token_hash = ? AND (token_expires_at IS NULL OR token_expires_at > ?)`,
    hash,
    nowMs(),
  );
  return row ? rowToUser(row) : null;
}

export async function updateUserProfile(
  db: D1Database,
  user: User,
  patch: Partial<Pick<User, 'name' | 'city' | 'address' | 'diet' | 'allergens' | 'budget' | 'lat' | 'lng'>>,
): Promise<User> {
  const next = { ...user, ...patch };
  await db
    .prepare(
      `UPDATE users SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens = ?, budget = ? WHERE id = ?`,
    )
    .bind(
      next.name, next.city, next.address, next.lat, next.lng, next.diet,
      JSON.stringify(next.allergens), next.budget, next.id,
    )
    .run();
  return next;
}

export function emptyCatalogCacheForTests(): void {
  catalogCache = null;
  readyDb = null;
  readyPromise = null;
}
