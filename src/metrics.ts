import { sql } from "./lib/db.js";

type Query = { source: string; ready?: string; /** Таблица и условие, по которым видно, за какие даты у источника есть данные. */ cover?: string; /** Запрос, который возвращает предупреждение (колонка w) или пусто. $1 и $2 — период. */ warn?: string; sql: Partial<Record<string, string>> };

/**
 * Как каждая метрика считается в каждом источнике. $1 и $2 — границы периода включительно.
 * Запрос возвращает одно число в колонке v; деньги в EUR.
 */
const QUERIES: Record<string, Query> = {
  keitaro: { source: "keitaro", cover: "keitaro_facts_daily", sql: { clicks: "select sum(clicks) as v from keitaro_facts_daily where date between $1 and $2" } },
  // Только кампании, которые под тем же названием есть в Daily за этот же период.
  keitaro_mb: {
    source: "keitaro",
    cover: "keitaro_facts_daily",
    sql: { regs: "select sum(k.regs) as v from keitaro_facts_daily k where k.date between $1 and $2 and lower(k.campaign) in (select lower(campaign) from mb_facts_daily where date between $1 and $2)" },
  },
  mb_daily: {
    source: "mb_daily",
    cover: "mb_facts_daily",
    sql: {
      regs: "select sum(regs) as v from mb_facts_daily where date between $1 and $2",
      ftd: "select sum(ftd) as v from mb_facts_daily where date between $1 and $2",
      revenue: "select sum(revenue_eur) as v from mb_facts_daily where date between $1 and $2",
    },
  },
  mb_tables: {
    source: "mb_daily",
    cover: "mb_facts_daily",
    sql: { spend: "select (select coalesce(sum(cost_eur), 0) from mb_facts_daily where date between $1 and $2) + (select coalesce(sum(cost_eur), 0) from spend_model_daily where date between $1 and $2) as v" },
  },
  community_daily: {
    source: "community_daily",
    cover: "community_facts_daily",
    sql: {
      spend: "select sum(spend_eur) as v from community_facts_daily where date between $1 and $2",
      regs: "select sum(regs) as v from community_facts_daily where date between $1 and $2",
      ftd: "select sum(ftd) as v from community_facts_daily where date between $1 and $2",
      revenue: "select sum(revenue_eur) as v from community_facts_daily where date between $1 and $2",
      subscribers_change: "select sum(delta_subs) as v from community_facts_daily where date between $1 and $2",
    },
  },
  // Voonix общий на всю компанию. К комьюнити относится группа сайтов «Community»: COM и MAIL (рассылки).
  voonix_community: {
    source: "voonix",
    cover: "voonix_facts_daily where site_group = 'Community'",
    sql: {
      regs: "select sum(regs) as v from voonix_facts_daily where date between $1 and $2 and site_group = 'Community'",
      ftd: "select sum(ftd) as v from voonix_facts_daily where date between $1 and $2 and site_group = 'Community'",
      revenue: "select sum(revenue_eur) as v from voonix_facts_daily where date between $1 and $2 and site_group = 'Community'",
    },
  },
  // Та часть Voonix, которую повторяет таблица комьюнити: без рассылок.
  voonix_com: {
    source: "voonix",
    cover: "voonix_facts_daily where site_group = 'Community'",
    sql: {
      regs: "select sum(regs) as v from voonix_facts_daily where date between $1 and $2 and site_group = 'Community' and site = 'COM'",
      ftd: "select sum(ftd) as v from voonix_facts_daily where date between $1 and $2 and site_group = 'Community' and site = 'COM'",
      revenue: "select sum(revenue_eur) as v from voonix_facts_daily where date between $1 and $2 and site_group = 'Community' and site = 'COM'",
    },
  },
  community_spend: {
    source: "community_daily",
    cover: "community_facts_daily",
    // Расход в таблицу комьюнити вносят вручную и с опозданием: нули за период при ненулевом расходе раньше — это незаполненная колонка, а не бесплатный трафик.
    warn: "select case when (select coalesce(sum(spend_eur), 0) from community_facts_daily where date between $1 and $2) = 0 and (select coalesce(sum(spend_eur), 0) from community_facts_daily where date < $1 and date >= $1::date - 92) > 0 then 'В таблице комьюнити расход за этот период не заполнен (стоят нули, хотя в предыдущие месяцы расход был). В сумме только счета Mailchimp; расход на рекламу каналов в неё не входит.' end as w",
    sql: { spend: "select (select coalesce(sum(spend_eur), 0) from community_facts_daily where date between $1 and $2) + (select coalesce(sum(amount_eur), 0) from service_invoices where scope like 'community%' and date between $1 and $2) as v" },
  },
  tg_joins: { source: "tg_joins", cover: "tg_joins_daily", sql: { subscribers_change: "select sum(joins) - sum(left_count) as v from tg_joins_daily where date between $1 and $2" } },
};

type Rule = { metric: string; branch: string; master: string; check_with: string | null; compare_as: string | null; tolerance_pct: string | number; tolerance_abs: string | number; status: string; note: string };

async function value(queryName: string, metric: string, from: string, to: string): Promise<number | null> {
  const text = QUERIES[queryName]?.sql[metric];
  if (!text) return null;
  const row = (await sql<{ v: string | number | null }>(text, [from, to]))[0];
  return row?.v === null || row?.v === undefined ? null : Math.round(Number(row.v) * 100) / 100;
}

