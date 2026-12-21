import type { D1Database } from './env';
import {
  coordsForAddress,
  firstRow,
  nowMs,
  randomId,
  rowToUser,
  sha256Hex,
  toHex,
  type User,
} from './db';
import { normalizeAllergens, normalizeCity, normalizeDiet } from '../shared/core';

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PBKDF2_ITERATIONS = 100_000;

async function pbkdf2(password: string, saltHex: string): Promise<string> {
  const enc = new TextEncoder();
  const salt = new Uint8Array(saltHex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return toHex(bits);
}

export async function hashPassword(password: string): Promise<{ hash: string; salt: string }> {
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const salt = [...saltBytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const hash = await pbkdf2(password, salt);
  return { hash, salt };
}

export async function verifyPassword(password: string, hash: string, salt: string): Promise<boolean> {
  const candidate = await pbkdf2(password, salt);
  if (candidate.length !== hash.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}

async function issueToken(db: D1Database, userId: string): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = `tw_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  const hash = await sha256Hex(token);
  await db
    .prepare(`UPDATE users SET token_hash = ?, token_expires_at = ? WHERE id = ?`)
    .bind(hash, nowMs() + TOKEN_TTL_MS, userId)
    .run();
  return token;
}

export interface SignupInput {
  name?: string;
  email: string;
  password: string;
  city?: string;
  address?: string;
  diet?: string;
  allergens?: unknown;
  budget?: number;
}

export type AuthResult =
  | { ok: true; token: string; user: User }
  | { ok: false; status: number; code: string; message: string };

function validEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function cleanBudget(value: unknown, fallback = 500): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), 50), 200_000);
}

export async function signup(db: D1Database, input: SignupInput): Promise<AuthResult> {
  const email = String(input.email ?? '').trim().toLowerCase();
  const password = String(input.password ?? '');
  if (!validEmail(email)) return { ok: false, status: 400, code: 'INVALID_EMAIL', message: 'Enter a valid email address.' };
  if (password.length < 8) return { ok: false, status: 400, code: 'WEAK_PASSWORD', message: 'Password must be at least 8 characters.' };
  let city: string;
  let diet;
  let allergens;
  try {
    city = normalizeCity(input.city, 'Bengaluru');
    diet = normalizeDiet(input.diet ?? 'veg');
    allergens = normalizeAllergens(input.allergens ?? []);
  } catch (err) {
    return { ok: false, status: 400, code: 'INVALID_PROFILE', message: err instanceof Error ? err.message : 'Invalid profile.' };
  }
  const existing = await firstRow<{ id: string }>(db, `SELECT id FROM users WHERE email = ?`, email);
  if (existing) return { ok: false, status: 409, code: 'EMAIL_EXISTS', message: 'An account with this email already exists.' };

  const name = String(input.name ?? '').trim().slice(0, 80) || email.split('@')[0];
  const address = String(input.address ?? '').trim().slice(0, 240) || `MG Road, ${city}`;
  const coords = coordsForAddress(city, address);
  const { hash, salt } = await hashPassword(password);
  const id = randomId('usr');
  const now = nowMs();
  try {
    await db
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, password_salt, token_hash, token_expires_at, city, address, lat, lng, diet, allergens, budget, is_eval, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .bind(id, email, name, hash, salt, city, address, coords.lat, coords.lng, diet, JSON.stringify(allergens), cleanBudget(input.budget), now)
      .run();
  } catch (err) {
    if (String(err).includes('UNIQUE')) return { ok: false, status: 409, code: 'EMAIL_EXISTS', message: 'An account with this email already exists.' };
    throw err;
  }
  const token = await issueToken(db, id);
  const row = await firstRow<Record<string, unknown>>(db, `SELECT * FROM users WHERE id = ?`, id);
  return { ok: true, token, user: rowToUser(row!) };
}

export async function login(db: D1Database, emailInput: unknown, passwordInput: unknown): Promise<AuthResult> {
  const email = String(emailInput ?? '').trim().toLowerCase();
  const password = String(passwordInput ?? '');
  const row = await firstRow<Record<string, unknown>>(db, `SELECT * FROM users WHERE email = ?`, email);
  if (!row || !row.password_hash || !row.password_salt) {
    return { ok: false, status: 401, code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' };
  }
  const valid = await verifyPassword(password, String(row.password_hash), String(row.password_salt));
  if (!valid) return { ok: false, status: 401, code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' };
  const token = await issueToken(db, String(row.id));
  return { ok: true, token, user: rowToUser(row) };
}

/** Creates a fresh, isolated user for automated tests and the demo. Returns a bearer token. */
export async function createEvalUser(db: D1Database, profile: Record<string, unknown>): Promise<AuthResult> {
  let city: string;
  let diet;
  let allergens;
  try {
    city = normalizeCity(profile.city, 'Bengaluru');
    diet = normalizeDiet(profile.diet ?? 'veg');
    allergens = normalizeAllergens(profile.allergens ?? []);
  } catch (err) {
    return { ok: false, status: 400, code: 'INVALID_PROFILE', message: err instanceof Error ? err.message : 'Invalid profile.' };
  }
  const address = String(profile.address ?? '').trim().slice(0, 240) || `MG Road, ${city}`;
  const coords = coordsForAddress(city, address);
  const id = randomId('usr');
  const email = `eval-${id.slice(4, 16)}@eval.twiggy.local`;
  const name = String(profile.name ?? 'Eval Guest').trim().slice(0, 80) || 'Eval Guest';
  const now = nowMs();
  await db
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, password_salt, token_hash, token_expires_at, city, address, lat, lng, diet, allergens, budget, is_eval, created_at)
       VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .bind(id, email, name, city, address, coords.lat, coords.lng, diet, JSON.stringify(allergens), cleanBudget(profile.budget), now)
    .run();
  const token = await issueToken(db, id);
  const row = await firstRow<Record<string, unknown>>(db, `SELECT * FROM users WHERE id = ?`, id);
  return { ok: true, token, user: rowToUser(row!) };
}
