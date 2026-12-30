import { timingSafeEqual } from "node:crypto";
import { sql } from "./lib/db.js";
import { answerMetric, listRules } from "./metrics.js";

export type Role = "viewer" | "developer";

/** Ключ в заголовке определяет роль. Неизвестный ключ не получает ничего. */
export function roleForKey(key: string): Role | null {
  const match = (expected: string | undefined) => {
    const value = expected?.trim() ?? "";
    if (value === "" || value.length !== key.length) return false;
    return timingSafeEqual(Buffer.from(value), Buffer.from(key));
  };
  if (match(process.env.MCP_KEY_DEVELOPER)) return "developer";
  if (match(process.env.MCP_KEY_VIEWER)) return "viewer";
  return null;
}

const period = {
  from: { type: "string", description: "Начало периода, ГГГГ-ММ-ДД" },
  to: { type: "string", description: "Конец периода включительно, ГГГГ-ММ-ДД" },
};

type Tool = { name: string; description: string; roles: Role[]; inputSchema: Record<string, unknown>; run: (args: Record<string, unknown>) => Promise<unknown> };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function range(args: Record<string, unknown>): [string, string] {
  const from = String(args.from ?? "");
  const to = String(args.to ?? "");
  if (!DATE.test(from) || !DATE.test(to)) throw new Error("from и to нужны в формате ГГГГ-ММ-ДД");
  return [from, to];
}
function pick(args: Record<string, unknown>, allowed: Record<string, string>, fallback: string): string {
  const value = String(args.group_by ?? fallback);
  if (!(value in allowed)) throw new Error(`group_by: допустимо ${Object.keys(allowed).join(", ")}`);
  return allowed[value];
}

/** Состояние источников: когда обновлялись и по какую дату есть данные. Прикладывается к каждому ответу. */
export async function dataStatus(ids?: string[]) {
  const rows = await sql<Record<string, unknown>>(
    `select s.id, s.title, s.branch, s.enabled, s.stale_after_hours,
       (select max(finished_at) from sync_runs r where r.source_id = s.id and r.ok) as last_ok_sync,
       (select count(*) from data_issues i where i.source_id = s.id and i.status = 'open') as open_issues
     from sources s ${ids ? "where s.id = any($1::text[])" : ""} order by s.branch, s.id`,
    ids ? [ids] : [],
  );
  return rows.map((row) => {
    const last = row.last_ok_sync ? new Date(String(row.last_ok_sync)) : null;
    const hours = last ? (Date.now() - last.getTime()) / 3_600_000 : null;
    return {
      source: row.id,
      title: row.title,
      branch: row.branch,
      enabled: row.enabled,
      last_ok_sync: last ? last.toISOString() : null,
      stale: !row.enabled ? null : hours === null || hours > Number(row.stale_after_hours),
      has_open_issues: Number(row.open_issues) > 0,
    };
  });
}

