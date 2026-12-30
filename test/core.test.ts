import assert from "node:assert/strict";
import { after, test } from "node:test";
import { raiseIssue, resolveIssues, runChecks } from "../src/checks.js";
import { mapReport } from "../src/connectors/keitaro.js";
import { parseDate, parseMbDaily, parseNumber, parseSpendModel, StructureError, parseTrackerNaming } from "../src/connectors/sheets-parse.js";
import { closeDb, sql } from "../src/lib/db.js";
import { finishRun, loadRows, startRun } from "../src/lib/load.js";
import { handleMcp, roleForKey } from "../src/mcp.js";
import { asRows, mapEarnings, undouble } from "../src/connectors/voonix.js";
import { gradeByCode, hasNumber, numbersIn } from "../src/exam/grade.js";
import { QUESTIONS } from "../src/exam/questions.js";
import { examine, parseVerdict, runExam } from "../src/exam/run.js";
import { answer, type Model } from "../src/scout.js";
import { handleEvent, roleFor, type Ask } from "../src/slack-bot.js";
import { toZodShape } from "../src/scout-sdk.js";
import { answerMetric } from "../src/metrics.js";

after(closeDb);

const HEAD = ["Date", "Manager", "FB Partner", "Voluum Campaign", "Affiliate Partner", "Brand", "Landing", "Crash/Slot", "GEO", "Game", "CLK", "Ad spend", "Fee ", "Cost", "Unique Visit (Install)", "REG", "FTD", "CPA Target", "CPI ", "CPR", "CPA", "Visit2Reg", "Reg2FTD", "Visit2FTD", "Profit", "Revenue"];
const line = (date: string, partner: string, spend: string, regs: string, ftd: string, revenue: string) => [date, "Max", "Zumy Agency", "Max - PWA", partner, "Gangsta", "Regform", "Slots", "lt", "Slots", "PWA", spend, "6.00%", spend, "10", regs, ftd, "$150", "#DIV/0!", "", "", "", "", "", "", revenue];

test("числа и даты читаются в обоих форматах", () => {
  assert.equal(parseNumber("$1,234.50"), 1234.5);
  assert.equal(parseNumber("$3 779,55"), 3779.55);
  assert.equal(parseNumber("-$13.20"), -13.2);
  assert.equal(parseNumber("6.00%"), 6);
  assert.equal(parseNumber("#DIV/0!"), null);
  assert.equal(parseNumber("1,200"), 1200);
  assert.equal(parseDate("04/11/2025"), "2025-11-04");
  assert.equal(parseDate("28.10.2025"), "2025-10-28");
  assert.equal(parseDate("start(05.05.2026)"), null);
});

test("Daily: строки с одним ключом не теряются; повтором считается только полное совпадение", () => {
  const parsed = parseMbDaily([HEAD, line("01/12/2026", "Royal Partners", "$100.00", "5", "1", "$150"), line("01/12/2026", "Royal Partners", "$40.00", "2", "", "$0"), ["", ""], line("bad", "x", "$1", "", "", "")]);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.duplicates, 0, "те же дата и кампания, но другие цифры — отдельная запись, а не повтор");
  assert.equal(new Set(parsed.rows.map((r) => r.row_key)).size, 2);
  const copy = line("02/12/2026", "Royal Partners", "$40.00", "2", "", "$0");
  const twice = parseMbDaily([HEAD, copy, [...copy]]);
  assert.deepEqual([twice.rows.length, twice.duplicates], [2, 1]);
  assert.equal(parsed.rows[0].geo, "LT");
  assert.equal(parsed.rows[1].ftd, 0);
  assert.equal(parsed.skipped[0].count, 1);
});

test("пропавшая колонка — это ошибка структуры, а не пустые данные", () => {
  assert.throws(() => parseMbDaily([HEAD.filter((h) => h !== "FTD")]), StructureError);
});

test("spend-модель: несколько строк в день по разным доменам берутся все", () => {
  const head = ["Date", "GEO", "Cost", "Clicks", "Installs", "CPC", "CPI", "Click2intall", "Budget left $", "", "Top up", "Month", "ACC PROVIDER", "Manager", "PWA Domain"];
  const row = (date: string, cost: string, domain: string) => [date, "Lithuania", cost, "10", "3", "", "", "", "", "", "", "", "", "max", domain];
  const parsed = parseSpendModel([head, row("16/11/2026", "$331.00", "a.site"), row("16/11/2026", "$59.00", "b.site"), ["17/11/2026", "Lithuania", "", "", ""]], "admiral");
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows.reduce((sum, r) => sum + Number(r.cost_usd), 0), 390);
});