export type Coverage = { from: string; to: string; covers_period: boolean };

/** За какие даты у источника вообще есть строки. Период вопроса может выходить за эти границы. */
async function coverage(queryName: string, from: string, to: string, today: string): Promise<Coverage | null> {
  const cover = QUERIES[queryName]?.cover;
  if (!cover) return null;
  const row = (await sql<{ lo: unknown; hi: unknown }>(`select min(date) as lo, max(date) as hi from ${cover}`))[0];
  if (!row?.lo || !row?.hi) return null;
  const day = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
  const lo = day(row.lo);
  const hi = day(row.hi);
  // Конец периода в будущем — не пробел в данных: сравниваем с сегодняшним днём, с запасом в четыре дня на опоздание источника.
  const need = to < today ? to : new Date(Date.parse(today) - 4 * 86_400_000).toISOString().slice(0, 10);
  return { from: lo, to: hi, covers_period: lo <= from && hi >= need };
}

/** Есть ли у источника хоть одна успешная загрузка: без неё сверять не с чем. */
async function loaded(queryName: string): Promise<boolean> {
  const source = QUERIES[queryName]?.source;
  if (!source) return false;
  const ready = QUERIES[queryName].ready;
  if (ready && (await sql(ready)).length === 0) return false;
  return (await sql("select 1 from sync_runs where source_id = $1 and ok limit 1", [source])).length > 0;
}

export type MetricAnswer = {
  metric: string;
  branch: string;
  period: { from: string; to: string };
  value: number | null;
  source: string;
  /** Даты, за которые у главного источника есть данные. Если covers_period ложно, цифра — только за часть периода. */
  coverage: Coverage | null;
  /** То, что нужно сказать вместе с цифрой: она неполная или посчитана не из всего, из чего должна. */
  warnings: string[];
  rule_status: string;
  check: { source: string; value: number | null; compared_with: { source: string; value: number | null } | null; difference: number | null; verdict: "сходится" | "расходится" | "источник для сверки не загружен" | "период покрыт не полностью, сверка невозможна" } | null;
  note: string;
};

export async function metricValue(rule: Rule, from: string, to: string, today = new Date().toISOString().slice(0, 10)): Promise<MetricAnswer> {
  const main = await value(rule.master, rule.metric, from, to);
  const mainCover = await coverage(rule.master, from, to, today);
  const warnText = QUERIES[rule.master]?.warn ? (await sql<{ w: string | null }>(QUERIES[rule.master].warn as string, [from, to]))[0]?.w : null;
  const warnings = warnText ? [warnText] : [];
  let check: MetricAnswer["check"] = null;
  if (rule.check_with) {
    // Если источник сверки покрывает только часть ветки, сравниваем его с той же частью главного источника.
    const side = rule.compare_as ?? rule.master;
    if (!(await loaded(rule.check_with)) || !(await loaded(side))) {
      check = { source: rule.check_with, value: null, compared_with: null, difference: null, verdict: "источник для сверки не загружен" };
    } else if ([await coverage(side, from, to, today), await coverage(rule.check_with, from, to, today)].some((c) => c !== null && !c.covers_period)) {
      // Один источник покрывает период целиком, другой нет: их суммы несравнимы, и это не расхождение.
      check = { source: rule.check_with, value: await value(rule.check_with, rule.metric, from, to), compared_with: null, difference: null, verdict: "период покрыт не полностью, сверка невозможна" };
    } else {
      const other = await value(rule.check_with, rule.metric, from, to);
      const mine = rule.compare_as ? await value(rule.compare_as, rule.metric, from, to) : main;
      const a = mine ?? 0;
      const b = other ?? 0;
      const diff = Math.round((a - b) * 100) / 100;
      const within = Math.abs(diff) <= Number(rule.tolerance_abs) || Math.abs(diff) <= (Math.max(Math.abs(a), Math.abs(b)) * Number(rule.tolerance_pct)) / 100;
      check = { source: rule.check_with, value: other, compared_with: rule.compare_as ? { source: rule.compare_as, value: mine } : null, difference: diff, verdict: within ? "сходится" : "расходится" };
    }
  }
  return { metric: rule.metric, branch: rule.branch, period: { from, to }, value: main, source: rule.master, coverage: mainCover, warnings, rule_status: rule.status, check, note: rule.note };
}

export async function listRules(): Promise<Rule[]> {
  return sql<Rule>("select metric, branch, master, check_with, compare_as, tolerance_pct, tolerance_abs, status, note from metric_sources order by branch, metric");
}

/** Ответ на вопрос «сколько X за период»: всегда из главного источника, с результатом сверки. */
export async function answerMetric(metric: string, branch: string | null, from: string, to: string, today = new Date().toISOString().slice(0, 10)): Promise<MetricAnswer[]> {
  const rules = (await listRules()).filter((r) => r.metric === metric && (branch === null || r.branch === branch || r.branch === "all"));
  if (rules.length === 0) throw new Error(`для метрики ${metric}${branch ? ` в ветке ${branch}` : ""} главный источник не задан`);
  return Promise.all(rules.map((rule) => metricValue(rule, from, to, today)));
}
