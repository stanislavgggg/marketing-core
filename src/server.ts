import { backfillKeitaro, backfillVoonix } from "./sync.js";
import { startScout } from "./slack-bot.js";
import { runExam } from "./exam/run.js";
import { answerWithSdk } from "./scout-sdk.js";
import { createServer } from "node:http";
import { runChecks } from "./checks.js";
import { sql } from "./lib/db.js";
import { handleMcp, roleForKey } from "./mcp.js";
import { notifyNewIssues } from "./slack.js";
import { dueSources, runSource } from "./sync.js";

let busy = false;

/** Раз в 10 минут: обновить источники, которым пора, прогнать проверки, сообщить о новых проблемах. */
async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    for (const id of await dueSources()) {
      const result = await runSource(id);
      console.log(`sync ${id}: ${result.ok ? "ok" : "ошибка"} — ${result.message}`);
    }
    const checks = await runChecks();
    const sent = await notifyNewIssues();
    console.log(`checks: открыто ${checks.open}, отправлено ${sent.sent}${sent.skipped ? ` (${sent.skipped})` : ""}`);
  } catch (error) {
    console.error("tick:", error);
  } finally {
    busy = false;
  }
}

const server = createServer(async (request, response) => {
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(body === null ? "" : JSON.stringify(body));
  };
  try {
    if (request.method === "GET" && request.url === "/health") {
      await sql("select 1");
      return send(200, { ok: true });
    }
    if (request.method === "POST" && request.url === "/mcp") {
      const key = (request.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const role = roleForKey(key);
      if (!role) return send(401, { error: "нужен ключ доступа" });
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += (chunk as Buffer).length;
        if (size > 200_000) return send(413, { error: "слишком большой запрос" });
        chunks.push(chunk as Buffer);
      }
      const result = await handleMcp(JSON.parse(Buffer.concat(chunks).toString("utf8")), role, role);
      return result === null ? send(202, null) : send(200, result);
    }
    return send(404, { error: "нет такого адреса" });
  } catch (error) {
    console.error(error);
    return send(500, { error: "внутренняя ошибка" });
  }
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, "0.0.0.0", () => {
  console.log(`marketing-core слушает порт ${port}`);
  startScout();
  if (process.env.SCHEDULER !== "off" && process.env.VOONIX_GATEWAY_KEY) setTimeout(() => void backfillVoonix().catch((error) => console.error("voonix история:", error instanceof Error ? error.message : error)), 90_000);
  if (process.env.SCHEDULER !== "off" && process.env.KEITARO_API_KEY) setTimeout(() => void backfillKeitaro().catch((error) => console.error("keitaro история:", error instanceof Error ? error.message : error)), 60_000);
  // Экзамен запускается меткой в переменной SCOUT_EXAM и идёт в фоне; прогон с той же меткой не повторяется.
  const exam = process.env.SCOUT_EXAM?.trim() ?? "";
  if (exam !== "" && (process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY)) {
    setTimeout(() => void runExam(exam, answerWithSdk).then((r) => r === null && console.log(`exam ${exam}: уже выполнялся, пропущен`)).catch((error) => console.error("exam:", error)), 60_000);
  }
  if (process.env.SCHEDULER !== "off") {
    void tick();
    setInterval(() => void tick(), 10 * 60_000);
  }
});
