import type { Row } from "../lib/load.js";

type Json = Record<string, unknown>;

/** Принимаются и имена переменных из marketing-brain, чтобы тот же набор можно было вставить без переименования. */
function config() {
  const pick = (...names: string[]) => names.map((n) => process.env[n]?.trim() ?? "").find((v) => v !== "") ?? "";
  const url = pick("VOONIX_GATEWAY_URL", "VOONIX_API_URL");
  const key = pick("VOONIX_GATEWAY_KEY");
  if (url === "" || key === "") throw new Error("адрес шлюза Voonix и VOONIX_GATEWAY_KEY не заданы");
  return { url, key, userKey: pick("VOONIX_USER_KEY", "VOONIX_API_KEY") };
}

/** Шлюз компании к Voonix. Только чтение: в самом Voonix мы ничего не меняем и напрямую в него не ходим. */
async function call(params: Record<string, string>): Promise<unknown> {
  const { url, key, userKey } = config();
  const endpoint = new URL(url);
  if (userKey !== "") endpoint.searchParams.set("user_key", userKey);
  for (const [name, value] of Object.entries(params)) endpoint.searchParams.set(name, value);
  const response = await fetch(endpoint, { headers: { accept: "application/json", "X-API-Key": key }, redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`шлюз Voonix ответил ${response.status} на ${params.operation}`);
  const body = (await response.json()) as unknown;
  // Шлюз может вернуть 200 с ошибкой Voonix внутри.
  const inner = body && typeof body === "object" && !Array.isArray(body) ? (body as Json) : {};
  if (inner.error || inner.success === false) throw new Error(`шлюз Voonix вернул ошибку на ${params.operation}: ${String(inner.error ?? inner.message ?? "без текста").slice(0, 200)}`);
  return body;
}

/** Ответ бывает списком, объектом { data: [...] } или { data: { ключ: [...] } }. */
export function asRows(body: unknown): Json[] {
  const isRow = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (Array.isArray(body)) return body.filter(isRow);
  if (!isRow(body)) return [];
  const data = body.data;
  if (Array.isArray(data)) return data.filter(isRow);
  if (isRow(data)) return Object.values(data).flatMap((v) => (Array.isArray(v) ? v.filter(isRow) : isRow(v) ? [v] : []));
  return [];
}

const num = (value: unknown) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};
const text = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Math.round(num(value) * 100) / 100;

/** В Voonix часть названий записана дважды подряд: «TG_LT_luckyguru_TG_LT_luckyguru». Это одно и то же название. */
export function undouble(label: string): string {
  const half = (label.length - 1) / 2;
  return Number.isInteger(half) && half > 0 && label[half] === "_" && label.slice(0, half) === label.slice(half + 1) ? label.slice(0, half) : label;
}

/** Строки день × сайт × трекер × рекламодатель. Вынесено отдельно, чтобы проверять без сети. */
export function mapEarnings(raw: Json[]): Row[] {
  const byKey = new Map<string, Row>();
  for (const row of raw) {
    const date = text(row.date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const fact = {
      clicks: Math.round(num(row.clicks)),
      regs: Math.round(num(row.signups ?? row.regs)),
      ftd: Math.round(num(row.FTD ?? row.ftd ?? row.ftds)),
      deposits_eur: money(row.deposit_value ?? row.deposits),
      revenue_eur: money(row.total_income ?? row.netrevenue ?? row.REV_income ?? row.CPA_income),
    };
    // Voonix отдаёт строку на каждую кампанию за каждый день, в том числе пустые.
    if (Object.values(fact).every((v) => v === 0)) continue;
    const site = text(row.site_name) || text(row.site_id);
    const tracker = text(row.campaignkey ?? row.campaign_key ?? row.fk_ckey ?? row.key);
    const advertiser = text(row.advertiser_name ?? row.advertiser);
    const campaign = text(row.campaignname ?? row.campaign_name);
    const id = text(row.campaignid ?? row.campaign_id) || tracker || campaign;
    const key = `${date}|${text(row.site_id) || site}|${id}|${advertiser}`;
    const seen = byKey.get(key);
    if (seen) {
      // Одна и та же кампания пришла двумя строками: складываем, а не теряем вторую.
      for (const [name, value] of Object.entries(fact)) seen[name] = money(Number(seen[name]) + value);
      continue;
    }
    byKey.set(key, { row_key: key, date, site, site_group: text(row.site_group), label: undouble(text(row.campaign_label) || text(row.alias ?? row.campaignalias)), tracker, advertiser: advertiser.slice(0, 200), campaign: campaign.slice(0, 200), ...fact });
  }
  return [...byKey.values()];
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export async function fetchVoonix(from: string, to: string): Promise<Row[]> {
  const raw: Json[] = [];
  // Шлюз отдаёт дневную разбивку окнами не длиннее недели. Любая неудачная неделя прерывает загрузку целиком:
  // иначе неполный ответ выглядел бы как удалённые в Voonix строки.
  for (let cursor = from; cursor <= to; ) {
    const end = addDays(cursor, 6) < to ? addDays(cursor, 6) : to;
    raw.push(...asRows(await call({ operation: "getAdvertiserEarnings", dateFrom: cursor, dateTo: end, breakdown_level: "campaign", breakdown_period: "daily" })));
    cursor = addDays(end, 1);
  }
  return mapEarnings(raw);
}