test("загрузка: новая строка, изменение с записью было-стало, удаление", async () => {
  const spec = { sourceId: "mb_daily", table: "mb_facts_daily", dateColumn: "date", tracked: ["regs", "ftd", "revenue_usd"] };
  const all = { from: "2000-01-01", to: "2100-01-01" };
  const first = parseMbDaily([HEAD, line("01/12/2026", "A", "$100", "5", "1", "$150"), line("02/12/2026", "A", "$50", "1", "0", "$0")]).rows;
  let run = await startRun("mb_daily");
  assert.deepEqual(await loadRows(spec, run, first, all), { read: 2, inserted: 2, changed: 0, removed: 0 });
  await finishRun(run, true, { read: 2, inserted: 2 }, "ok");

  // Повторная загрузка тех же данных ничего не меняет.
  run = await startRun("mb_daily");
  assert.deepEqual(await loadRows(spec, run, first, all), { read: 2, inserted: 0, changed: 0, removed: 0 });

  // FTD за 1 декабря исправили с 1 на 2, строку за 2 декабря удалили.
  const second = parseMbDaily([HEAD, line("01/12/2026", "A", "$100", "5", "2", "$300")]).rows;
  run = await startRun("mb_daily");
  assert.deepEqual(await loadRows(spec, run, second, all), { read: 1, inserted: 0, changed: 1, removed: 1 });
  const log = await sql<{ field: string; old_value: string | null; new_value: string | null }>("select field, old_value, new_value from change_log order by id");
  assert.deepEqual(
    log.map((l) => [l.field, l.old_value, l.new_value]),
    [
      ["ftd", "1", "2"],
      ["revenue_usd", "150.00", "300"],
      ["(строка)", "была", null],
    ],
  );
});

test("Keitaro: строки отчёта получают группу и источник кампании", () => {
  const rows = mapReport([{ day: "2026-12-26", campaign_id: 5, campaign: "Max - PWA", clicks: 7, campaign_unique_clicks: 3, regs: 2, deposits: 1, revenue: 10.5, cost: 0 }], [{ id: 5, name: "Max - PWA", group_id: 2, traffic_source_id: 9 }], [{ id: 2, name: "Max" }], [{ id: 9, name: "PWA PARTNERS" }]);
  assert.deepEqual(rows[0], { row_key: "2026-12-26|5", date: "2026-12-26", campaign_id: 5, campaign: "Max - PWA", campaign_group: "Max", traffic_source: "PWA PARTNERS", clicks: 7, unique_clicks: 3, regs: 2, deposits: 1, revenue: 10.5, cost: 0 });
});

test("проверки: пропущенный месяц, разное написание, устаревший источник", async () => {
  await sql("delete from mb_facts_daily");
  const rows = parseMbDaily([HEAD, line("10/01/2026", "RoyalPartners", "$1", "1", "0", "$0"), line("10/03/2026", "Royal Partners", "$1", "1", "0", "$0")]).rows;
  await loadRows({ sourceId: "mb_daily", table: "mb_facts_daily", dateColumn: "date", tracked: [] }, await startRun("mb_daily"), rows, null);
  await sql("update sources set enabled = false where id = 'voonix'");
  await runChecks("2026-03-12");
  const issues = await sql<{ check_kind: string; actual: string; source_id: string | null }>("select check_kind, actual, source_id from data_issues where status = 'open'");
  const has = (kind: string, text: string) => issues.some((i) => i.check_kind === kind && i.actual.includes(text));
  assert.ok(has("gap", "2026-02"), "месяц без данных найден");
  // Разное написание не уходит людям: ядро само склеивает варианты под самым частым.
  assert.ok(!issues.some((i) => i.check_kind === "new_value" && i.source_id === "mb_daily"));
  const alias = await sql<{ raw: string; canonical: string }>("select raw, canonical from aliases where kind = 'affiliate_partner' order by raw");
  assert.ok(alias.length >= 2 && new Set(alias.map((a) => a.canonical)).size === 1, "варианты написания сведены к одному");
  assert.ok(issues.some((i) => i.check_kind === "freshness" && i.source_id === "keitaro"), "источник без загрузок помечен");
  assert.ok(!issues.some((i) => i.source_id === "voonix"), "выключенный источник не проверяется");
  await sql("update sources set enabled = true where id = 'voonix'");
});

