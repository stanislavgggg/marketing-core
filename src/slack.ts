import { sql } from "./lib/db.js";

type Issue = { id: number; severity: string; title: string; expected: string; actual: string };

/**
 * Отправляет разработчику личное сообщение в Slack о новых проблемах в данных.
 * Каждая проблема уходит один раз; директору эти сообщения не приходят.
 */
export async function notifyNewIssues(): Promise<{ sent: number; skipped: string | null }> {
  const issues = await sql<Issue>("select id, severity, title, expected, actual from data_issues where status = 'open' and notified_at is null order by severity desc, id");
  if (issues.length === 0) return { sent: 0, skipped: null };
  const token = process.env.SLACK_BOT_TOKEN?.trim() ?? "";
  const user = process.env.SLACK_ALERT_USER_ID?.trim() ?? "";
  if (token === "" || user === "") return { sent: 0, skipped: "SLACK_BOT_TOKEN и SLACK_ALERT_USER_ID не заданы" };
  const lines = issues.slice(0, 20).map((i) => `${i.severity === "error" ? ":red_circle:" : ":large_yellow_circle:"} *${i.title}*\n      ожидалось: ${i.expected}\n      получено: ${i.actual}`);
  const more = issues.length > 20 ? `\n…и ещё ${issues.length - 20}` : "";
  const response = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: user, text: `Ядро маркетинга: новых проблем в данных — ${issues.length}\n\n${lines.join("\n\n")}${more}` }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!body.ok) return { sent: 0, skipped: `Slack отказал: ${body.error ?? response.status}` };
  await sql("update data_issues set notified_at = now() where id = any($1::bigint[])", [issues.map((i) => i.id)]);
  return { sent: issues.length, skipped: null };
}
