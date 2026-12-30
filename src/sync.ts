import { sql } from "./lib/db.js";
import { addEur, ensureRates } from "./lib/fx.js";
import { finishRun, loadRows, startRun, type LoadResult, type LoadSpec, type Row } from "./lib/load.js";
import { raiseIssue, resolveIssues } from "./checks.js";
import { fetchKeitaro } from "./connectors/keitaro.js";
import { fetchAudiences, fetchCampaigns } from "./connectors/mailchimp.js";
import { fetchVoonix } from "./connectors/voonix.js";
import { readSheet } from "./connectors/sheets.js";
import { parseCommunityAuto, parseMbDaily, parseSpendModel, parseTgJoins, parseTrackerNaming, StructureError, type Parsed } from "./connectors/sheets-parse.js";

type Window = { from: string; to: string };
type Batch = { spec: LoadSpec; rows: Row[]; window: Window | null; parsed?: Parsed };
type Connector = (window: Window) => Promise<Batch[]>;

const ALL: Window = { from: "2000-01-01", to: "2100-01-01" };
const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;

/** Таблицу читаем целиком, поэтому видим правки и удаления за любой период. */
function sheet(sourceId: string, table: string, idEnv: string, idDefault: string, range: string, parse: (values: string[][]) => Parsed, tracked: string[], usd: [string, string][] = []): Connector {
  return async () => {
    const parsed = parse(await readSheet(env(idEnv, idDefault), range));
    if (usd.length > 0 && parsed.rows.length > 0) {
      const dates = parsed.rows.map((r) => String(r.date)).sort();
      await ensureRates(dates[0], dates[dates.length - 1]);
      await addEur(parsed.rows, usd);
    }
    return [{ spec: { sourceId, table, dateColumn: "date", tracked: [...tracked, ...usd.map(([, eur]) => eur)] }, rows: parsed.rows, window: ALL, parsed }];
  };
}

export const CONNECTORS: Record<string, Connector> = {
  mb_daily: sheet("mb_daily", "mb_facts_daily", "SHEET_MB_REPORT", "10teQgDS3tASbXM4_qeGplOmX1CsXIkdZ4DPKRKSQ35s", "Daily!A1:Z", parseMbDaily, ["ad_spend_usd", "cost_usd", "visits", "regs", "ftd", "revenue_usd", "affiliate_partner", "fb_partner"], [
    ["cost_usd", "cost_eur"],
    ["revenue_usd", "revenue_eur"],
  ]),
  mb_admiral: sheet("mb_admiral", "spend_model_daily", "SHEET_ADMIRAL", "1xaAscbti-d2_ACJhXEB1xvMsJeXJN8uHil-pUY8nbE8", "LT - Admiral!A1:O", (v) => parseSpendModel(v, "admiral"), ["cost_usd", "clicks", "installs"], [["cost_usd", "cost_eur"]]),
  mb_cbet: sheet("mb_cbet", "spend_model_daily", "SHEET_CBET", "1SUCJPKVxrFUQ84l4l3Pfw5GWlMBPb7oPIyqu9yPnrwM", "LT - CBET!A1:O", (v) => parseSpendModel(v, "cbet"), ["cost_usd", "clicks", "installs"], [["cost_usd", "cost_eur"]]),
  community_daily: sheet("community_daily", "community_facts_daily", "SHEET_COMMUNITY", "18wp8NgAdFnr_G9fY64Wdz2iXwowTRakEknUrN_QGWpE", "_auto_data!A1:K", parseCommunityAuto, ["subscribers", "delta_subs", "regs", "ftd", "revenue_eur", "spend_eur"]),
  tg_joins: sheet("tg_joins", "tg_joins_daily", "SHEET_TG_TRACKER", "1aBzdS1PuhWR1rqbd0EqGR4sj7SgZy3-E_5bA36Mb9eI", "TG Joins!A1:F", parseTgJoins, ["joins", "left_count"]),
  tracker_naming: async () => {
    const parsed = parseTrackerNaming(await readSheet(env("SHEET_ACTIVITY_TRACKER", "1Vw3ptDkg6v_hQeAAQYpghzZ9MIU0Q311E4NgCmsE2pE"), "COM Tracker naming!A1:E"));
    return [{ spec: { sourceId: "tracker_naming", table: "tracker_directory", dateColumn: null, tracked: ["activity_type", "project", "brand", "section"], full: true }, rows: parsed.rows, window: null, parsed }];
  },
  keitaro: async (window) => [
    { spec: { sourceId: "keitaro", table: "keitaro_facts_daily", dateColumn: "date", tracked: ["clicks", "unique_clicks", "regs", "deposits", "revenue", "cost"] }, rows: await fetchKeitaro(window.from, window.to), window },
  ],
  voonix: async (window) => [
    { spec: { sourceId: "voonix", table: "voonix_facts_daily", dateColumn: "date", tracked: ["clicks", "regs", "ftd", "deposits_eur", "revenue_eur", "label"] }, rows: await fetchVoonix(window.from, window.to), window },
  ],
  mailchimp: async (window) => [
    { spec: { sourceId: "mailchimp", table: "mailchimp_audience_daily", dateColumn: "date", tracked: ["members", "unsubscribed", "cleaned"] }, rows: await fetchAudiences(window.to), window: { from: window.to, to: window.to } },
    { spec: { sourceId: "mailchimp", table: "mailchimp_campaigns", dateColumn: "send_date", tracked: ["emails_sent", "unique_opens", "unique_clicks", "unsubscribed", "bounces"] }, rows: await fetchCampaigns(window.from), window: null },
  ],
};

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

