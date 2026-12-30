import { answer, claudeModel, type Turn } from "./scout.js";
import { answerWithSdk } from "./scout-sdk.js";
import { runExam } from "./exam/run.js";
import { sql } from "./lib/db.js";
import type { Role } from "./mcp.js";

/**
 * Scout в Slack через Socket Mode: сервис сам открывает соединение со Slack,
 * поэтому наружу ничего открывать не нужно.
 */

type SlackEvent = { type: string; subtype?: string; bot_id?: string; user?: string; text?: string; channel?: string; channel_type?: string; ts?: string; thread_ts?: string };

const env = (name: string) => process.env[name]?.trim() ?? "";

async function slack(method: string, token: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(`https://slack.com/api/${method}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const data = (await response.json()) as Record<string, unknown>;
  if (!data.ok) throw new Error(`Slack ${method}: ${String(data.error)}`);
  return data;
}

/** Кому бот отвечает и с какой ролью. Разработчик видит ещё и проблемы данных. */
export function roleFor(user: string): Role | null {
  const developer = env("SLACK_ALERT_USER_ID");
  if (user !== "" && user === developer) return "developer";
  const allowed = env("SCOUT_ALLOWED_USERS").split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes(user) ? "viewer" : null;
}

const threads = new Map<string, Turn[]>();
const seen = new Set<string>();

/** Тот, кто отвечает на вопрос: модель через API или агент по токену подписки. */
export type Ask = (question: string, history: Turn[], role: Role, actor: string) => Promise<{ text: string; tools: string[] }>;

/** Прогон экзамена по команде разработчика: возвращает текст отчёта для Slack. */
export type Exam = (selector: string, ask: Ask) => Promise<string>;

export const examReport: Exam = async (selector, ask) => {
  const label = `s${Date.now()}:${selector}`;
  const result = await runExam(label, ask);
  if (!result || result.total === 0) return "Под такой запрос в методичке нет вопросов. Можно написать «экзамен», «экзамен ловушки» или «экзамен D01,K02».";
  const failed = await sql<{ question_id: string; question: string; reasons: string }>("select question_id, question, reasons from exam_results where run_label = $1 and not ok order by id", [label]);
  const head = `*Экзамен: сдано ${result.passed} из ${result.total}*`;
  if (failed.length === 0) return `${head}\nПровалов нет.`;
  return `${head}\n${failed.map((f) => `• *${f.question_id}* ${f.question}\n   ${f.reasons.slice(0, 300)}`).join("\n")}`;
};

export async function handleEvent(event: SlackEvent, ask: Ask, post: (channel: string, text: string, threadTs?: string) => Promise<void>, exam: Exam = examReport): Promise<void> {
  const direct = event.type === "message" && event.channel_type === "im";
  if (!(direct || event.type === "app_mention")) return;
  if (event.bot_id || event.subtype || !event.user || !event.channel || !event.ts) return;
  const question = (event.text ?? "").replace(/<@[A-Z0-9]+>/g, "").trim();
  if (question === "") return;
  // В канале отвечаем в треде, в личке — в том же треде, если он есть.
  const threadTs = direct ? event.thread_ts : (event.thread_ts ?? event.ts);
  const role = roleFor(event.user);
  if (!role) {
    await post(event.channel, "У меня пока нет разрешения отвечать вам. Доступ выдаёт Stanislav.", threadTs);
    return;
  }
  // Команда разработчика: «экзамен», «экзамен ловушки», «экзамен D01,K02».
  const command = /^(?:экзамен|exam)(?:\s+(.+))?$/i.exec(question);
  if (command && role === "developer") {
    const selector = (command[1] ?? "all").trim().toLowerCase();
    await post(event.channel, `Запускаю экзамен (${selector === "all" ? "вся методичка" : selector}). Это несколько минут, отчёт пришлю сюда.`, threadTs);
    try {
      await post(event.channel, await exam(selector === "all" ? "all" : selector, ask), threadTs);
    } catch (error) {
      await post(event.channel, `Экзамен прервался: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`, threadTs);
    }
    return;
  }
  const key = `${event.channel}:${event.thread_ts ?? (direct ? "im" : event.ts)}`;
  const history = threads.get(key) ?? [];
  try {
    const result = await ask(question, history, role, `slack:${event.user}`);
    await post(event.channel, result.text, threadTs);
    // Помним только вопросы и ответы, без промежуточных вызовов: цифры каждый раз берутся заново.
    threads.set(key, [...history, { role: "user", content: question }, { role: "assistant", content: result.text }].slice(-12) as Turn[]);
    if (threads.size > 500) threads.delete(threads.keys().next().value as string);
  } catch (error) {
    console.error("scout:", error instanceof Error ? error.message : error);
    await post(event.channel, "Не получилось ответить: сбой при обращении к модели или к данным. Разработчик увидит это в логах.", threadTs);
  }
}

export function startScout(): void {
  const botToken = env("SCOUT_BOT_TOKEN");
  const appToken = env("SCOUT_APP_TOKEN");
  // Ключ API имеет приоритет; без него работаем по токену подписки через Agent SDK.
  const model = claudeModel();
  const byToken = env("CLAUDE_CODE_OAUTH_TOKEN") !== "";
  if (botToken === "" || appToken === "" || (!model && !byToken)) {
    console.log("scout: не запущен — нужны SCOUT_BOT_TOKEN, SCOUT_APP_TOKEN и один из двух: CLAUDE_CODE_OAUTH_TOKEN или ANTHROPIC_API_KEY");
    return;
  }
  const ask: Ask = model ? (question, history, role, actor) => answer(question, history, role, actor, model) : answerWithSdk;
  console.log(`scout: модель подключена ${model ? "по ключу API" : "по токену подписки"}`);
  const post = async (channel: string, text: string, threadTs?: string) => {
    await slack("chat.postMessage", botToken, { channel, text: text.slice(0, 3900), thread_ts: threadTs, unfurl_links: false });
  };
  const connect = async () => {
    try {
      const opened = await slack("apps.connections.open", appToken, {});
      const socket = new WebSocket(String(opened.url));
      socket.addEventListener("open", () => console.log("scout: на связи со Slack"));
      socket.addEventListener("message", (message) => {
        const envelope = JSON.parse(String(message.data)) as { type?: string; envelope_id?: string; payload?: { event_id?: string; event?: SlackEvent } };
        if (envelope.type === "disconnect") return socket.close();
        if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        const event = envelope.payload?.event;
        const id = envelope.payload?.event_id;
        if (envelope.type !== "events_api" || !event || !id || seen.has(id)) return;
        seen.add(id);
        if (seen.size > 2000) seen.delete(seen.values().next().value as string);
        void handleEvent(event, ask, post).catch((error) => console.error("scout:", error instanceof Error ? error.message : error));
      });
      socket.addEventListener("close", () => setTimeout(connect, 3_000));
      socket.addEventListener("error", () => socket.close());
    } catch (error) {
      console.error("scout: нет связи со Slack —", error instanceof Error ? error.message : error);
      setTimeout(connect, 30_000);
    }
  };
  void connect();
}
