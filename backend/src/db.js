import pg from "pg";

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.warn("[db] DATABASE_URL is not set; database calls will fail.");
}

export const pool = new Pool({
  connectionString,
  // Railway/managed Postgres usually need SSL; allow self-signed.
  ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false },
});

export async function query(text, params) {
  return pool.query(text, params);
}

/** Create the generic document store + users tables if absent. */
export async function initSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS records (
      entity        TEXT NOT NULL,
      id            TEXT NOT NULL,
      data          JSONB NOT NULL,
      created_date  TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_date  TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (entity, id)
    );
  `);
  await query(`CREATE INDEX IF NOT EXISTS records_entity_idx ON records (entity);`);
  await query(`CREATE INDEX IF NOT EXISTS records_data_gin ON records USING gin (data);`);

  // Platform users (the SDK's User entity / auth.me). Business users are also
  // mirrored here so auth.login works for existing BusinessUserCredential logins.
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id                   TEXT PRIMARY KEY,
      email                TEXT UNIQUE NOT NULL,
      full_name            TEXT,
      password_hash        TEXT,
      role                 TEXT DEFAULT 'user',
      custom_role          TEXT,
      is_active            BOOLEAN DEFAULT true,
      must_change_password BOOLEAN DEFAULT false,
      reset_token          TEXT,
      reset_token_expiry   TIMESTAMPTZ,
      last_login           TIMESTAMPTZ,
      created_date         TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_date         TIMESTAMPTZ NOT NULL DEFAULT now(),
      extra                JSONB NOT NULL DEFAULT '{}'::jsonb
    );
  `);
}

// Base44-style object id: 24 hex chars, time-prefixed like a Mongo ObjectId.
export function newId() {
  const ts = Math.floor(Date.now() / 1000).toString(16).padStart(8, "0");
  let rest = "";
  for (let i = 0; i < 16; i++) rest += Math.floor(Math.random() * 16).toString(16);
  return ts + rest;
}
