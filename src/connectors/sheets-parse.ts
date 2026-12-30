import type { Row } from "../lib/load.js";

/** Таблицу изменили так, что её нельзя прочитать: нет нужной колонки или вкладки. */
export class StructureError extends Error {
  constructor(
    message: string,
    public readonly missing: string[],
  ) {
    super(message);
  }
}

export type Parsed = {
  rows: Row[];
  /** Сколько строк источника пропущено и почему: это уходит в проверки, а не теряется молча. */
  skipped: { reason: string; count: number; examples: string[] }[];
  /** Группы строк, которые в источнике полностью совпадают по ключевым полям. */
  duplicates: number;
};

const norm = (value: unknown) => String(value ?? "").trim();
const key = (value: unknown) => norm(value).toLowerCase().replace(/\s+/g, " ");

/** "$1,234.50", "1 234,50", "6.00%", "-$13.20", "#DIV/0!" → число или null. */
export function parseNumber(value: unknown): number | null {
  let text = norm(value).replace(/[$€%\s\u00a0]/g, "");
  if (text === "" || text === "-" || text === "–" || text.startsWith("#")) return null;
  const hasComma = text.includes(",");
  const hasDot = text.includes(".");
  if (hasComma && hasDot) text = text.lastIndexOf(",") > text.lastIndexOf(".") ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, "");
  else if (hasComma) text = /,\d{1,2}$/.test(text) ? text.replace(",", ".") : text.replace(/,/g, "");
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

