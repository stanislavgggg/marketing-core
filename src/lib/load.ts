import { sql } from "./db.js";

export type Row = Record<string, string | number | null> & { row_key: string };

export type LoadSpec = {
  sourceId: string;
  table: string;
  /** Колонка с датой факта: по ней определяется окно, внутри которого исчезнувшие строки удаляются. */
  dateColumn: string | null;
  /** Колонки, изменение которых записывается в журнал изменений. */
  tracked: string[];
  /** Источник всегда читается целиком: строки, которых в нём больше нет, удаляются и без окна дат. */
  full?: boolean;
};

export type LoadResult = { read: number; inserted: number; changed: number; removed: number };

const IDENT = /^[a-z_][a-z0-9_]*$/;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`недопустимое имя: ${name}`);
  return name;
}

function same(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || a === "") return b === null || b === undefined || b === "";
  if (b === null || b === undefined || b === "") return false;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return Math.abs(na - nb) < 0.005;
  return String(a) === String(b);
}

function dateOnly(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/**
 * Записывает строки источника в таблицу фактов и сравнивает с тем, что уже лежит.
 * Новые строки добавляются, изменённые обновляются с записью «было — стало»,
 * строки из окна дат, которых в источнике больше нет, удаляются и тоже попадают в журнал.
 */
export async function loadRows(spec: LoadSpec, runId: number, rows: Row[], window: { from: string; to: string } | null): Promise<LoadResult> {
  const table = ident(spec.table);
  const result: LoadResult = { read: rows.length, inserted: 0, changed: 0, removed: 0 };
  const seen = new Set<string>();
  const dateCol = spec.dateColumn ? ident(spec.dateColumn) : null;

  const existing = new Map<string, Record<string, unknown>>();
  const where = window && dateCol ? `where ${dateCol} between $1 and $2` : "";
  const params = window && dateCol ? [window.from, window.to] : [];
  for (const row of await sql<Record<string, unknown>>(`select * from ${table} ${where}`, params)) {
    existing.set(String(row.row_key), row);
  }

  // Новые строки копим и вставляем пачками: построчная вставка десятков тысяч строк идёт минутами.
  const fresh: Row[] = [];
  const flush = async () => {
    for (let offset = 0; offset < fresh.length; offset += 200) {
      const chunk = fresh.slice(offset, offset + 200);
      const columns = Object.keys(chunk[0]).map(ident);
      const params: unknown[] = [];
      const values = chunk.map((row) => `(${columns.map((c) => `$${params.push(row[c] ?? null)}`).join(", ")})`);
      await sql(`insert into ${table} (${columns.join(", ")}) values ${values.join(", ")}`, params);
    }
    result.inserted += fresh.length;
    fresh.length = 0;
  };
  const shape = rows.length > 0 ? Object.keys(rows[0]).join(",") : "";

  for (const row of rows) {
    if (seen.has(row.row_key)) throw new Error(`повтор ключа ${row.row_key} в ${table}: коннектор должен отдавать уникальные ключи`);
    seen.add(row.row_key);
    if (Object.keys(row).join(",") !== shape) throw new Error(`строка ${row.row_key} в ${table} отличается набором колонок от первой`);
    const columns = Object.keys(row).map(ident);
    // Строку, которой нет среди прочитанных, ищем в базе отдельно, только если её дата вне окна.
    const rowDate = dateCol ? dateOnly(row[dateCol]) : null;
    const outside = window !== null && (rowDate === null || rowDate < window.from || rowDate > window.to);
    const old = existing.get(row.row_key) ?? (outside ? (await sql<Record<string, unknown>>(`select * from ${table} where row_key = $1`, [row.row_key]))[0] : undefined);
    if (!old) {
      fresh.push(row);
      continue;
    }
    const diffs = spec.tracked.filter((field) => field in row && !same(old[field], row[field]));
    if (diffs.length === 0) continue;
    const sets = columns.filter((c) => c !== "row_key").map((c, i) => `${c} = $${i + 2}`);
    await sql(`update ${table} set ${sets.join(", ")}, loaded_at = now() where row_key = $1`, [row.row_key, ...columns.filter((c) => c !== "row_key").map((c) => row[c])]);
    for (const field of diffs) {
      await sql(
        "insert into change_log (run_id, source_id, table_name, row_key, fact_date, field, old_value, new_value) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [runId, spec.sourceId, table, row.row_key, dateCol ? dateOnly(row[dateCol] ?? old[dateCol]) : null, field, old[field] === null ? null : String(old[field]), row[field] === null ? null : String(row[field])],
      );
    }
    result.changed += 1;
  }
  await flush();

  // Строка была в окне и пропала из источника: её удалили или исправили ключевые поля.
  if ((window && dateCol) || spec.full) {
    for (const [key, old] of existing) {
      if (seen.has(key)) continue;
      await sql(`delete from ${table} where row_key = $1`, [key]);
      await sql(
        "insert into change_log (run_id, source_id, table_name, row_key, fact_date, field, old_value, new_value) values ($1, $2, $3, $4, $5, '(строка)', 'была', null)",
        [runId, spec.sourceId, table, key, dateCol ? dateOnly(old[dateCol]) : null],
      );
      result.removed += 1;
    }
  }
  return result;
}

export async function startRun(sourceId: string): Promise<number> {
  const rows = await sql<{ id: number | string }>("insert into sync_runs (source_id) values ($1) returning id", [sourceId]);
  return Number(rows[0].id);
}

export async function finishRun(runId: number, ok: boolean, result: Partial<LoadResult>, message: string): Promise<void> {
  await sql(
    "update sync_runs set finished_at = now(), ok = $2, rows_read = $3, rows_inserted = $4, rows_changed = $5, rows_removed = $6, message = $7 where id = $1",
    [runId, ok, result.read ?? 0, result.inserted ?? 0, result.changed ?? 0, result.removed ?? 0, message.slice(0, 2000)],
  );
}