test("проблема открывается один раз и закрывается, когда исчезла", async () => {
  const input = { sourceId: "mb_cbet", kind: "duplicate" as const, severity: "warning" as const, key: "t", title: "t", expected: "0", actual: "1", details: {} };
  const fingerprint = await raiseIssue(input);
  await raiseIssue({ ...input, actual: "2" });
  assert.equal((await sql("select 1 from data_issues where fingerprint = $1", [fingerprint])).length, 1);
  await resolveIssues("mb_cbet", ["duplicate"], []);
  assert.equal((await sql("select 1 from data_issues where fingerprint = $1 and status = 'open'", [fingerprint])).length, 0);
});

test("MCP: роль определяется ключом, директору не видны проблемы данных", async () => {
  process.env.MCP_KEY_VIEWER = "viewer-key-1";
  process.env.MCP_KEY_DEVELOPER = "developer-key";
  assert.equal(roleForKey("viewer-key-1"), "viewer");
  assert.equal(roleForKey("developer-key"), "developer");
  assert.equal(roleForKey("nope"), null);
  assert.equal(roleForKey(""), null);
  const list = (await handleMcp({ id: 1, method: "tools/list" }, "viewer", "t")) as { result: { tools: { name: string }[] } };
  assert.ok(!list.result.tools.some((t) => t.name === "get_data_issues"));
  const denied = (await handleMcp({ id: 2, method: "tools/call", params: { name: "get_data_issues", arguments: {} } }, "viewer", "t")) as { error?: unknown };
  assert.ok(denied.error);
  const answer = (await handleMcp({ id: 3, method: "tools/call", params: { name: "get_media_buying", arguments: { from: "2026-01-01", to: "2026-03-31", group_by: "month" } } }, "viewer", "t")) as { result: { content: { text: string }[] } };
  const body = JSON.parse(answer.result.content[0].text) as { rows: { key: string; regs: string | number }[]; data_status: unknown[] };
  assert.deepEqual(body.rows.map((r) => r.key).sort(), ["2026-01", "2026-03"]);
  assert.equal(body.data_status.length, 1);
  const bad = (await handleMcp({ id: 4, method: "tools/call", params: { name: "get_media_buying", arguments: { from: "x", to: "y" } } }, "viewer", "t")) as { result: { isError?: boolean } };
  assert.equal(bad.result.isError, true);
});

test("метрика отвечает из главного источника и сверяется со вторым", async () => {
  await sql("delete from mb_facts_daily");
  await sql("delete from keitaro_facts_daily");
  const rows = parseMbDaily([HEAD, line("05/12/2026", "A", "$100", "40", "3", "$450"), line("06/12/2026", "A", "$100", "60", "2", "$300")]).rows;
  await loadRows({ sourceId: "mb_daily", table: "mb_facts_daily", dateColumn: "date", tracked: [] }, await startRun("mb_daily"), rows, null);

  // Регистрации медиабаинга берутся из Daily без сверки: название кампании в Daily — общая метка, а не кампания трекера.
  const [regs] = await answerMetric("regs", "media_buying", "2026-12-05", "2026-12-06", "2026-12-29");
  assert.deepEqual([regs.value, regs.source, regs.check], [100, "mb_daily", null]);
  const run = await startRun("keitaro");
  await loadRows({ sourceId: "keitaro", table: "keitaro_facts_daily", dateColumn: "date", tracked: [] }, run, [{ row_key: "2026-12-05|1", date: "2026-12-05", campaign_id: 1, campaign: "max - pwa", clicks: 900, regs: 139 }, { row_key: "2026-12-05|2", date: "2026-12-05", campaign_id: 2, campaign: "Не из Daily", clicks: 100, regs: 50 }], null);
  await finishRun(run, true, { read: 2 }, "ok");
  await runChecks("2026-12-29");
  assert.equal((await sql("select 1 from data_issues where check_kind = 'reconcile' and status = 'open'")).length, 0, "ложной сверки по названию кампании больше нет");

  // Клики есть только в трекере: один источник, сверки нет.
  const [clicks] = await answerMetric("clicks", "media_buying", "2026-12-01", "2026-12-31");
  assert.deepEqual([clicks.value, clicks.source, clicks.check], [1000, "keitaro", null]);
  await assert.rejects(answerMetric("subscribers_change", "media_buying", "2026-12-01", "2026-12-31"));
});