/** Проблемы, которые видны уже при чтении источника: сломанная структура, дубли, пропущенные строки. */
async function reportParse(sourceId: string, title: string, parsed: Parsed | undefined): Promise<void> {
  const active: string[] = [];
  if (parsed && parsed.duplicates > 0) {
    active.push(await raiseIssue({ sourceId, kind: "duplicate", severity: "warning", key: "rows", title: `${title}: строки, совпадающие по всем ключевым полям`, expected: "0 групп повторов", actual: `${parsed.duplicates} групп`, details: {} }));
  }
  for (const item of parsed?.skipped ?? []) {
    active.push(await raiseIssue({ sourceId, kind: "structure", severity: "warning", key: `skipped:${item.reason}`, title: `${title}: пропущены строки — ${item.reason}`, expected: "0 строк", actual: `${item.count} строк`, details: { examples: item.examples } }));
  }
  await resolveIssues(sourceId, ["duplicate", "structure"], active);
}

export async function runSource(sourceId: string): Promise<{ ok: boolean; message: string; result: LoadResult }> {
  const connector = CONNECTORS[sourceId];
  const source = (await sql<{ title: string; lookback_days: number }>("select title, lookback_days from sources where id = $1", [sourceId]))[0];
  if (!source) throw new Error(`источника ${sourceId} нет в таблице sources`);
  const runId = await startRun(sourceId);
  const total: LoadResult = { read: 0, inserted: 0, changed: 0, removed: 0 };
  try {
    if (!connector) throw new Error("коннектор ещё не написан");
    const batches = await connector({ from: daysAgo(Number(source.lookback_days)), to: today() });
    for (const batch of batches) {
      // Пустой ответ там, где раньше были данные, — признак сбоя, а не повод всё удалить.
      const had = Number((await sql<{ n: number | string }>(`select count(*) as n from ${batch.spec.table}`))[0].n);
      if (batch.rows.length === 0 && had > 0 && (batch.window || batch.spec.full)) throw new Error(`источник вернул 0 строк, а в ${batch.spec.table} их ${had}: загрузка остановлена`);
      const result = await loadRows(batch.spec, runId, batch.rows, batch.window);
      total.read += result.read;
      total.inserted += result.inserted;
      total.changed += result.changed;
      total.removed += result.removed;
      await reportParse(sourceId, source.title, batch.parsed);
    }
    const message = `прочитано ${total.read}, новых ${total.inserted}, изменено ${total.changed}, удалено ${total.removed}`;
    await finishRun(runId, true, total, message);
    return { ok: true, message, result: total };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof StructureError) {
      await raiseIssue({ sourceId, kind: "structure", severity: "error", key: "header", title: `${source.title}: изменилась структура таблицы`, expected: "все нужные колонки на месте", actual: message, details: { missing: error.missing } });
    }
    await finishRun(runId, false, total, message);
    return { ok: false, message, result: total };
  }
}

