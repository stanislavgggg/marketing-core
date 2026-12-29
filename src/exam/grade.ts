/** Проверка ответа кодом: есть ли в тексте нужные числа и слова. */

/** Все числа из текста. Запись «16 429,39», «16,429.39» и «16429» читается одинаково. */
export function numbersIn(text: string): number[] {
  const found = new Set<number>();
  for (const raw of text.match(/-?\d[\d\s\u00a0\u202f.,]*\d|-?\d/g) ?? []) {
    const token = raw.replace(/[\s\u00a0\u202f]/g, "").replace(/[.,]$/, "");
    const variants = new Set<string>();
    variants.add(token.replace(/[.,]/g, "")); // все знаки — разделители тысяч
    const last = Math.max(token.lastIndexOf(","), token.lastIndexOf("."));
    if (last > 0) variants.add(`${token.slice(0, last).replace(/[.,]/g, "")}.${token.slice(last + 1)}`); // последний знак — дробная часть
    for (const v of variants) {
      const n = Number(v);
      if (Number.isFinite(n)) found.add(n);
    }
  }
  // В тексте минус часто пишут длинным тире или словом, поэтому отрицательные числа ищем и без знака.
  return [...found];
}

export function hasNumber(text: string, expected: number): boolean {
  const tolerance = Math.max(0.6, Math.abs(expected) * 0.005);
  return numbersIn(text.replace(/[−–—]/g, "-")).some((n) => Math.abs(n - expected) <= tolerance || Math.abs(Math.abs(n) - Math.abs(expected)) <= tolerance);
}

export type Expectation = {
  /** Числа, каждое из которых должно быть в ответе. Массив внутри — допустимые варианты одного числа. */
  numbers?: (number | number[])[];
  /** Каждое выражение должно найтись в ответе. */
  mentions?: RegExp[];
  /** Ни одно не должно найтись. */
  forbids?: RegExp[];
  /** Требование, которое проверяет вторая модель: «в ответе сказано, что…». */
  judge?: string;
};

export function gradeByCode(answer: string, expect: Expectation): string[] {
  const problems: string[] = [];
  for (const item of expect.numbers ?? []) {
    const options = Array.isArray(item) ? item : [item];
    if (!options.some((n) => hasNumber(answer, n))) problems.push(`нет числа ${options.join(" или ")}`);
  }
  for (const pattern of expect.mentions ?? []) if (!pattern.test(answer)) problems.push(`не сказано: ${pattern.source}`);
  for (const pattern of expect.forbids ?? []) if (pattern.test(answer)) problems.push(`лишнее: ${pattern.source}`);
  return problems;
}
