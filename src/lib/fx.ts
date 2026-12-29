import { sql } from "./db.js";
import type { Row } from "./load.js";

/** Курс ЕЦБ на каждый день периода. Если сервис недоступен, остаются уже сохранённые курсы. */
export async function ensureRates(from: string, to: string): Promise<void> {
  const have = await sql<{ n: number | string }>("select count(*) as n from fx_rates where date between $1 and $2", [from, to]);
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  // Курс есть только по рабочим дням: если покрыто больше 60% дней, считаем период загруженным.
  if (Number(have[0].n) >= days * 0.6) return;
  try {
    const response = await fetch(`https://api.frankfurter.app/${from}..${to}?from=USD&to=EUR`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return;
    const body = (await response.json()) as { rates?: Record<string, { EUR?: number }> };
    for (const [date, value] of Object.entries(body.rates ?? {})) {
      if (typeof value.EUR !== "number") continue;
      await sql("insert into fx_rates (date, usd_eur, source) values ($1, $2, 'ecb') on conflict (date) do update set usd_eur = excluded.usd_eur, source = 'ecb'", [date, value.EUR]);
    }
  } catch {
    // сеть недоступна: суммы в EUR останутся пустыми, это покажет проверка
  }
}

/** Переводит долларовые колонки в евро по курсу на дату строки (или ближайшему предыдущему). */
export async function addEur(rows: Row[], fields: [usd: string, eur: string][]): Promise<number> {
  const rates = await sql<{ date: string | Date; usd_eur: string | number }>("select date, usd_eur from fx_rates order by date");
  const list = rates.map((r) => ({ date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10), rate: Number(r.usd_eur) }));
  let missing = 0;
  for (const row of rows) {
    const date = String(row.date);
    let rate: number | null = null;
    for (const item of list) {
      if (item.date > date) break;
      rate = item.rate;
    }
    if (rate === null) missing += 1;
    for (const [usd, eur] of fields) row[eur] = rate === null ? null : Math.round(Number(row[usd] ?? 0) * rate * 100) / 100;
  }
  return missing;
}
