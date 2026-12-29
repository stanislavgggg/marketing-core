import { sql } from "./lib/db.js";

export type IssueKind = "freshness" | "sync_failed" | "structure" | "gap" | "duplicate" | "new_value" | "reconcile";

type IssueInput = {
  sourceId: string | null;
  kind: IssueKind;
  severity: "warning" | "error";
  /** Что отличает эту проблему от других того же вида в том же источнике. */
  key: string;
  title: string;
  expected: string;
  actual: string;
  details: Record<string, unknown>;
};

/** Открывает проблему или обновляет уже открытую. Возвращает её отпечаток. */
export async function raiseIssue(input: IssueInput): Promise<string> {
  const fingerprint = `${input.sourceId ?? "-"}:${input.kind}:${input.key}`;
  const open = await sql<{ id: number }>("select id from data_issues where fingerprint = $1 and status = 'open'", [fingerprint]);
  if (open.length > 0) {
    await sql("update data_issues set last_seen = now(), actual = $2, details = $3::jsonb, severity = $4 where id = $1", [open[0].id, input.actual, JSON.stringify(input.details), input.severity]);
  } else {
    await sql(
      "insert into data_issues (fingerprint, source_id, check_kind, severity, title, expected, actual, details) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)",
      [fingerprint, input.sourceId, input.kind, input.severity, input.title, input.expected, input.actual, JSON.stringify(input.details)],
    );
  }
  return fingerprint;
}

/** Закрывает проблемы указанных видов, которых в этот раз не нашли: значит, их починили. */
export async function resolveIssues(sourceId: string | null, kinds: IssueKind[], stillOpen: string[]): Promise<void> {
  const rows = await sql<{ id: number; fingerprint: string }>(
    `select id, fingerprint from data_issues where status = 'open' and check_kind = any($1::text[]) and ${sourceId === null ? "source_id is null" : "source_id = $2"}`,
    sourceId === null ? [kinds] : [kinds, sourceId],
  );
  for (const row of rows) {
    if (!stillOpen.includes(row.fingerprint)) await sql("update data_issues set status = 'resolved', resolved_at = now() where id = $1", [row.id]);
  }
}

const iso = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? "").slice(0, 10));

/** Таблица фактов каждого источника и на сколько дней его данные могут отставать от сегодня. */
const DATA: Record<string, { table: string; where: string; maxLagDays: number; daily: boolean }> = {
  mb_daily: { table: "mb_facts_daily", where: "true", maxLagDays: 4, daily: false },
  mb_admiral: { table: "spend_model_daily", where: "client = 'admiral'", maxLagDays: 5, daily: false },
  mb_cbet: { table: "spend_model_daily", where: "client = 'cbet'", maxLagDays: 5, daily: false },
  keitaro: { table: "keitaro_facts_daily", where: "true", maxLagDays: 2, daily: true },
  community_daily: { table: "community_facts_daily", where: "true", maxLagDays: 2, daily: true },
  tg_joins: { table: "tg_joins_daily", where: "true", maxLagDays: 3, daily: true },
  voonix: { table: "voonix_facts_daily", where: "true", maxLagDays: 3, daily: true },
};

async function checkSyncs(): Promise<void> {
  const sources = await sql<{ id: string; title: string; stale_after_hours: number }>("select id, title, stale_after_hours from sources where enabled order by id");
  for (const source of sources) {
    const active: string[] = [];
    const last = (await sql<{ ok: boolean | null; message: string; started_at: Date | string }>("select ok, message, started_at from sync_runs where source_id = $1 and finished_at is not null order by started_at desc limit 1", [source.id]))[0];
    const lastOk = (await sql<{ at: Date | string | null }>("select max(finished_at) as at from sync_runs where source_id = $1 and ok", [source.id]))[0]?.at ?? null;
    if (last && last.ok === false) {
      active.push(await raiseIssue({ sourceId: source.id, kind: "sync_failed", severity: "error", key: "last", title: `${source.title}: загрузка не прошла`, expected: "успешная загрузка", actual: last.message, details: {} }));
    }
    const hours = lastOk === null ? null : (Date.now() - new Date(lastOk).getTime()) / 3_600_000;
    if (hours === null || hours > Number(source.stale_after_hours)) {
      active.push(
        await raiseIssue({
          sourceId: source.id,
          kind: "freshness",
          severity: "error",
          key: "sync",
          title: `${source.title}: данные давно не обновлялись`,
          expected: `успешная загрузка не старше ${source.stale_after_hours} ч`,
          actual: hours === null ? "успешных загрузок не было" : `последняя ${Math.round(hours)} ч назад`,
          details: {},
        }),
      );
    }
    await resolveIssues(source.id, ["sync_failed", "freshness"], active);
  }
}

