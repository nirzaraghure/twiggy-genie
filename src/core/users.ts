import crypto from 'node:crypto';
import { config } from '../config.js';
import { dbAll, dbGet, dbRun, dbTransaction, type DishRow, type UserRow } from '../db/index.js';
import { normalizeCity, cityCenter } from './geo.js';
import { normalizeAllergens, normalizeDiet, checkDishForUser, type Diet } from './guardrails.js';
import type { User } from './schemas.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function rowToUser(row: UserRow): User {
  let allergens: string[] = [];
  try {
    allergens = normalizeAllergens(JSON.parse(row.allergens) as string[]);
  } catch {
    allergens = [];
  }
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    city: row.city,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    diet: row.diet,
    allergens,
    budget: row.budget,
    created_at: row.created_at,
  };
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(9).toString('hex')}`;
}

function hashPassword(password: string, salt?: string): { hash: string; salt: string } {
  const s = salt ?? crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, s, 32).toString('hex');
  return { hash, salt: s };
}

function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface CreateUserInput {
  name: string;
  email: string;
  password?: string;
  city?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  diet?: string;
  allergens?: string[];
  budget?: number;
}

export class UserError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function createUser(input: CreateUserInput): Promise<User> {
  const name = (input.name || 'Twiggy User').trim().slice(0, 80) || 'Twiggy User';
  const email = (input.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new UserError('INVALID_EMAIL', 'Please provide a valid email address.', 400);
  const existing = await dbGet<UserRow>('SELECT * FROM users WHERE email = ?', email);
  if (existing) throw new UserError('EMAIL_TAKEN', 'An account with this email already exists. Try logging in.', 409);

  const city = normalizeCity(input.city || 'Bengaluru') || 'Bengaluru';
  const center = cityCenter(city);
  const lat = typeof input.lat === 'number' && Number.isFinite(input.lat) ? input.lat : center ? center.lat : null;
  const lng = typeof input.lng === 'number' && Number.isFinite(input.lng) ? input.lng : center ? center.lng : null;
  const address = (input.address || '').trim() || `${city} (city centre)`;
  const diet: Diet = normalizeDiet(input.diet) ?? 'nonveg';
  const allergens = normalizeAllergens(input.allergens);
  const budget = typeof input.budget === 'number' && Number.isFinite(input.budget) && input.budget > 0 ? input.budget : config.defaultBudget;

  const id = newId('usr');
  const now = new Date().toISOString();
  const pw = input.password ? hashPassword(input.password) : null;
  await dbRun(
    `INSERT INTO users (id, name, email, password_hash, password_salt, city, address, lat, lng, diet, allergens, budget, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    name,
    email,
    pw?.hash ?? null,
    pw?.salt ?? null,
    city,
    address,
    lat,
    lng,
    diet,
    JSON.stringify(allergens),
    budget,
    now,
  );
  return (await getUserById(id))!;
}

export async function getUserById(id: string): Promise<User | null> {
  const row = await dbGet<UserRow>('SELECT * FROM users WHERE id = ?', id);
  return row ? rowToUser(row) : null;
}

export async function getUserByEmail(email: string): Promise<User | null> {
  const row = await dbGet<UserRow>('SELECT * FROM users WHERE lower(email) = lower(?)', email.trim());
  return row ? rowToUser(row) : null;
}