const TOOLS: Tool[] = [
  {
    name: "get_data_status",
    description: "Какие источники подключены, когда каждый обновлялся и можно ли ему сейчас верить.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", properties: {} },
    run: async () => ({ sources: await dataStatus() }),
  },
  {
    name: "get_metric",
    description: "Главный способ узнать цифру: клики, расход, регистрации, FTD, доход или прирост подписчиков за период. Отвечает только из главного источника этой метрики и сообщает, сходится ли он с источником для сверки. Если verdict «расходится», цифру нужно назвать спорной.",
    roles: ["viewer", "developer"],
    inputSchema: {
      type: "object",
      required: ["metric", "from", "to"],
      properties: { ...period, metric: { type: "string", enum: ["clicks", "spend", "regs", "ftd", "revenue", "subscribers_change"] }, branch: { type: "string", enum: ["media_buying", "community"], description: "Без ветки вернутся обе по отдельности: складывать их нельзя, источники разные." } },
    },
    run: async (args) => {
      const [from, to] = range(args);
      const branch = args.branch ? String(args.branch) : null;
      const answers = await answerMetric(String(args.metric ?? ""), branch, from, to);
      const sources = [...new Set(answers.flatMap((a) => [a.source, a.check?.source]).filter((s): s is string => Boolean(s)))];
      const ids = sources.map((s) => ({ keitaro_mb: "keitaro", mb_tables: "mb_daily", voonix_community: "voonix", voonix_com: "voonix", community_spend: "community_daily" })[s] ?? s);
      return { answers, money: "EUR", data_status: await dataStatus([...new Set([...ids, ...(sources.includes("mb_tables") ? ["mb_admiral", "mb_cbet"] : [])])]) };
    },
  },
  {
    name: "get_metric_sources",
    description: "Какому источнику верить по каждой метрике: главный источник, чем он сверяется, допуск и утверждено ли это правило.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", properties: {} },
    run: async () => ({ rules: await listRules() }),
  },
  {
    name: "get_media_buying",
    description: "Прямые кампании (Meta CPA) из таблицы Daily: расход, визиты, регистрации, FTD, доход. Деньги в EUR и USD.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", required: ["from", "to"], properties: { ...period, group_by: { type: "string", enum: ["total", "month", "manager", "geo", "brand", "affiliate_partner", "campaign"] } } },
    run: async (args) => {
      const [from, to] = range(args);
      // Бренды и партнёры показываются в едином написании: варианты («RoyalPartners» и «Royal Partners») склеены через aliases.
      const group = pick(args, { total: "'все'", month: "to_char(date, 'YYYY-MM')", manager: "manager", geo: "geo", brand: "coalesce((select canonical from aliases where kind = 'brand' and raw = m.brand), m.brand)", affiliate_partner: "coalesce((select canonical from aliases where kind = 'affiliate_partner' and raw = m.affiliate_partner), m.affiliate_partner)", campaign: "campaign" }, "total");
      const rows = await sql(
        `select ${group} as key, round(sum(cost_usd), 2) as cost_usd, round(sum(cost_eur), 2) as cost_eur, sum(visits) as visits, sum(regs) as regs, sum(ftd) as ftd,
           round(sum(revenue_usd), 2) as revenue_usd, round(sum(revenue_eur), 2) as revenue_eur,
           case when sum(ftd) > 0 then round(sum(cost_usd) / sum(ftd), 2) end as cpa_usd, case when sum(ftd) > 0 then round(sum(cost_eur) / sum(ftd), 2) end as cpa_eur
         from mb_facts_daily m where date between $1 and $2 group by 1 order by sum(cost_usd) desc limit 200`,
        [from, to],
      );
      return { period: { from, to }, rows, note: "Расход включает комиссию агентства. Таблица ведётся вручную.", data_status: await dataStatus(["mb_daily"]) };
    },
  },
  {
    name: "get_spend_model",
    description: "Клиенты на spend-модели (Admiral, CBET): расход, клики, установки по дням или итогом.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", required: ["from", "to"], properties: { ...period, group_by: { type: "string", enum: ["client", "month", "day"] } } },
    run: async (args) => {
      const [from, to] = range(args);
      const group = pick(args, { client: "client", month: "client || ' ' || to_char(date, 'YYYY-MM')", day: "client || ' ' || to_char(date, 'YYYY-MM-DD')" }, "client");
      const rows = await sql(
        `select ${group} as key, round(sum(cost_usd), 2) as cost_usd, round(sum(cost_eur), 2) as cost_eur, sum(clicks) as clicks, sum(installs) as installs,
           case when sum(installs) > 0 then round(sum(cost_usd) / sum(installs), 2) end as cpi_usd
         from spend_model_daily where date between $1 and $2 group by 1 order by 1 limit 400`,
        [from, to],
      );
      return { period: { from, to }, rows, data_status: await dataStatus(["mb_admiral", "mb_cbet"]) };
    },
  },
  {
    name: "get_keitaro",
    description: "Трекер Keitaro: клики, уникальные клики, регистрации и депозиты по кампаниям, группам или источникам трафика.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", required: ["from", "to"], properties: { ...period, group_by: { type: "string", enum: ["total", "campaign", "campaign_group", "traffic_source", "day"] } } },
    run: async (args) => {
      const [from, to] = range(args);
      const group = pick(args, { total: "'все'", campaign: "campaign", campaign_group: "campaign_group", traffic_source: "traffic_source", day: "to_char(date, 'YYYY-MM-DD')" }, "total");
      const rows = await sql(
        `select ${group} as key, sum(clicks) as clicks, sum(unique_clicks) as unique_clicks, sum(regs) as regs, sum(deposits) as deposits
         from keitaro_facts_daily where date between $1 and $2 group by 1 order by sum(clicks) desc limit 200`,
        [from, to],
      );
      return { period: { from, to }, rows, note: "Клики полные. Регистрации и депозиты есть только по кампаниям с настроенными постбеками, расход в Keitaro не ведётся.", data_status: await dataStatus(["keitaro"]) };
    },
  },
  {
    name: "get_community",
    description: "Комьюнити (Telegram-каналы): подписчики, прирост, регистрации, FTD, доход и расход в EUR.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", required: ["from", "to"], properties: { ...period, group_by: { type: "string", enum: ["community", "geo", "month", "total"] } } },
    run: async (args) => {
      const [from, to] = range(args);
      const group = pick(args, { total: "'все'", community: "community", geo: "geo", month: "to_char(date, 'YYYY-MM')" }, "community");
      const rows = await sql(
        `select ${group} as key, sum(delta_subs) as subscribers_change, sum(regs) as regs, sum(ftd) as ftd, round(sum(revenue_eur), 2) as revenue_eur, round(sum(spend_eur), 2) as spend_eur
         from community_facts_daily where date between $1 and $2 group by 1 order by sum(revenue_eur) desc limit 200`,
        [from, to],
      );
      const latest = await sql("select community, geo, subscribers, date from community_facts_daily c where date = (select max(date) from community_facts_daily where community = c.community and subscribers is not null) order by subscribers desc nulls last");
      return { period: { from, to }, rows, subscribers_now: latest, data_status: await dataStatus(["community_daily"]) };
    },
  },
  {
    name: "get_mailchimp",
    description: "Email-рассылки из Mailchimp: сколько писем отправлено, уникальные открытия и клики, open rate и click rate, отписки и возвраты — по аудиториям, по рассылкам или по месяцам; размер аудиторий сейчас; счета за сервис. Результат рассылок в деньгах (регистрации, FTD, доход) здесь нет: он в Voonix, сайт MAIL (get_voonix).",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", required: ["from", "to"], properties: { ...period, group_by: { type: "string", enum: ["audience", "campaign", "month", "total"] } } },
    run: async (args) => {
      const [from, to] = range(args);
      const group = pick(args, { total: "'все'", audience: "coalesce(a.name, c.list_id)", campaign: "c.send_date::text || ' · ' || coalesce(nullif(c.title, ''), c.subject)", month: "to_char(c.send_date, 'YYYY-MM')" }, "audience");
      const rows = await sql(
        `select ${group} as key, count(*) as campaigns, sum(c.emails_sent) as emails_sent, sum(c.unique_opens) as unique_opens, sum(c.unique_clicks) as unique_clicks,
           case when sum(c.emails_sent) > 0 then round(100.0 * sum(c.unique_opens) / sum(c.emails_sent), 1) end as open_rate_pct,
           case when sum(c.emails_sent) > 0 then round(100.0 * sum(c.unique_clicks) / sum(c.emails_sent), 2) end as click_rate_pct,
           sum(c.unsubscribed) as unsubscribed, sum(c.bounces) as bounces
         from mailchimp_campaigns c
         left join (select distinct on (list_id) list_id, name from mailchimp_audience_daily order by list_id, date desc) a on a.list_id = c.list_id
         where c.send_date between $1 and $2 group by 1 order by sum(c.emails_sent) desc limit 200`,
        [from, to],
      );
      const audiences = await sql("select distinct on (list_id) name, members, unsubscribed, cleaned, date from mailchimp_audience_daily order by list_id, date desc");
      const invoices = await sql("select date, amount_eur, note from service_invoices where service = 'mailchimp' and date between $1 and $2 order by date", [from, to]);
      const span = (await sql<{ lo: unknown; hi: unknown }>("select min(send_date) as lo, max(send_date) as hi from mailchimp_campaigns"))[0];
      const day = (value: unknown) => (value ? (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10) : null);
      return {
        period: { from, to },
        rows,
        audiences_now: audiences,
        invoices_eur: invoices,
        coverage: { campaigns_from: day(span?.lo), campaigns_to: day(span?.hi) },
        note: "Open rate и click rate считаются от числа отправленных писем по уникальным открытиям и кликам. Открытия занижены или завышены защитой почты (Apple Mail), это оценка. Размер аудитории известен только с даты подключения ядра, истории раньше нет.",
        data_status: await dataStatus(["mailchimp"]),
      };
    },
  },
  {
    name: "get_voonix",
    description: "Результаты по данным Voonix: клики, регистрации, FTD, депозиты и доход в EUR. Умеет делить комьюнити по проектам и типам активности (Telegram, рассылки) через справочник названий трекеров. Итоговые цифры по веткам брать через get_metric; этот инструмент — для разбивки.",
    roles: ["viewer", "developer"],
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      properties: {
        ...period,
        group_by: { type: "string", enum: ["project", "activity_type", "site", "site_group", "advertiser", "tracker", "month", "total"] },
        site_group: { type: "string", description: "Группа сайтов в Voonix. «Community» — ветка комьюнити (по умолчанию), «all» — вся компания." },
      },
    },
    run: async (args) => {
      const [from, to] = range(args);
      const group = pick(args, { total: "'все'", project: "v.project", activity_type: "v.activity_type", site: "v.site", site_group: "v.site_group", advertiser: "v.advertiser", tracker: "v.label", month: "to_char(v.date, 'YYYY-MM')" }, "project");
      const siteGroup = String(args.site_group ?? "Community");
      const rows = await sql(
        `select ${group} as key, sum(v.clicks) as clicks, sum(v.regs) as regs, sum(v.ftd) as ftd, round(sum(v.deposits_eur), 2) as deposits_eur, round(sum(v.revenue_eur), 2) as revenue_eur
         from voonix_with_project v
         where v.date between $1 and $2 and ($3 = 'all' or v.site_group = $3)
         group by 1 order by sum(v.revenue_eur) desc limit 200`,
        [from, to, siteGroup],
      );
      return { period: { from, to }, site_group: siteGroup, rows, data_status: await dataStatus(["voonix", "tracker_naming"]) };
    },
  },
  {
    name: "get_kpi_progress",
    description: "Выполняется ли план: цели (KPI) на месяц и факт на сегодня. Факт по FTD и доходу комьюнити берётся из Voonix. У цели есть статус: «disputed» значит, что в команде называли разные цифры, — об этом нужно сказать.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", required: ["month"], properties: { month: { type: "string", description: "Месяц, ГГГГ-ММ" } } },
    run: async (args) => {
      const month = String(args.month ?? "");
      if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("month нужен в формате ГГГГ-ММ");
      const from = `${month}-01`;
      const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0));
      const to = end.toISOString().slice(0, 10);
      const sites: Record<string, string> = { community: "true", community_com: "site = 'COM'", community_mail: "site = 'MAIL'" };
      const columns: Record<string, string> = { ftd: "sum(ftd)", revenue: "round(sum(revenue_eur), 2)" };
      const last = (await sql<{ d: unknown }>("select max(date) as d from voonix_facts_daily where site_group = 'Community' and date between $1 and $2", [from, to]))[0]?.d;
      const lastDay = last ? (last instanceof Date ? last.toISOString() : String(last)).slice(0, 10) : null;
      const targets = await sql<{ scope: string; metric: string; target: string | number; status: string; source: string; note: string }>("select scope, metric, target, status, source, note from kpi_targets where month = $1 order by scope, metric", [from]);
      const rows = [];
      for (const t of targets) {
        let actual: number | null = null;
        if (sites[t.scope] && columns[t.metric]) {
          const v = (await sql<{ v: string | number | null }>(`select ${columns[t.metric]} as v from voonix_facts_daily where site_group = 'Community' and ${sites[t.scope]} and date between $1 and $2`, [from, to]))[0]?.v;
          actual = v === null || v === undefined ? 0 : Number(v);
        }
        const target = Number(t.target);
        rows.push({ scope: t.scope, metric: t.metric, target, actual, percent: actual === null || target === 0 ? null : Math.round((actual / target) * 1000) / 10, target_status: t.status, source: t.source, note: actual === null ? `${t.note} Факт по этой цели в ядро не загружается.`.trim() : t.note });
      }
      return { month, days_in_month: end.getUTCDate(), fact_through: lastDay, money: "EUR", rows, data_status: await dataStatus(["voonix"]) };
    },
  },
  {
    name: "get_recent_changes",
    description: "Что изменилось в уже загруженных данных задним числом: какая цифра, за какую дату, было и стало.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", properties: { days: { type: "number", description: "За сколько последних дней, по умолчанию 7" }, source: { type: "string" } } },
    run: async (args) => {
      const days = Math.min(Math.max(Number(args.days) || 7, 1), 90);
      const source = args.source ? String(args.source) : null;
      const rows = await sql(
        `select source_id, table_name, fact_date, row_key, field, old_value, new_value, detected_at from change_log
         where detected_at > now() - make_interval(days => $1) and ($2::text is null or source_id = $2) order by detected_at desc limit 300`,
        [days, source],
      );
      return { days, changes: rows };
    },
  },
  {
    name: "get_metric_passports",
    description: "Словарь метрик: как в компании определены FTD, Revenue, Retention, Spend, ROAS и откуда они берутся.",
    roles: ["viewer", "developer"],
    inputSchema: { type: "object", properties: {} },
    run: async () => ({ passports: await sql("select slug, title, version, status, definition, formula, source, period, currency, not_to_confuse, open_questions_json from concept_passports where status <> 'archived' order by sort_order, version desc") }),
  },
  {
    name: "get_data_issues",
    description: "Открытые проблемы в данных: сбои загрузки, устаревшие источники, пропуски, дубли, расхождения. Только для разработчика.",
    roles: ["developer"],
    inputSchema: { type: "object", properties: {} },
    run: async () => ({ issues: await sql("select source_id, check_kind, severity, title, expected, actual, details, first_seen, last_seen from data_issues where status = 'open' order by severity, first_seen") }),
  },
];

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