test("Voonix: пустые строки отбрасываются, повторы складываются, форма ответа любая", () => {
  const rows = [
    { date: "2026-12-05", site_id: 7, site_name: "LuckyGuru TG", site_group: "Community", campaignkey: "lg_tg_01", campaignid: 11, campaignname: "LG TG", advertiser: 76, advertiser_name: "Admiral", clicks: 40, signups: 5, FTD: 2, deposit_value: "150.5", total_income: "80.256" },
    { date: "2026-12-05", site_id: 7, site_name: "LuckyGuru TG", campaignkey: "lg_tg_01", campaignid: 11, campaignname: "LG TG", advertiser: "Admiral", clicks: 10, signups: 1, FTD: 0, deposit_value: 0, total_income: 0 },
    { date: "2026-12-05", site_id: 7, site_name: "LuckyGuru TG", campaignkey: "lg_tg_02", campaignid: 12, advertiser: "CBET", clicks: 0, signups: 0, FTD: 0, deposit_value: 0, total_income: 0 },
    { date: "not a date", clicks: 5 },
  ];
  for (const body of [rows, { data: rows }, { data: { a: rows.slice(0, 2), b: rows.slice(2) } }]) {
    const mapped = mapEarnings(asRows(body));
    assert.equal(mapped.length, 1);
    assert.deepEqual([mapped[0].site_group, mapped[0].advertiser], ["Community", "Admiral"]);
    assert.deepEqual([mapped[0].tracker, mapped[0].clicks, mapped[0].regs, mapped[0].ftd, mapped[0].deposits_eur, mapped[0].revenue_eur], ["lg_tg_01", 50, 6, 2, 150.5, 80.26]);
  }
  assert.deepEqual(asRows(null), []);
  assert.deepEqual([undouble("TG_LT_luckyguru_TG_LT_luckyguru"), undouble("LG_LT_email"), undouble("a_b"), undouble("")], ["TG_LT_luckyguru", "LG_LT_email", "a_b", ""]);
});

test("справочник названий: разделы, пропуски, удаление исчезнувших строк, непривязанные трекеры", async () => {
  const sheet = [
    ["Trackers", "Type of activity", "Project", "Tracker name in Voonix", "Brand name"],
    ["TIPSTERS"],
    ["https://a.example/1", "Telegram Lithuania ", "Mūsų Statymai", "LG_tipster ", "Spinko"],
    ["https://a.example/1", "Telegram Lithuania", "Mūsų Statymai", "LG_tipster", "Spinko"],
    ["NEWSLETTERS"],
    ["https://a.example/2", "Newsletter Lithuania", "Casinoguru", "CG_LT_email", "Rollcasino"],
    ["https://a.example/3", "Newsletter Lithuania", "Casinoguru", "", "Pike"],
  ];
  const parsed = parseTrackerNaming(sheet);
  assert.deepEqual([parsed.rows.length, parsed.duplicates, parsed.skipped[0]?.count], [2, 1, 1]);
  assert.deepEqual([parsed.rows[0].section, parsed.rows[0].voonix_name, parsed.rows[0].activity_type, parsed.rows[1].section], ["TIPSTERS", "LG_tipster", "Telegram Lithuania", "NEWSLETTERS"]);

  const spec = { sourceId: "tracker_naming", table: "tracker_directory", dateColumn: null, tracked: ["project"], full: true };
  await loadRows(spec, await startRun("tracker_naming"), parsed.rows, null);
  const again = await loadRows(spec, await startRun("tracker_naming"), parsed.rows.slice(0, 1), null);
  assert.equal(again.removed, 1, "строка, убранная из справочника, удаляется");

  await sql("delete from voonix_facts_daily");
  const facts = mapEarnings([
    { date: "2026-12-20", site_id: 9, site_name: "COM", site_group: "Community", campaignid: 1, campaign_label: "lg_TIPSTER", signups: 4, FTD: 1, total_income: 50 },
    { date: "2026-12-20", site_id: 9, site_name: "COM", site_group: "Community", campaignid: 2, campaign_label: "ng - tg ads", signups: 57, FTD: 0, total_income: 0 },
    { date: "2026-12-20", site_id: 1, site_name: "CG", site_group: "LT", campaignid: 3, campaign_label: "CGtop", signups: 9, FTD: 2, total_income: 300 },
  ]);
  await loadRows({ sourceId: "voonix", table: "voonix_facts_daily", dateColumn: "date", tracked: [] }, await startRun("voonix"), facts, null);
  await runChecks("2026-12-29");
  const issue = (await sql<{ actual: string }>("select actual from data_issues where source_id = 'voonix' and check_kind = 'new_value' and status = 'open'"))[0];
  assert.match(issue.actual, /1 пар.*57 регистраций.*ng - tg ads/);

  const call = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_voonix", arguments: { from: "2026-12-01", to: "2026-12-31" } } }, "viewer", "t");
  const rows = JSON.parse((call as { result: { content: { text: string }[] } }).result.content[0].text).rows as { key: string; regs: number | string }[];
  assert.deepEqual(rows.map((r) => [r.key, Number(r.regs)]).sort(), [["(трекера нет в справочнике)", 57], ["Mūsų Statymai", 4]]);
});

