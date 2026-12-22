import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { sanitizeUntrustedText, normalizeAllergens } from '../core/guardrails.js';

let db: DatabaseSync | null = null;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  password_salt TEXT,
  city TEXT NOT NULL DEFAULT 'Bengaluru',
  address TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  diet TEXT NOT NULL DEFAULT 'nonveg' CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens TEXT NOT NULL DEFAULT '[]',
  budget REAL NOT NULL DEFAULT 500,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  cuisine TEXT NOT NULL,
  description_raw TEXT NOT NULL,
  description_safe TEXT NOT NULL,
  injection_detected INTEGER NOT NULL DEFAULT 0,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  rating REAL NOT NULL,
  open_hours TEXT NOT NULL,
  is_open INTEGER NOT NULL,
  price_band INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  veg_type TEXT NOT NULL,
  jain_friendly INTEGER NOT NULL,
  spice_level INTEGER NOT NULL,
  allergens TEXT NOT NULL,
  allergen_info_known INTEGER NOT NULL DEFAULT 1,
  price REAL NOT NULL,
  prep_minutes INTEGER NOT NULL,
  rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL,
  cart_hash TEXT NOT NULL,
  total REAL NOT NULL,
  high_value INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at TEXT,
  order_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_confirmations_user ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  stage_index INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL,
  subtotal REAL NOT NULL,
  total REAL NOT NULL,
  eta_minutes INTEGER NOT NULL,
  delivery_address TEXT NOT NULL,
  placed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  estimated_delivery_at TEXT NOT NULL,
  next_transition_at INTEGER,
  delivered_at TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT,
  confirmation_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  quantity INTEGER NOT NULL,
  veg_type TEXT NOT NULL,
  allergens TEXT NOT NULL,
  prep_minutes INTEGER NOT NULL,
  spice_level INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  at TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id);
`;

export function openDatabase(dbPath: string = config.dbPath): DatabaseSync {
  if (db) return db;
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  const dishColumns = db.prepare('PRAGMA table_info(dishes)').all() as Array<{ name: string }>;
  if (!dishColumns.some((c) => c.name === 'allergen_info_known')) {
    db.exec('ALTER TABLE dishes ADD COLUMN allergen_info_known INTEGER NOT NULL DEFAULT 1');
  }
  seedCatalog(db);
  return db;
}

export function getDb(): DatabaseSync {
  if (!db) throw new Error('Database not opened. Call openDatabase() first.');
  return db;
}

/** Close the database (used by tests). */
export function closeDatabase(): void {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
}

export function dbAll<T>(sql: string, ...params: SQLInputValue[]): T[] {
  return getDb().prepare(sql).all(...params) as unknown as T[];
}

export function dbGet<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return getDb().prepare(sql).get(...params) as unknown as T | undefined;
}

export function dbRun(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
  const res = getDb().prepare(sql).run(...params);
  return { changes: Number(res.changes), lastInsertRowid: Number(res.lastInsertRowid) };
}

/** Run a function inside a SQLite transaction. */
export function dbTransaction<T>(fn: () => T): T {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      d.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Seeding from the Twiggy dataset (data/restaurants.json + data/dishes.json)
// ---------------------------------------------------------------------------

interface RawRestaurant {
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

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens?: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

function readJson<T>(file: string): T {
  const p = path.join(config.datasetDir, file);
  if (!fs.existsSync(p)) throw new Error(`Dataset file missing: ${p}`);
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
}

function seedCatalog(d: DatabaseSync): void {
  const existing = d.prepare('SELECT COUNT(*) AS n FROM restaurants').get() as { n: number } | undefined;
  const dishesCount = d.prepare('SELECT COUNT(*) AS n FROM dishes').get() as { n: number } | undefined;
  if ((existing?.n ?? 0) > 0 && (dishesCount?.n ?? 0) > 0) return;

  const restaurants = readJson<RawRestaurant[]>('restaurants.json');
  const dishes = readJson<RawDish[]>('dishes.json');

  const insR = d.prepare(
    `INSERT OR REPLACE INTO restaurants (id, name, city, cuisine, description_raw, description_safe, injection_detected, lat, lng, rating, open_hours, is_open, price_band)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insD = d.prepare(
    `INSERT OR REPLACE INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, allergen_info_known, price, prep_minutes, rating)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  d.exec('BEGIN IMMEDIATE');
  try {
    for (const r of restaurants) {
      const safe = sanitizeUntrustedText(r.description, `${r.cuisine} favourites in ${r.city}, cooked fresh.`);
      insR.run(
        r.id,
        r.name,
        r.city,
        r.cuisine,
        r.description,
        safe.text,
        safe.injectionDetected ? 1 : 0,
        r.lat,
        r.lng,
        r.rating,
        r.open_hours,
        r.is_open ? 1 : 0,
        r.price_band,
      );
    }
    for (const dish of dishes) {
      const allergenInfoKnown = Array.isArray(dish.allergens);
      insD.run(
        dish.id,
        dish.restaurant_id,
        dish.name,
        dish.veg_type,
        dish.jain_friendly ? 1 : 0,
        dish.spice_level,
        JSON.stringify(normalizeAllergens(dish.allergens)),
        allergenInfoKnown ? 1 : 0,
        dish.price,
        dish.prep_minutes,
        dish.rating,
      );
    }
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

export interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description_raw: string;
  description_safe: string;
  injection_detected: number;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: number;
  price_band: number;
}

export interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: number;
  spice_level: number;
  allergens: string;
  allergen_info_known: number;
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface UserRow {
  id: string;
  name: string;
  email: string;
  password_hash: string | null;
  password_salt: string | null;
  city: string;
  address: string;
  lat: number | null;
  lng: number | null;
  diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
  allergens: string;
  budget: number;
  created_at: string;
}

export interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  status: string;
  stage_index: number;
  item_count: number;
  subtotal: number;
  total: number;
  eta_minutes: number;
  delivery_address: string;
  placed_at: string;
  updated_at: string;
  estimated_delivery_at: string;
  next_transition_at: number | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  confirmation_id: string | null;
}

export interface OrderItemRow {
  id: number;
  order_id: string;
  dish_id: string;
  name: string;
  price: number;
  quantity: number;
  veg_type: 'veg' | 'egg' | 'nonveg';
  allergens: string;
  prep_minutes: number;
  spice_level: number;
}

export interface ConfirmationRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  cart_hash: string;
  total: number;
  high_value: number;
  created_at: string;
  expires_at: number;
  used_at: string | null;
  order_id: string | null;
}