export async function handleMcp(body: Rpc, role: Role, actor: string): Promise<unknown> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: body.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: body.id ?? null, error: { code, message } });
  if (body.method === "initialize") return reply({ protocolVersion: "2024-11-05", serverInfo: { name: "marketing-core", version: "0.1.0" }, capabilities: { tools: {} } });
  if (body.method === "notifications/initialized") return null;
  if (body.method === "tools/list") return reply({ tools: TOOLS.filter((t) => t.roles.includes(role)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (body.method === "tools/call") {
    const name = String(body.params?.name ?? "");
    const args = (body.params?.arguments as Record<string, unknown>) ?? {};
    const tool = TOOLS.find((t) => t.name === name);
    // Инструмент, недоступный роли, выглядит так же, как несуществующий.
    if (!tool || !tool.roles.includes(role)) return fail(-32602, `нет инструмента ${name}`);
    try {
      const result = await tool.run(args);
      await sql("insert into mcp_audit (actor, role, tool, args, ok) values ($1, $2, $3, $4::jsonb, true)", [actor, role, name, JSON.stringify(args)]);
      return reply({ content: [{ type: "text", text: JSON.stringify(result) }] });
    } catch (error) {
      await sql("insert into mcp_audit (actor, role, tool, args, ok) values ($1, $2, $3, $4::jsonb, false)", [actor, role, name, JSON.stringify(args)]);
      return reply({ isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] });
    }
  }
  return fail(-32601, `нет метода ${body.method ?? ""}`);
}
