import type { Row } from "../lib/load.js";

type Json = Record<string, unknown>;

function config() {
  const url = (process.env.KEITARO_URL?.trim() ?? "").replace(/\/+$/, "");
  const key = process.env.KEITARO_API_KEY?.trim() ?? "";
  if (url === "" || key === "") throw new Error("KEITARO_URL и KEITARO_API_KEY не заданы");
  return { url, key };
}

async function call(path: string, body?: unknown): Promise<unknown> {
  const { url, key } = config();
  // Только чтение: списки и построение отчёта. Ничего в трекере не меняем.
  const response = await fetch(`${url}/admin_api/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Api-Key": key, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Keitaro ответил ${response.status} на ${path}`);
  return response.json();
}

const num = (value: unknown) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

/** Собирает строки день × кампания из ответа отчёта. Вынесено отдельно, чтобы проверять без сети. */
export function mapReport(rows: Json[], campaigns: Json[], groups: Json[], sources: Json[]): Row[] {
  const groupName = new Map(groups.map((g) => [Number(g.id), String(g.name ?? "")]));
  const sourceName = new Map(sources.map((s) => [Number(s.id), String(s.name ?? "")]));
  const byId = new Map(campaigns.map((c) => [Number(c.id), c]));
  return rows
    .filter((row) => row.day && row.campaign_id !== undefined && row.campaign_id !== null)
    .map((row) => {
      const id = Number(row.campaign_id);
      const campaign = byId.get(id);
      return {
        row_key: `${String(row.day)}|${id}`,
        date: String(row.day),
        campaign_id: id,
        campaign: String(row.campaign ?? campaign?.name ?? ""),
        campaign_group: campaign ? (groupName.get(Number(campaign.group_id)) ?? "") : "",
        traffic_source: campaign ? (sourceName.get(Number(campaign.traffic_source_id)) ?? "") : "",
        clicks: Math.round(num(row.clicks)),
        unique_clicks: Math.round(num(row.campaign_unique_clicks)),
        regs: Math.round(num(row.regs)),
        deposits: Math.round(num(row.deposits)),
        revenue: Math.round(num(row.revenue) * 100) / 100,
        cost: Math.round(num(row.cost) * 100) / 100,
      };
    });
}

export async function fetchKeitaro(from: string, to: string): Promise<Row[]> {
  const [campaigns, groups, sources] = (await Promise.all([call("campaigns"), call("groups?type=campaigns"), call("traffic_sources")])) as Json[][];
  const rows: Json[] = [];
  const limit = 5000;
  for (let offset = 0; offset < 200_000; offset += limit) {
    const page = (await call("report/build", {
      range: { from, to, timezone: process.env.KEITARO_TIMEZONE?.trim() || "Europe/Vilnius" },
      grouping: ["day", "campaign_id", "campaign"],
      metrics: ["clicks", "campaign_unique_clicks", "regs", "deposits", "revenue", "cost"],
      filters: [],
      sort: [{ name: "day", order: "ASC" }],
      limit,
      offset,
    })) as { rows?: Json[] };
    rows.push(...(page.rows ?? []));
    if ((page.rows ?? []).length < limit) break;
  }
  return mapReport(rows, campaigns, groups, sources);
}
