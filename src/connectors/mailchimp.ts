import type { Row } from "../lib/load.js";

type Json = Record<string, unknown>;

async function call(path: string): Promise<Json> {
  const key = process.env.MAILCHIMP_API_KEY?.trim() ?? "";
  const server = process.env.MAILCHIMP_SERVER?.trim() || key.split("-")[1] || "";
  if (key === "" || server === "") throw new Error("MAILCHIMP_API_KEY не задан");
  const response = await fetch(`https://${server}.api.mailchimp.com/3.0/${path}`, {
    headers: { Authorization: `Basic ${Buffer.from(`core:${key}`).toString("base64")}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Mailchimp ответил ${response.status} на ${path.split("?")[0]}`);
  return (await response.json()) as Json;
}

const num = (value: unknown) => Math.round(Number(value) || 0);

/** Снимок аудиторий на сегодня: только счётчики, без адресов подписчиков. */
export async function fetchAudiences(today: string): Promise<Row[]> {
  const body = await call("lists?count=200&fields=lists.id,lists.name,lists.stats.member_count,lists.stats.unsubscribe_count,lists.stats.cleaned_count");
  return ((body.lists as Json[]) ?? []).map((list) => {
    const stats = (list.stats as Json) ?? {};
    return { row_key: `${today}|${String(list.id)}`, date: today, list_id: String(list.id), name: String(list.name ?? ""), members: num(stats.member_count), unsubscribed: num(stats.unsubscribe_count), cleaned: num(stats.cleaned_count) };
  });
}

/** Отправленные рассылки с итогами: отправлено, открытия, клики, отписки, возвраты. */
export async function fetchCampaigns(since: string): Promise<Row[]> {
  const fields = "reports.id,reports.campaign_title,reports.subject_line,reports.list_id,reports.send_time,reports.emails_sent,reports.opens.unique_opens,reports.clicks.unique_clicks,reports.unsubscribed,reports.bounces";
  const rows: Row[] = [];
  for (let offset = 0; offset < 5000; offset += 200) {
    const body = await call(`reports?count=200&offset=${offset}&since_send_time=${since}T00:00:00Z&fields=${fields}`);
    const reports = (body.reports as Json[]) ?? [];
    for (const report of reports) {
      const bounces = (report.bounces as Json) ?? {};
      rows.push({
        row_key: String(report.id),
        list_id: String(report.list_id ?? ""),
        title: String(report.campaign_title ?? ""),
        subject: String(report.subject_line ?? ""),
        send_date: report.send_time ? String(report.send_time).slice(0, 10) : null,
        emails_sent: num(report.emails_sent),
        unique_opens: num((report.opens as Json)?.unique_opens),
        unique_clicks: num((report.clicks as Json)?.unique_clicks),
        unsubscribed: num(report.unsubscribed),
        bounces: num(bounces.hard_bounces) + num(bounces.soft_bounces) + num(bounces.syntax_errors),
      });
    }
    if (reports.length < 200) break;
  }
  return rows;
}
