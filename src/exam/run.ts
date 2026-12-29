import { query } from "@anthropic-ai/claude-agent-sdk";
import { sql } from "../lib/db.js";
import type { Role } from "../mcp.js";
import type { Turn } from "../scout.js";
import { gradeByCode } from "./grade.js";
import { QUESTIONS, type Question } from "./questions.js";

export type Ask = (question: string, history: Turn[], role: Role, actor: string) => Promise<{ text: string; tools: string[] }>;
export type Judge = (question: string, answer: string, requirement: string) => Promise<{ ok: boolean; why: string }>;

/** Вторая модель проверяет то, что кодом не проверить: признал ли бот отсутствие данных, не сочинил ли причину. */
export const judgeWithSdk: Judge = async (question, answer, requirement) => {
  const prompt = `Ты проверяешь ответ бота. Вопрос пользователя:\n${question}\n\nОтвет бота:\n${answer}\n\nТребование к ответу:\n${requirement}\n\nВыполнено ли требование? Первая строка твоего ответа — одно слово: ДА или НЕТ. Вторая строка — причина одной фразой.`;
  let text = "";
  for await (const message of query({ prompt, options: { model: process.env.SCOUT_JUDGE_MODEL?.trim() || "sonnet", tools: [], maxTurns: 1, settingSources: [], persistSession: false, systemPrompt: "Ты строгий и точный экзаменатор. Оцениваешь только по тексту ответа." } })) {
    if (message.type === "result" && message.subtype === "success") text = message.result.trim();
  }
  const [first, ...rest] = text.split("\n");
  return { ok: parseVerdict(first ?? ""), why: rest.join(" ").trim().slice(0, 300) || (first ?? "").slice(0, 300) };
};

/** «ДА», «Да.», «**ДА**» — да; всё остальное — нет. Граница слова \\b в JavaScript кириллицу не понимает. */
export function parseVerdict(line: string): boolean {
  return /^[\s*_«"'`]*да(?![а-яёa-z])/i.test(line);
}

export async function examine(question: Question, ask: Ask, judge: Judge, today: string): Promise<{ ok: boolean; reasons: string[]; answer: string; tools: string[]; ms: number }> {
  const started = Date.now();
  const history: Turn[] = (question.before ?? []).flatMap((turn) => [{ role: "user" as const, content: turn.q }, { role: "assistant" as const, content: turn.a }]);
  let answer = "";
  let tools: string[] = [];
  try {
    const expect = await question.expect(today);
    const result = await ask(question.ask, history, "viewer", "exam");
    answer = result.text;
    tools = result.tools;
    const reasons = gradeByCode(answer, expect);
    // Ответ без единого обращения к ядру не может содержать проверенных цифр.
    if ((expect.numbers?.length ?? 0) > 0 && tools.length === 0) reasons.push("цифры названы без обращения к инструментам");
    if (expect.judge) {
      const verdict = await judge(question.ask, answer, expect.judge);
      if (!verdict.ok) reasons.push(`экзаменатор: ${verdict.why}`);
    }
    return { ok: reasons.length === 0, reasons, answer, tools, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, reasons: [`сбой: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`], answer, tools, ms: Date.now() - started };
  }
}

/**
 * Прогон экзамена. Метка вида «b1:D01-B03» или «b2:all»: имя прогона и что спрашивать
 * (all, название группы или список номеров через запятую). Один и тот же прогон дважды не выполняется.
 */
export async function runExam(label: string, ask: Ask, judge: Judge = judgeWithSdk, today = new Date().toISOString().slice(0, 10)): Promise<{ total: number; passed: number } | null> {
  if ((await sql("select 1 from exam_results where run_label = $1 limit 1", [label])).length > 0) return null;
  const selector = label.includes(":") ? label.slice(label.indexOf(":") + 1) : "all";
  const wanted = selector.split(",").map((s) => s.trim().toLowerCase());
  const list = QUESTIONS.filter((q) => selector === "all" || wanted.includes(q.id.toLowerCase()) || wanted.includes(q.group.toLowerCase()));
  console.log(`exam ${label}: вопросов ${list.length}`);
  let passed = 0;
  for (const question of list) {
    const result = await examine(question, ask, judge, today);
    if (result.ok) passed += 1;
    await sql("insert into exam_results (run_label, question_id, grp, question, ok, reasons, answer, tools, duration_ms) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [label, question.id, question.group, question.ask, result.ok, result.reasons.join("; "), result.answer, result.tools.join(","), result.ms]);
    console.log(`exam ${question.id} [${question.group}] ${result.ok ? "OK" : "FAIL"} ${Math.round(result.ms / 1000)}с — ${result.ok ? result.tools.join(",") : result.reasons.join("; ")}`);
    if (!result.ok) console.log(`exam ${question.id} ответ: ${result.answer.replace(/\s+/g, " ").slice(0, 600)}`);
  }
  console.log(`exam ${label}: сдано ${passed} из ${list.length}`);
  return { total: list.length, passed };
}