/** Источники, которым пора обновиться по расписанию. Неудачная загрузка расписание не сдвигает: её повторяем при каждом проходе. */
export async function dueSources(): Promise<string[]> {
  const rows = await sql<{ id: string }>(
    `select s.id from sources s
     where s.enabled and not exists (
       select 1 from sync_runs r where r.source_id = s.id and r.ok and r.started_at > now() - make_interval(hours => s.schedule_hours)
     ) order by s.id`,
  );
  return rows.map((r) => r.id);
}

/**
 * История Voonix. Обычная загрузка держит свежими последние 35 дней; всё, что раньше, догружается один раз,
 * кусками по четыре недели назад от самой ранней даты в базе, пока не дойдём до VOONIX_HISTORY_FROM.
 */
export async function backfillVoonix(): Promise<void> {
  const target = env("VOONIX_HISTORY_FROM", "2025-01-01");
  const day = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
  const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  for (let guard = 0; guard < 60; guard += 1) {
    const lo = (await sql<{ lo: unknown }>("select min(date) as lo from voonix_facts_daily"))[0]?.lo;
    if (!lo) return; // сначала должна пройти обычная загрузка
    const first = day(lo);
    if (first <= target) return;
    const to = shift(first, -1);
    const from = shift(to, -27) < target ? target : shift(to, -27);
    const rows = await fetchVoonix(from, to);
    const runId = await startRun("voonix");
    const result = await loadRows({ sourceId: "voonix", table: "voonix_facts_daily", dateColumn: "date", tracked: [] }, runId, rows, { from, to });
    await finishRun(runId, true, result, `история ${from} — ${to}: прочитано ${result.read}`);
    console.log(`voonix история ${from} — ${to}: ${result.read} строк`);
    // Пустой кусок значит, что раньше в Voonix ничего нет: отмечать нечем, поэтому останавливаемся.
    if (rows.length === 0 || !rows.some((r) => String(r.date) <= shift(from, 6))) return;
  }
}

/** История Keitaro: обычная загрузка держит последние 14 дней, остальное догружается один раз помесячно назад. */
export async function backfillKeitaro(): Promise<void> {
  const target = env("KEITARO_HISTORY_FROM", "2026-01-01");
  const day = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
  const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  for (let guard = 0; guard < 40; guard += 1) {
    const lo = (await sql<{ lo: unknown }>("select min(date) as lo from keitaro_facts_daily"))[0]?.lo;
    if (!lo) return;
    const first = day(lo);
    if (first <= target) return;
    const to = shift(first, -1);
    const from = shift(to, -29) < target ? target : shift(to, -29);
    const rows = await fetchKeitaro(from, to);
    const runId = await startRun("keitaro");
    const result = await loadRows({ sourceId: "keitaro", table: "keitaro_facts_daily", dateColumn: "date", tracked: [] }, runId, rows, { from, to });
    await finishRun(runId, true, result, `история ${from} — ${to}: прочитано ${result.read}`);
    console.log(`keitaro история ${from} — ${to}: ${result.read} строк`);
    // Пустой месяц значит, что раньше трекером не пользовались.
    if (rows.length === 0) return;
  }
}