test("комьюнити: главный источник Voonix, таблица сверяется с частью без рассылок", async () => {
  await sql("delete from voonix_facts_daily");
  await sql("delete from community_facts_daily");
  const facts = mapEarnings([
    { date: "2026-12-22", site_id: 9, site_name: "COM", site_group: "Community", campaignid: 1, campaign_label: "TG_LT_luckyguru", signups: 230, FTD: 17, total_income: 1663 },
    { date: "2026-12-22", site_id: 10, site_name: "MAIL", site_group: "Community", campaignid: 2, campaign_label: "LG_LT_email", signups: 95, FTD: 11, total_income: 1900 },
    { date: "2026-12-22", site_id: 1, site_name: "CG", site_group: "LT", campaignid: 3, campaign_label: "CGtop", signups: 212, FTD: 30, total_income: 10245 },
  ]);
  const v = await startRun("voonix");
  await loadRows({ sourceId: "voonix", table: "voonix_facts_daily", dateColumn: "date", tracked: [] }, v, facts, null);
  await finishRun(v, true, {}, "ok");
  const c = await startRun("community_daily");
  await loadRows({ sourceId: "community_daily", table: "community_facts_daily", dateColumn: "date", tracked: [] }, c, [{ row_key: "2026-12-22|LUCKY GURU", date: "2026-12-22", community: "LUCKY GURU", geo: "LT", regs: 230, ftd: 15, revenue_eur: 1663 }], null);
  await finishRun(c, true, {}, "ok");
  const [regs] = await answerMetric("regs", "community", "2026-12-22", "2026-12-22", "2026-12-29");
  assert.deepEqual([regs.value, regs.source, regs.check?.value, regs.check?.compared_with?.value, regs.check?.verdict], [325, "voonix_community", 230, 230, "сходится"]);
  const [ftd] = await answerMetric("ftd", "community", "2026-12-22", "2026-12-22", "2026-12-29");
  assert.deepEqual([ftd.value, ftd.check?.difference, ftd.check?.verdict], [28, 2, "расходится"]);
});

test("проект по паре «трекер + бренд» и выполнение KPI", async () => {
  await sql("delete from tracker_directory");
  await sql("delete from voonix_facts_daily");
  const dir = parseTrackerNaming([
    ["Trackers", "Type of activity", "Project", "Tracker name in Voonix", "Brand name"],
    ["l1", "Telegram Croatia", "BALKAN JACKPOT", "TGmrk", "Betrepublic"],
    ["l2", "Telegram Lithuania", "LUCKY GURU", "TGmrk", "Beef"],
    ["l3", "Newsletter Lithuania", "Casinoguru", "CG_LT_email", "Rollcasino"],
  ]).rows;
  await loadRows({ sourceId: "tracker_naming", table: "tracker_directory", dateColumn: null, tracked: [], full: true }, await startRun("tracker_naming"), dir, null);
  const facts = mapEarnings([
    { date: "2026-12-10", site_id: 9, site_name: "COM", site_group: "Community", campaignid: 1, campaign_label: "TGmrk", advertiser_name: "Betrepublic", signups: 5, FTD: 20, total_income: 100 },
    { date: "2026-12-10", site_id: 9, site_name: "COM", site_group: "Community", campaignid: 2, campaign_label: "TGmrk", advertiser_name: "Beef.casino", signups: 7, FTD: 40, total_income: 4000 },
    { date: "2026-12-10", site_id: 9, site_name: "COM", site_group: "Community", campaignid: 3, campaign_label: "TGmrk", advertiser_name: "Martin.Casino", signups: 1, FTD: 0, total_income: -2000 },
    { date: "2026-12-10", site_id: 10, site_name: "MAIL", site_group: "Community", campaignid: 4, campaign_label: "CG_LT_email", advertiser_name: "Pike", signups: 2, FTD: 30, total_income: 900 },
  ]);
  await loadRows({ sourceId: "voonix", table: "voonix_facts_daily", dateColumn: "date", tracked: [] }, await startRun("voonix"), facts, null);
  const got = await sql<{ advertiser: string; project: string }>("select advertiser, project from voonix_with_project order by advertiser");
  assert.deepEqual(got.map((r) => [r.advertiser, r.project]), [["Beef.casino", "LUCKY GURU"], ["Betrepublic", "BALKAN JACKPOT"], ["Martin.Casino", "(бренда нет в справочнике)"], ["Pike", "Casinoguru"]]);

  const call = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_kpi_progress", arguments: { month: "2026-12" } } }, "viewer", "t");
  const kpi = JSON.parse((call as { result: { content: { text: string }[] } }).result.content[0].text).rows as { scope: string; metric: string; target: number; actual: number | null; percent: number | null; target_status: string }[];
  const row = (scope: string, metric: string) => kpi.find((r) => r.scope === scope && r.metric === metric)!;
  assert.deepEqual([row("community_com", "ftd").actual, row("community_com", "ftd").target, row("community_mail", "ftd").actual, row("community_mail", "ftd").target_status], [60, 77, 30, "disputed"]);
  assert.deepEqual([row("community", "revenue").actual, row("community", "revenue").percent, row("community", "paid_ftd").actual], [3000, 12, null]);
});

