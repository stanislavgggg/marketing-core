import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { handleMcp, type Role } from "./mcp.js";
import { systemPrompt, type Turn } from "./scout.js";

/**
 * Scout на Claude Agent SDK: вход по токену подписки (CLAUDE_CODE_OAUTH_TOKEN, команда `claude setup-token`),
 * расход идёт с лимитов плана. Если задан ANTHROPIC_API_KEY, SDK берёт его, и расход идёт с баланса API.
 * Инструменты ядра подключаются внутри процесса; встроенные инструменты Claude Code (файлы, shell, сеть) выключены.
 */

type JsonSchema = { properties?: Record<string, { type?: string; enum?: string[]; description?: string }>; required?: string[] };

/** Схемы инструментов ядра простые (строки, числа, перечисления), поэтому переводятся в zod напрямую. */
export function toZodShape(schema: JsonSchema): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    let field: z.ZodTypeAny = prop.enum && prop.enum.length > 0 ? z.enum(prop.enum as [string, ...string[]]) : prop.type === "number" ? z.number() : z.string();
    if (prop.description) field = field.describe(prop.description);
    shape[name] = (schema.required ?? []).includes(name) ? field : field.optional();
  }
  return shape;
}

const SERVER = "core";
// Пустая папка: у агента нет ни файлов проекта, ни настроек, которые он мог бы подхватить.
const workdir = mkdtempSync(join(tmpdir(), "scout-"));

export async function answerWithSdk(question: string, history: Turn[], role: Role, actor: string, today = new Date().toISOString().slice(0, 10)): Promise<{ text: string; tools: string[] }> {
  const list = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, role, actor)) as { result: { tools: { name: string; description: string; inputSchema: JsonSchema }[] } };
  const used: string[] = [];
  const server = createSdkMcpServer({
    name: SERVER,
    version: "0.1.0",
    tools: list.result.tools.map((t) =>
      tool(t.name, t.description, toZodShape(t.inputSchema), async (args) => {
        used.push(t.name);
        const response = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: t.name, arguments: args as Record<string, unknown> } }, role, actor)) as { result?: { isError?: boolean; content?: { text: string }[] }; error?: { message: string } };
        const text = response.error ? response.error.message : (response.result?.content?.[0]?.text ?? "").slice(0, 30_000);
        return { content: [{ type: "text" as const, text }], isError: Boolean(response.error || response.result?.isError) };
      }),
    ),
  });
  const past = history.map((turn) => `${turn.role === "user" ? "Вопрос" : "Твой ответ"}: ${String(turn.content)}`).join("\n\n");
  const prompt = past === "" ? question : `Предыдущая часть разговора (цифры из неё не переиспользуй, запрашивай заново):\n\n${past}\n\nНовый вопрос: ${question}`;
  let text = "";
  let failure = "";
  for await (const message of query({
    prompt,
    options: {
      systemPrompt: systemPrompt(today),
      model: process.env.SCOUT_MODEL?.trim() || "opus",
      tools: [],
      mcpServers: { [SERVER]: server },
      allowedTools: list.result.tools.map((t) => `mcp__${SERVER}__${t.name}`),
      maxTurns: 16,
      settingSources: [],
      persistSession: false,
      cwd: workdir,
    },
  })) {
    if (message.type !== "result") continue;
    if (message.subtype === "success") text = message.result.trim();
    else failure = message.subtype;
  }
  if (failure === "error_max_turns") return { text: "Вопрос потребовал слишком много шагов, и я остановился, чтобы не выдать недопроверенный ответ. Сузьте период или спросите про одну метрику.", tools: used };
  if (failure !== "" || text === "") throw new Error(`агент не вернул ответ${failure ? `: ${failure}` : ""}`);
  return { text, tools: used };
}
