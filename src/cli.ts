import { runChecks } from "./checks.js";
import { closeDb, sql } from "./lib/db.js";
import { notifyNewIssues } from "./slack.js";
import { CONNECTORS, runSource } from "./sync.js";

// npm run sync            — обновить все включённые источники
// npm run sync -- keitaro — обновить один
// npm run checks          — прогнать проверки и отправить уведомления
const [command, only] = process.argv.slice(2);
try {
  if (command === "sync") {
    const enabled = (await sql<{ id: string }>("select id from sources where enabled order by id")).map((r) => r.id);
    for (const id of only ? [only] : enabled.filter((id) => id in CONNECTORS)) {
      const result = await runSource(id);
      console.log(`${id}: ${result.ok ? "ok" : "ОШИБКА"} — ${result.message}`);
    }
  } else if (command === "checks") {
    console.log(await runChecks(), await notifyNewIssues());
  } else {
    console.log("команды: sync [источник], checks");
  }
} finally {
  await closeDb();
}