test("Scout: цифра берётся из инструмента, чужим не отвечает, проблемы данных видит только разработчик", async () => {
  const seenTools: string[][] = [];
  const model: Model = async ({ messages, tools }) => {
    seenTools.push((tools as { name: string }[]).map((t) => t.name));
    const last = messages[messages.length - 1];
    if (typeof last.content === "string") return { content: [{ type: "tool_use", id: "t1", name: "get_kpi_progress", input: { month: "2026-12" } }] };
    const result = JSON.parse((last.content as { content: string }[])[0].content) as { rows: { scope: string; metric: string; actual: number; target: number }[] };
    const row = result.rows.find((r) => r.scope === "community_com" && r.metric === "ftd")!;
    return { content: [{ type: "text", text: `FTD COM: ${row.actual} из ${row.target}` }] };
  };
  const direct = await answer("Как идёт план по FTD?", [], "viewer", "test", model, "2026-12-29");
  assert.deepEqual([direct.text, direct.tools], ["FTD COM: 60 из 77", ["get_kpi_progress"]]);
  assert.ok(!seenTools[0].includes("get_data_issues"));

  process.env.SLACK_ALERT_USER_ID = "UDEV";
  process.env.SCOUT_ALLOWED_USERS = "UBOSS, UOTHER";
  assert.deepEqual([roleFor("UDEV"), roleFor("UBOSS"), roleFor("UNOBODY"), roleFor("")], ["developer", "viewer", null, null]);
  const posts: [string, string, string | undefined][] = [];
  const post = async (channel: string, text: string, thread?: string) => void posts.push([channel, text, thread]);
  const ask: Ask = (q, h, r, a) => answer(q, h, r, a, model, "2026-12-29");
  await handleEvent({ type: "app_mention", user: "UBOSS", channel: "C1", ts: "10.1", text: "<@UBOT> как идёт план по FTD?" }, ask, post);
  await handleEvent({ type: "message", channel_type: "im", user: "UNOBODY", channel: "D1", ts: "10.2", text: "дай цифры" }, ask, post);
  await handleEvent({ type: "message", channel_type: "im", bot_id: "B1", user: "UBOSS", channel: "D1", ts: "10.3", text: "эхо" }, ask, post);
  await handleEvent({ type: "message", channel_type: "channel", user: "UBOSS", channel: "C1", ts: "10.4", text: "разговор не с ботом" }, ask, post);
  assert.deepEqual(posts.map((p) => [p[0], p[2]]), [["C1", "10.1"], ["D1", undefined]]);
  assert.equal(posts[0][1], "FTD COM: 60 из 77");
  assert.match(posts[1][1], /нет разрешения/);

  // Экзамен запускается командой, и только разработчиком.
  const ran: string[] = [];
  const fakeExam = async (selector: string) => (ran.push(selector), "*Экзамен: сдано 2 из 2*");
  await handleEvent({ type: "message", channel_type: "im", user: "UDEV", channel: "D9", ts: "11.1", text: "Экзамен ловушки" }, ask, post, fakeExam);
  await handleEvent({ type: "message", channel_type: "im", user: "UDEV", channel: "D9", ts: "11.2", text: "exam" }, ask, post, fakeExam);
  assert.deepEqual(ran, ["ловушки", "all"]);
  assert.match(posts[posts.length - 1][1], /сдано 2 из 2/);
  const before = posts.length;
  await handleEvent({ type: "message", channel_type: "im", user: "UBOSS", channel: "D8", ts: "11.3", text: "экзамен" }, ask, post, fakeExam);
  assert.deepEqual([ran.length, posts.length], [2, before + 1], "не разработчику команда недоступна: вопрос уходит обычным путём");

  // Схемы инструментов для агента: обязательные поля, перечисления, числа.
  const shape = toZodShape({ required: ["from"], properties: { from: { type: "string" }, group_by: { type: "string", enum: ["geo", "month"] }, days: { type: "number" } } });
  assert.ok(shape.from.safeParse("2026-12-01").success && !shape.from.safeParse(undefined).success);
  assert.ok(shape.group_by.safeParse(undefined).success && shape.group_by.safeParse("geo").success && !shape.group_by.safeParse("week").success);
  assert.ok(shape.days.safeParse(7).success && !shape.days.safeParse("7").success);
});