async function checkGaps(today: string): Promise<void> {
  for (const [sourceId, data] of Object.entries(DATA)) {
    const enabled = await sql("select 1 from sources where id = $1 and enabled", [sourceId]);
    if (enabled.length === 0) continue;
    const active: string[] = [];
    const range = (await sql<{ lo: unknown; hi: unknown }>(`select min(date) as lo, max(date) as hi from ${data.table} where ${data.where}`))[0];
    if (range?.hi) {
      const hi = iso(range.hi);
      const lag = Math.round((Date.parse(today) - Date.parse(hi)) / 86_400_000);
      if (lag > data.maxLagDays) {
        active.push(await raiseIssue({ sourceId, kind: "gap", severity: "warning", key: "tail", title: `${sourceId}: в источнике нет свежих строк`, expected: `последняя дата не старше ${data.maxLagDays} дн.`, actual: `последняя дата ${hi}, это ${lag} дн. назад`, details: {} }));
      }
      // Целые месяцы без единой строки между первой и последней датой.
      const months = new Set((await sql<{ m: string }>(`select distinct to_char(date, 'YYYY-MM') as m from ${data.table} where ${data.where}`)).map((r) => r.m));
      const missing: string[] = [];
      const cursor = new Date(`${iso(range.lo).slice(0, 7)}-01T00:00:00Z`);
      while (cursor.toISOString().slice(0, 7) <= hi.slice(0, 7)) {
        const month = cursor.toISOString().slice(0, 7);
        if (!months.has(month)) missing.push(month);
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }
      if (missing.length > 0) {
        active.push(await raiseIssue({ sourceId, kind: "gap", severity: "warning", key: "months", title: `${sourceId}: есть месяцы без данных`, expected: "данные за каждый месяц периода", actual: `нет данных за ${missing.join(", ")}`, details: { months: missing } }));
      }
      if (data.daily) {
        const days = new Set((await sql<{ d: unknown }>(`select distinct date as d from ${data.table} where ${data.where} and date >= $1`, [new Date(Date.parse(hi) - 13 * 86_400_000).toISOString().slice(0, 10)])).map((r) => iso(r.d)));
        const lost: string[] = [];
        for (let i = 13; i >= 1; i -= 1) {
          const day = new Date(Date.parse(hi) - i * 86_400_000).toISOString().slice(0, 10);
          if (day >= iso(range.lo) && !days.has(day)) lost.push(day);
        }
        if (lost.length > 0) {
          active.push(await raiseIssue({ sourceId, kind: "gap", severity: "warning", key: "days", title: `${sourceId}: пропущены дни`, expected: "строки за каждый день", actual: `нет данных за ${lost.join(", ")}`, details: { days: lost } }));
        }
      }
    }
    await resolveIssues(sourceId, ["gap"], active);
  }
}

/** Одно и то же название, записанное по-разному: «RoyalPartners» и «Royal Partners». */
async function checkSpellings(): Promise<void> {
  const active: string[] = [];
  for (const field of ["affiliate_partner", "brand", "fb_partner"]) {
    const values = await sql<{ v: string; n: number | string }>(`select ${field} as v, count(*) as n from mb_facts_daily where ${field} <> '' group by ${field}`);
    const groups = new Map<string, { v: string; n: number }[]>();
    for (const row of values) {
      const norm = row.v.toLowerCase().replace(/[^a-z0-9а-я]/gi, "");
      groups.set(norm, [...(groups.get(norm) ?? []), { v: row.v, n: Number(row.n) }]);
    }
    for (const [norm, variants] of groups) {
      if (variants.length < 2) continue;
      const known = await sql("select 1 from aliases where kind = $1 and raw = any($2::text[])", [field, variants.map((v) => v.v)]);
      if (known.length >= variants.length - 1) continue;
      active.push(
        await raiseIssue({
          sourceId: "mb_daily",
          kind: "new_value",
          severity: "warning",
          key: `${field}:${norm}`,
          title: `Daily: одно значение записано по-разному (${field})`,
          expected: "одно написание",
          actual: variants.map((v) => `«${v.v}» × ${v.n}`).join(", "),
          details: { field, variants },
        }),
      );
    }
  }
  await resolveIssues("mb_daily", ["new_value"], active);
}