/** "04/11/2025", "28.10.2025", "2026-09-01" → "2025-11-04". День всегда раньше месяца. */
export function parseDate(value: unknown): string | null {
  const text = norm(value);
  let match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  match = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(text);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${match[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function header(values: string[][], required: Record<string, string[]>, sheet: string): Record<string, number> {
  const names = (values[0] ?? []).map(key);
  const index: Record<string, number> = {};
  const missing: string[] = [];
  for (const [field, variants] of Object.entries(required)) {
    const at = variants.map((v) => names.indexOf(key(v))).find((i) => i >= 0);
    if (at === undefined) missing.push(variants[0]);
    else index[field] = at;
  }
  if (missing.length > 0) throw new StructureError(`${sheet}: не найдены колонки ${missing.join(", ")}`, missing);
  return index;
}

function skip(list: Parsed["skipped"], reason: string, example: string) {
  let item = list.find((s) => s.reason === reason);
  if (!item) list.push((item = { reason, count: 0, examples: [] }));
  item.count += 1;
  if (item.examples.length < 3) item.examples.push(example);
}

const MB_DAILY = {
  date: ["Date"],
  manager: ["Manager"],
  fb_partner: ["FB Partner"],
  campaign: ["Voluum Campaign", "Keitaro Campaign", "Campaign"],
  affiliate_partner: ["Affiliate Partner"],
  brand: ["Brand"],
  landing: ["Landing"],
  vertical: ["Crash/Slot"],
  geo: ["GEO"],
  game: ["Game"],
  ad_spend: ["Ad spend"],
  fee: ["Fee"],
  cost: ["Cost"],
  visits: ["Unique Visit (Install)"],
  regs: ["REG"],
  ftd: ["FTD"],
  cpa_target: ["CPA Target"],
  revenue: ["Revenue"],
};

/** Media Buying Report → Daily. Расчётные колонки (CPI, CPR, CPA, ROI) не берём: считаем сами. */
export function parseMbDaily(values: string[][]): Parsed {
  const col = header(values, MB_DAILY, "Daily");
  const parsed: Parsed = { rows: [], skipped: [], duplicates: 0 };
  const seen = new Map<string, number>();
  const seenWhole = new Map<string, number>();
  values.slice(1).forEach((line, i) => {
    const get = (field: keyof typeof MB_DAILY) => norm(line[col[field]]);
    if (line.every((cell) => norm(cell) === "")) return;
    const date = parseDate(get("date"));
    if (!date) return skip(parsed.skipped, "нет даты или дата не читается", `строка ${i + 2}: «${get("date")}»`);
    const base = [date, get("manager"), get("campaign"), get("brand"), get("landing"), get("game"), get("geo")].map(key).join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    // Повтором считаем только строку, совпавшую целиком, включая цифры. Строки с одинаковыми датой, кампанией
    // и брендом, но разными цифрами — это обычные отдельные записи (другой партнёр, другой кабинет).
    const whole = line.map(norm).join("\u0001");
    const copies = (seenWhole.get(whole) ?? 0) + 1;
    seenWhole.set(whole, copies);
    if (copies === 2) parsed.duplicates += 1;
    parsed.rows.push({
      row_key: n === 1 ? base : `${base}|#${n}`,
      date,
      manager: get("manager"),
      fb_partner: get("fb_partner"),
      campaign: get("campaign"),
      affiliate_partner: get("affiliate_partner"),
      brand: get("brand"),
      landing: get("landing"),
      vertical: get("vertical"),
      geo: get("geo").toUpperCase(),
      game: get("game"),
      ad_spend_usd: parseNumber(get("ad_spend")) ?? 0,
      fee_pct: parseNumber(get("fee")) ?? 0,
      cost_usd: parseNumber(get("cost")) ?? 0,
      visits: Math.round(parseNumber(get("visits")) ?? 0),
      regs: Math.round(parseNumber(get("regs")) ?? 0),
      ftd: Math.round(parseNumber(get("ftd")) ?? 0),
      cpa_target_usd: parseNumber(get("cpa_target")),
      revenue_usd: parseNumber(get("revenue")) ?? 0,
    });
  });
  return parsed;
}

const SPEND_MODEL = { date: ["Date"], geo: ["GEO"], cost: ["Cost"], clicks: ["Clicks"], installs: ["Installs"] };

/**
 * Admiral и CBET: день, расход, клики, установки. Заготовленные вперёд пустые даты пропускаем.
 * В один день бывает несколько строк (разные PWA-домены): это не дубли, берём все.
 */
export function parseSpendModel(values: string[][], client: string): Parsed {
  const col = header(values, SPEND_MODEL, client);
  const names = (values[0] ?? []).map(key);
  const managerAt = names.indexOf("manager");
  const domainAt = names.indexOf("pwa domain");
  const parsed: Parsed = { rows: [], skipped: [], duplicates: 0 };
  const seen = new Map<string, number>();
  const seenWholeSpend = new Map<string, number>();
  values.slice(1).forEach((line) => {
    const get = (field: keyof typeof SPEND_MODEL) => norm(line[col[field]]);
    const date = parseDate(get("date"));
    if (!date) return;
    const cost = parseNumber(get("cost"));
    const clicks = parseNumber(get("clicks"));
    const installs = parseNumber(get("installs"));
    if (cost === null && clicks === null && installs === null) return;
    const domain = domainAt >= 0 ? norm(line[domainAt]) : "";
    const base = `${client}|${date}|${key(get("geo"))}|${key(domain)}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const whole = line.map(norm).join("\u0001");
    const copies = (seenWholeSpend.get(whole) ?? 0) + 1;
    seenWholeSpend.set(whole, copies);
    if (copies === 2) parsed.duplicates += 1;
    parsed.rows.push({
      row_key: n === 1 ? base : `${base}|#${n}`,
      client,
      date,
      geo: get("geo"),
      manager: managerAt >= 0 ? norm(line[managerAt]) : "",
      pwa_domain: domain,
      cost_usd: cost ?? 0,
      clicks: Math.round(clicks ?? 0),
      installs: Math.round(installs ?? 0),
    });
  });
  return parsed;
}

const COMMUNITY = {
  date: ["Date"],
  community: ["Community"],
  geo: ["GEO"],
  subscribers: ["Subscribers"],
  delta: ["Δ subscribers"],
  regs: ["Reg"],
  ftd: ["FTD"],
  revenue: ["Revenue €"],
  spend: ["Spend €"],
};

/** TG Communities Everyday → _auto_data: день × комьюнити, всё уже в EUR. */
export function parseCommunityAuto(values: string[][]): Parsed {
  const col = header(values, COMMUNITY, "_auto_data");
  const paidAt = (values[0] ?? []).map(key).indexOf(key("Δ subs paid"));
  const parsed: Parsed = { rows: [], skipped: [], duplicates: 0 };
  const seen = new Set<string>();
  values.slice(1).forEach((line, i) => {
    const get = (field: keyof typeof COMMUNITY) => norm(line[col[field]]);
    const date = parseDate(get("date"));
    if (!date || get("community") === "") return;
    const rowKey = `${date}|${key(get("community"))}`;
    if (seen.has(rowKey)) {
      parsed.duplicates += 1;
      return skip(parsed.skipped, "повтор дня и комьюнити", `строка ${i + 2}: ${rowKey}`);
    }
    seen.add(rowKey);
    const int = (value: string) => {
      const number = parseNumber(value);
      return number === null ? null : Math.round(number);
    };
    parsed.rows.push({
      row_key: rowKey,
      date,
      community: get("community"),
      geo: get("geo").toUpperCase(),
      subscribers: int(get("subscribers")),
      delta_subs: int(get("delta")),
      delta_subs_paid: paidAt >= 0 ? int(norm(line[paidAt])) : null,
      regs: int(get("regs")) ?? 0,
      ftd: int(get("ftd")) ?? 0,
      revenue_eur: parseNumber(get("revenue")) ?? 0,
      spend_eur: parseNumber(get("spend")) ?? 0,
    });
  });
  return parsed;
}

const TG_JOINS = { date: ["Date"], project: ["Project"], link: ["Link"], joins: ["Join"], left: ["Left"] };

/** TG Tracker — Joins → TG Joins: день × проект × invite-ссылка. */
export function parseTgJoins(values: string[][]): Parsed {
  const col = header(values, TG_JOINS, "TG Joins");
  const parsed: Parsed = { rows: [], skipped: [], duplicates: 0 };
  const seen = new Set<string>();
  values.slice(1).forEach((line, i) => {
    const get = (field: keyof typeof TG_JOINS) => norm(line[col[field]]);
    const date = parseDate(get("date"));
    if (!date || get("project") === "") return;
    const rowKey = `${date}|${key(get("project"))}|${key(get("link"))}`;
    if (seen.has(rowKey)) {
      parsed.duplicates += 1;
      return skip(parsed.skipped, "повтор дня, проекта и ссылки", `строка ${i + 2}: ${rowKey}`);
    }
    seen.add(rowKey);
    parsed.rows.push({ row_key: rowKey, date, project: get("project"), link: get("link"), joins: Math.round(parseNumber(get("joins")) ?? 0), left_count: Math.round(parseNumber(get("left")) ?? 0) });
  });
  return parsed;
}

/**
 * Лист «COM Tracker naming»: ссылка, тип активности, проект, название трекера в Voonix, бренд.
 * Строка, где заполнена только первая ячейка, — заголовок раздела (TIPSTERS, NEWSLETTERS, TELEGRAM).
 */
export function parseTrackerNaming(values: string[][]): Parsed {
  const cols = header(values, { link: ["trackers"], activity_type: ["type of activity"], project: ["project"], voonix_name: ["tracker name in voonix"], brand: ["brand name"] }, "COM Tracker naming");
  const start = values.findIndex((row) => row.some((cell) => norm(cell).toLowerCase() === "tracker name in voonix")) + 1;
  const rows = new Map<string, Row>();
  const noName: string[] = [];
  let section = "";
  let duplicates = 0;
  for (const line of values.slice(start)) {
    const cell = (name: string) => norm(line[cols[name]]).replace(/\s+/g, " ");
    const filled = line.filter((c) => norm(c) !== "").length;
    if (filled === 0) continue;
    if (filled === 1 && cell("link") !== "") {
      section = cell("link");
      continue;
    }
    if (cell("voonix_name") === "") {
      noName.push(cell("link") || cell("project"));
      continue;
    }
    const key = `${cell("voonix_name").toLowerCase()}|${cell("brand").toLowerCase()}|${cell("link")}`;
    if (rows.has(key)) {
      duplicates += 1;
      continue;
    }
    rows.set(key, { row_key: key, voonix_name: cell("voonix_name"), section, activity_type: cell("activity_type"), project: cell("project"), brand: cell("brand"), link: cell("link") });
  }
  return { rows: [...rows.values()], skipped: noName.length > 0 ? [{ reason: "не указано название трекера в Voonix", count: noName.length, examples: noName.slice(0, 5) }] : [], duplicates };
}
