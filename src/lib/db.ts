import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

// Без DATABASE_URL работаем на встроенной PGlite: так запускаются тесты и локальная разработка.
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

type Runner = { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>; exec?: (text: string) => Promise<unknown> };

let pool: pg.Pool | null = null;
let local: PGlite | null = null;
let ready: Promise<void> | null = null;

function ssl(url: string): pg.PoolConfig["ssl"] {
  if (/localhost|127\.0\.0\.1|sslmode=disable/.test(url)) return undefined;
  if (/railway|rlwy\.net|sslmode=require/.test(url)) return { rejectUnauthorized: false };
  return undefined;
}

function runner(): Runner {
  const url = process.env.DATABASE_URL?.trim() ?? "";
  if (url !== "") {
    pool ??= new pg.Pool({ connectionString: url, max: 5, ssl: ssl(url) });
    return pool as unknown as Runner;
  }
  local ??= new PGlite(process.env.PGLITE_DIR || undefined);
  return local as unknown as Runner;
}

async function migrate(): Promise<void> {
  const db = runner();
  await db.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
  const done = new Set(((await db.query("select name from schema_migrations")).rows as { name: string }[]).map((r) => r.name));
  const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    if (done.has(file)) continue;
    const text = await readFile(path.join(MIGRATIONS, file), "utf8");
    // В файле миграции много команд: PGlite выполняет их через exec, pg принимает одним запросом.
    if (db.exec) await db.exec(text);
    else await db.query(text);
    await db.query("insert into schema_migrations (name) values ($1)", [file]);
  }
}

export async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  ready ??= migrate().catch((error) => {
    ready = null;
    throw error;
  });
  await ready;
  return (await runner().query(text, params)).rows as T[];
}

/** Только для тестов: чистая база на каждый файл тестов. */
export async function resetForTests(): Promise<void> {
  if (local) await local.close();
  local = null;
  ready = null;
}

export async function closeDb(): Promise<void> {
  if (pool) await pool.end();
  if (local) await local.close();
  pool = null;
  local = null;
  ready = null;
}