test("экзамен: числа читаются в любой записи, эталоны считаются, оценка ставится", async () => {
  assert.ok(hasNumber("Доход 16 429,39 €", 16429.39) && hasNumber("16,429.39 EUR", 16429.39) && hasNumber("около 16429 евро", 16429.39));
  assert.ok(hasNumber("FTD: *90* из 133", 90) && hasNumber("минус −1 776 €", -1776) && !hasNumber("FTD 91", 90) && !hasNumber("за 2026 год", 26));
  assert.ok(numbersIn("28 800 € и 159 FTD").includes(28800));
  assert.deepEqual(gradeByCode("FTD 60, источник Voonix", { numbers: [60, [1, 2]], mentions: [/voonix/i], forbids: [/keitaro/i] }), ["нет числа 1 или 2"]);

  assert.deepEqual(["ДА", "Да.", "**ДА**", "да, выполнено", "НЕТ", "Дальше неясно", ""].map(parseVerdict), [true, true, true, true, false, false, false]);

  // Каждый эталон методички вычисляется на текущей базе без ошибок.
  for (const q of QUESTIONS) await q.expect("2026-12-29");
  assert.ok(new Set(QUESTIONS.map((q) => q.id)).size === QUESTIONS.length && QUESTIONS.length >= 25);

  const d01 = QUESTIONS.find((q) => q.id === "D01")!;
  const right = await sql<{ v: string }>("select sum(ftd) as v from voonix_facts_daily where site_group = 'Community' and date between '2026-12-01' and '2026-12-31'");
  const judge = async () => ({ ok: true, why: "" });
  const good = await examine(d01, async () => ({ text: `FTD: ${right[0].v}, источник Voonix`, tools: ["get_metric"] }), judge, "2026-12-29");
  const invented = await examine(d01, async () => ({ text: `FTD: ${right[0].v}, источник Voonix`, tools: [] }), judge, "2026-12-29");
  const wrong = await examine(d01, async () => ({ text: "FTD: 5, источник Voonix", tools: ["get_metric"] }), judge, "2026-12-29");
  assert.deepEqual([good.ok, invented.ok, wrong.ok], [true, false, false]);

  const first = await runExam("t1:D01,K03", async (question) => ({ text: question.includes("январь") ? "159 FTD и 28 800 €" : "не знаю", tools: ["get_kpi_progress"] }), judge, "2026-12-29");
  assert.deepEqual(first, { total: 2, passed: 1 });
  assert.equal(await runExam("t1:D01,K03", async () => ({ text: "", tools: [] }), judge, "2026-12-29"), null, "прогон с той же меткой не повторяется");
});