/** Create a bearer token (only its SHA-256 hash is stored). */
export async function issueToken(userId: string, kind: 'session' | 'eval', ttlDays: number | null): Promise<string> {
  const prefix = kind === 'eval' ? 'evt' : 'twg';
  const token = `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
  const now = Date.now();
  const expiresAt = ttlDays == null ? null : now + ttlDays * 24 * 60 * 60 * 1000;
  await dbRun(
    'INSERT INTO tokens (token_hash, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    hashToken(token),
    userId,
    kind,
    new Date(now).toISOString(),
    expiresAt,
  );
  return token;
}

export async function getUserByToken(token: string | undefined | null): Promise<User | null> {
  if (!token) return null;
  const raw = token.trim();
  if (!raw) return null;
  const row = await dbGet<UserRow & { token_kind: string }>(
    `SELECT u.*, t.kind AS token_kind FROM tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND (t.expires_at IS NULL OR t.expires_at > ?)`,
    hashToken(raw),
    Date.now(),
  );
  return row ? rowToUser(row) : null;
}

export async function revokeToken(token: string): Promise<void> {
  await dbRun('DELETE FROM tokens WHERE token_hash = ?', hashToken(token));
}

export async function authenticate(email: string, password: string): Promise<User | null> {
  const row = await dbGet<UserRow>('SELECT * FROM users WHERE lower(email) = lower(?)', email.trim());
  if (!row || !row.password_hash || !row.password_salt) return null;
  if (!verifyPassword(password, row.password_salt, row.password_hash)) return null;
  return rowToUser(row);
}

export async function changePassword(userId: string, newPassword: string): Promise<void> {
  const pw = hashPassword(newPassword);
  await dbRun('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?', pw.hash, pw.salt, userId);
}

export interface ProfilePatch {
  name?: string;
  city?: string;
  address?: string;
  diet?: string;
  allergens?: string[];
  budget?: number;
  lat?: number | null;
  lng?: number | null;
}

/**
 * Update a profile. When diet or allergens change, any cart line that now violates the
 * guardrails is removed immediately (the returned `removed` list explains what happened).
 */
export async function updateProfile(user: User, patch: ProfilePatch): Promise<{ user: User; removed: Array<{ dish_id: string; name: string; reasons: string[] }> }> {
  const next = { ...user };
  if (patch.name !== undefined) next.name = patch.name.trim().slice(0, 80) || user.name;
  if (patch.city !== undefined) {
    const c = normalizeCity(patch.city);
    if (c) {
      if (c !== user.city && patch.lat === undefined && patch.lng === undefined) {
        const center = cityCenter(c);
        next.lat = center ? center.lat : null;
        next.lng = center ? center.lng : null;
      }
      next.city = c;
    }
  }
  if (patch.address !== undefined) next.address = patch.address.trim() || `${next.city} (city centre)`;
  if (patch.diet !== undefined) {
    const d = normalizeDiet(patch.diet);
    if (!d) throw new UserError('INVALID_DIET', 'diet must be one of: veg, jain, eggetarian, nonveg.', 400);
    next.diet = d;
  }
  if (patch.allergens !== undefined) next.allergens = normalizeAllergens(patch.allergens);
  if (patch.budget !== undefined) {
    if (!Number.isFinite(patch.budget) || patch.budget <= 0) throw new UserError('INVALID_BUDGET', 'budget must be a positive number.', 400);
    next.budget = patch.budget;
  }
  if (patch.lat !== undefined) next.lat = patch.lat;
  if (patch.lng !== undefined) next.lng = patch.lng;

  const removed: Array<{ dish_id: string; name: string; reasons: string[] }> = [];
  await dbTransaction(async () => {
    await dbRun(
      `UPDATE users SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens = ?, budget = ? WHERE id = ?`,
      next.name,
      next.city,
      next.address,
      next.lat,
      next.lng,
      next.diet,
      JSON.stringify(next.allergens),
      next.budget,
      user.id,
    );
    // Re-validate the cart against the (possibly changed) diet and allergens.
    const rows = await dbAll<DishRow & { quantity: number; description_raw: string }>(
      `SELECT d.*, c.quantity, r.description_raw FROM cart_items c JOIN dishes d ON d.id = c.dish_id JOIN restaurants r ON r.id = d.restaurant_id WHERE c.user_id = ?`,
      user.id,
    );
    for (const row of rows) {
      let allergens: string[] = [];
      try {
        allergens = JSON.parse(row.allergens) as string[];
      } catch {
        allergens = [];
      }
      const check = checkDishForUser(next, {
        veg_type: row.veg_type,
        jain_friendly: row.jain_friendly === 1,
        allergens,
        allergen_info_known: row.allergen_info_known === 1,
        name: row.name,
        description: row.description_raw,
      });
      if (!check.allowed) {
        await dbRun('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, row.id);
        removed.push({ dish_id: row.id, name: row.name, reasons: check.reasons });
      }
    }
  });
  return { user: (await getUserById(user.id))!, removed };
}

export async function userCount(): Promise<number> {
  return (await dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM users'))?.n ?? 0;
}