/** Регистрации по одним и тем же кампаниям в ручной таблице и в Keitaro должны быть близки. */
async function checkReconcile(today: string): Promise<void> {
  const active: string[] = [];
  const months = [today.slice(0, 7), new Date(Date.parse(`${today.slice(0, 7)}-01`) - 86_400_000).toISOString().slice(0, 7)];
  for (const month of months) {
    const rows = await sql<{ campaign: string; sheet: number | string; tracker: number | string }>(
      `select m.campaign, m.regs as sheet, k.regs as tracker from
         (select lower(campaign) as campaign, sum(regs) as regs from mb_facts_daily where to_char(date, 'YYYY-MM') = $1 group by 1) m
         join (select lower(campaign) as campaign, sum(regs) as regs from keitaro_facts_daily where to_char(date, 'YYYY-MM') = $1 group by 1) k using (campaign)`,
      [month],
    );
    for (const row of rows) {
      const sheet = Number(row.sheet);
      const tracker = Number(row.tracker);
      const diff = Math.abs(sheet - tracker);
      if (diff <= 5 || diff <= Math.max(sheet, tracker) * 0.1) continue;
      active.push(
        await raiseIssue({
          sourceId: null,
          kind: "reconcile",
          severity: "warning",
          key: `regs:${month}:${row.campaign}`,
          title: `Регистрации расходятся: Daily и Keitaro, ${month}`,
          expected: `Keitaro: ${tracker}`,
          actual: `Daily: ${sheet}`,
          details: { month, campaign: row.campaign, sheet, tracker },
        }),
      );
    }
  }
  await resolveIssues(null, ["reconcile"], active);
}

/** Справочник названий: трекеры комьюнити в Voonix без проекта и названия, у которых проектов несколько. */
async function checkTrackerDirectory(today: string): Promise<void> {
  if ((await sql("select 1 from tracker_directory limit 1")).length === 0) return;
  const since = new Date(Date.parse(today) - 35 * 86_400_000).toISOString().slice(0, 10);
  const unknown = await sql<{ label: string; site: string; regs: number | string; ftd: number | string; revenue: number | string }>(
    `select v.label, min(v.site) as site, sum(v.regs) as regs, sum(v.ftd) as ftd, round(sum(v.revenue_eur), 2) as revenue
     from voonix_facts_daily v left join tracker_projects p on p.name_key = lower(v.label)
     where v.site_group = 'Community' and v.date >= $1 and p.name_key is null
     group by v.label having sum(v.regs) > 0 or sum(v.ftd) > 0 or sum(v.revenue_eur) <> 0
     order by sum(v.regs) desc, sum(v.revenue_eur) desc`,
    [since],
  );
  const active: string[] = [];
  if (unknown.length > 0) {
    const regs = unknown.reduce((a, r) => a + Number(r.regs), 0);
    const ftd = unknown.reduce((a, r) => a + Number(r.ftd), 0);
    active.push(
      await raiseIssue({
        sourceId: "voonix",
        kind: "new_value",
        severity: "warning",
        // Отпечаток зависит от набора названий: появился новый трекер — придёт новое сообщение.
        key: `unmapped:${unknown.map((r) => r.label.toLowerCase()).sort().join(",")}`.slice(0, 400),
        title: "Voonix: трекеры комьюнити, которых нет в справочнике названий",
        expected: "каждый трекер с результатом записан в COM Tracker naming",
        actual: `${unknown.length} названий за 35 дней: ${regs} регистраций, ${ftd} FTD без проекта. Крупнейшие: ${unknown.slice(0, 5).map((r) => `${r.label || "(без названия)"} — ${r.regs} рег.`).join("; ")}`,
        details: { trackers: unknown.slice(0, 50) },
      }),
    );
  }
  await resolveIssues("voonix", ["new_value"], active);

  const mixed = await sql<{ name: string; projects: string }>(
    "select min(voonix_name) as name, string_agg(distinct project, ' / ') as projects from tracker_directory group by lower(voonix_name) having count(distinct lower(project)) > 1 order by 1",
  );
  const activeDir: string[] = [];
  if (mixed.length > 0) {
    activeDir.push(
      await raiseIssue({
        sourceId: "tracker_naming",
        kind: "new_value",
        severity: "warning",
        key: `mixed:${mixed.map((r) => r.name.toLowerCase()).join(",")}`.slice(0, 400),
        title: "Справочник названий: одно название трекера записано на разные проекты",
        expected: "у названия трекера один проект",
        actual: mixed.slice(0, 6).map((r) => `${r.name}: ${r.projects}`).join("; "),
        details: { names: mixed },
      }),
    );
  }
  await resolveIssues("tracker_naming", ["new_value"], activeDir);
}

export async function runChecks(today = new Date().toISOString().slice(0, 10)): Promise<{ open: number }> {
  await checkSyncs();
  await checkGaps(today);
  await checkSpellings();
  await checkReconcile(today);
  await checkTrackerDirectory(today);
  const open = await sql<{ n: number | string }>("select count(*) as n from data_issues where status = 'open'");
  return { open: Number(open[0].n) };
}