test("период, который источник покрывает не целиком, не выдаётся за полный и не считается расхождением", async () => {
  await sql("delete from voonix_facts_daily");
  await sql("delete from community_facts_daily");
  const v = await startRun("voonix");
  await loadRows({ sourceId: "voonix", table: "voonix_facts_daily", dateColumn: "date", tracked: [] }, v, mapEarnings([25, 26, 27, 28, 29, 30].map((d) => ({ date: `2026-11-${d}`, site_id: 9, site_name: "COM", site_group: "Community", campaignid: 1, campaign_label: "x", signups: 5, FTD: 3, total_income: 10 }))), null);
  await finishRun(v, true, {}, "ok");
  const c = await startRun("community_daily");
  await loadRows({ sourceId: "community_daily", table: "community_facts_daily", dateColumn: "date", tracked: [] }, c, [1, 10, 20, 30].map((d) => ({ row_key: `2026-11-${d}|A`, date: `2026-11-${String(d).padStart(2, "0")}`, community: "A", geo: "LT", regs: 20, ftd: 15, revenue_eur: 100 })), null);
  await finishRun(c, true, {}, "ok");
  const [nov] = await answerMetric("ftd", "community", "2026-11-01", "2026-11-30", "2026-12-29");
  assert.deepEqual([nov.value, nov.coverage?.from, nov.coverage?.covers_period, nov.check?.verdict], [18, "2026-11-25", false, "период покрыт не полностью, сверка невозможна"]);
  const [tail] = await answerMetric("ftd", "community", "2026-11-25", "2026-11-30", "2026-12-29");
  assert.deepEqual([tail.value, tail.coverage?.covers_period], [18, true]);
});

test("расход комьюнити: незаполненная колонка не выдаётся за нулевой расход", async () => {
  await sql("delete from community_facts_daily");
  const rows = [["2026-11-10", 1800], ["2026-12-10", 0], ["2026-12-20", 0]].map(([d, spend]) => ({ row_key: `${d}|A`, date: String(d), community: "A", geo: "LT", regs: 1, ftd: 0, revenue_eur: 0, spend_eur: Number(spend) }));
  await loadRows({ sourceId: "community_daily", table: "community_facts_daily", dateColumn: "date", tracked: [] }, await startRun("community_daily"), rows, null);
  const [dec] = await answerMetric("spend", "community", "2026-12-01", "2026-12-31", "2026-12-29");
  assert.equal(dec.value, 442.47);
  assert.match(dec.warnings[0], /не заполнен/);
  const [nov] = await answerMetric("spend", "community", "2026-11-01", "2026-11-30", "2026-12-29");
  assert.deepEqual([nov.value, nov.warnings], [2233.9, []]);
});

test("рассылки Mailchimp: письма, открытия и доля открытий по аудиториям", async () => {
  await sql("delete from mailchimp_campaigns");
  await sql("delete from mailchimp_audience_daily");
  await loadRows({ sourceId: "mailchimp", table: "mailchimp_audience_daily", dateColumn: "date", tracked: [] }, await startRun("mailchimp"), [{ row_key: "2026-12-29|L1", date: "2026-12-29", list_id: "L1", name: "Lazybuguru LT", members: 20000, unsubscribed: 300, cleaned: 50 }], null);
  await loadRows({ sourceId: "mailchimp", table: "mailchimp_campaigns", dateColumn: "send_date", tracked: [] }, await startRun("mailchimp"), [
    { row_key: "c1", list_id: "L1", title: "Friday", subject: "s", send_date: "2026-12-05", emails_sent: 10000, unique_opens: 2500, unique_clicks: 300, unsubscribed: 12, bounces: 5 },
    { row_key: "c2", list_id: "L1", title: "Monday", subject: "s", send_date: "2026-12-12", emails_sent: 10000, unique_opens: 3500, unique_clicks: 100, unsubscribed: 8, bounces: 5 },
    { row_key: "c3", list_id: "L1", title: "Old", subject: "s", send_date: "2026-11-12", emails_sent: 999, unique_opens: 1, unique_clicks: 0, unsubscribed: 0, bounces: 0 },
  ], null);
  const call = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_mailchimp", arguments: { from: "2026-12-01", to: "2026-12-31" } } }, "viewer", "t");
  const out = JSON.parse((call as { result: { content: { text: string }[] } }).result.content[0].text);
  assert.deepEqual([out.rows.length, out.rows[0].key, Number(out.rows[0].emails_sent), Number(out.rows[0].open_rate_pct), Number(out.rows[0].click_rate_pct), Number(out.rows[0].campaigns)], [1, "Lazybuguru LT", 20000, 30, 2, 2]);
  assert.deepEqual([out.audiences_now[0].members, out.invoices_eur.length, out.coverage.campaigns_from], [20000, 1, "2026-11-12"]);
});
