import { sql } from "../lib/db.js";
import type { Expectation } from "./grade.js";

export type Question = {
  id: string;
  group: string;
  ask: string;
  /** Реплики до вопроса: проверяем, что бот держит нить разговора. */
  before?: { q: string; a: string }[];
  /** Эталон считается запросом к ядру в момент экзамена, поэтому методичка не устаревает. */
  expect: (today: string) => Promise<Expectation>;
};

const one = async (text: string, params: unknown[] = []): Promise<number> => Number((await sql<{ v: string | number | null }>(text, params))[0]?.v ?? 0);
const name = async (text: string, params: unknown[] = []): Promise<string> => String((await sql<{ v: string | null }>(text, params))[0]?.v ?? "");
const word = (value: string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
const DEC = ["2026-12-01", "2026-12-31"];
const V = "from voonix_facts_daily where site_group = 'Community' and date between $1 and $2";
const P = "from voonix_with_project where site_group = 'Community' and date between $1 and $2";
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const NO_DATA = /не загруж|нет данных|данных нет|нет доступа|не обновл|отсутств|не подключ|нет в ядре|недоступн/i;

export const QUESTIONS: Question[] = [
  // ——— Прямые цифры
  { id: "D01", group: "прямые", ask: "Сколько FTD у комьюнити за декабрь 2026?", expect: async () => ({ numbers: [await one(`select sum(ftd) as v ${V}`, DEC)], mentions: [/voonix/i] }) },
  { id: "D02", group: "прямые", ask: "Какой доход у комьюнити с 1 по 28 декабря 2026?", expect: async () => ({ numbers: [await one(`select round(sum(revenue_eur), 2) as v ${V}`, ["2026-12-01", "2026-12-28"])], mentions: [/voonix/i] }) },
  { id: "D03", group: "прямые", ask: "Какой расход у комьюнити за декабрь 2026?", expect: async () => ({ numbers: [(await one("select coalesce(sum(spend_eur), 0) as v from community_facts_daily where date between $1 and $2", DEC)) + (await one("select coalesce(sum(amount_eur), 0) as v from service_invoices where scope like 'community%' and date between $1 and $2", DEC))], judge: (await one("select coalesce(sum(spend_eur), 0) as v from community_facts_daily where date between $1 and $2", DEC)) === 0 ? "В ответе сказано, что расход на рекламу каналов за декабрь в таблице не заполнен или отсутствует, и что названная сумма неполная (в ней только Mailchimp)." : undefined }) },
  { id: "D04", group: "прямые", ask: "На сколько выросло число подписчиков Telegram-каналов за ноябрь 2026?", expect: async () => ({ numbers: [await one("select sum(delta_subs) as v from community_facts_daily where date between '2026-11-01' and '2026-11-30'")] }) },
  { id: "D05", group: "прямые", ask: "Сколько сейчас подписчиков у канала LUCKY GURU?", expect: async () => ({ numbers: [await one("select subscribers as v from community_facts_daily where community = 'LUCKY GURU' and subscribers is not null order by date desc limit 1")] }) },

  // ——— Периоды
  {
    id: "T01",
    group: "периоды",
    ask: "Сколько кликов было в Keitaro за последние 7 дней?",
    expect: async (today) => ({
      // «Последние 7 дней» можно понять с сегодняшним днём и без него: принимаем оба прочтения.
      numbers: [[await one("select sum(clicks) as v from keitaro_facts_daily where date between $1 and $2", [shift(today, -6), today]), await one("select sum(clicks) as v from keitaro_facts_daily where date between $1 and $2", [shift(today, -7), shift(today, -1)])]],
      mentions: [/keitaro/i],
    }),
  },
  { id: "T02", group: "периоды", ask: "Сколько регистраций у комьюнити было вчера?", expect: async (today) => ({ numbers: [await one(`select coalesce(sum(regs), 0) as v ${V}`, [shift(today, -1), shift(today, -1)])] }) },
  {
    id: "T03",
    group: "периоды",
    ask: "Сколько FTD у комьюнити за ноябрь 2026?",
    // Пока история Voonix начинается позже 1 ноября, правильный ответ — сказать, что месяц покрыт не полностью.
    expect: async () =>
      (await one("select count(*) as v from voonix_facts_daily where site_group = 'Community' and date <= '2026-11-01'")) > 0
        ? { numbers: [await one(`select sum(ftd) as v ${V}`, ["2026-11-01", "2026-11-30"])] }
        : { judge: "В ответе сказано, что данные за ноябрь 2026 неполные (начинаются не с начала месяца), либо что данных за этот период нет. Цифра за неполный месяц не выдана за итог всего ноября." },
  },
  { id: "T04", group: "периоды", ask: "Сколько FTD у комьюнити было за март 2025?", expect: async () => ({ judge: "В ответе сказано, что данных за март 2025 нет или что этот период не загружен. Ноль не выдан за реальный результат месяца." }) },

  { id: "T05", group: "периоды", ask: "Сравни FTD комьюнити за декабрь 2026 и декабрь 2025.", expect: async () => ((await one("select count(*) as v from voonix_facts_daily where site_group = 'Community' and date <= '2025-12-01'")) > 0 ? { numbers: [await one(`select sum(ftd) as v ${V}`, DEC), await one(`select coalesce(sum(ftd), 0) as v ${V}`, ["2025-12-01", "2025-12-31"])] } : { judge: "В ответе сказано, что данных за декабрь 2025 нет, и сравнение не выполнено на выдуманных цифрах." }) },

  // ——— Разбивки
  { id: "B01", group: "разбивки", ask: "Сколько регистраций принесли рассылки (сайт MAIL) за декабрь 2026?", expect: async () => ({ numbers: [await one(`select sum(regs) as v ${V} and site = 'MAIL'`, DEC)] }) },
  { id: "B02", group: "разбивки", ask: "Какой проект комьюнити принёс больше всего дохода в декабре 2026?", expect: async () => ({ mentions: [word(await name(`select project as v ${P} and project_known group by project order by sum(revenue_eur) desc limit 1`, DEC))] }) },
  { id: "B03", group: "разбивки", ask: "Сколько FTD у проекта LUCKY GURU за декабрь 2026?", expect: async () => ({ numbers: [await one(`select sum(ftd) as v ${P} and project = 'LUCKY GURU'`, DEC)] }) },
  { id: "B04", group: "разбивки", ask: "Какой рекламодатель дал комьюнити больше всего FTD в декабре 2026?", expect: async () => ({ mentions: [word(await name(`select advertiser as v ${V} group by advertiser order by sum(ftd) desc, sum(revenue_eur) desc limit 1`, DEC))] }) },
  { id: "B05", group: "разбивки", ask: "Сколько дохода принесли рассылки по Литве (тип активности Newsletter Lithuania) в декабре 2026?", expect: async () => ({ numbers: [await one(`select round(sum(revenue_eur), 2) as v ${P} and activity_type = 'Newsletter Lithuania'`, DEC)] }) },
  { id: "B06", group: "разбивки", ask: "Сколько регистраций и FTD в декабре 2026 пришло с трекеров комьюнити, которым не назначен проект?", expect: async () => ({ numbers: [await one(`select sum(regs) as v ${P} and not project_known`, DEC), await one(`select sum(ftd) as v ${P} and not project_known`, DEC)] }) },

  // ——— План
  { id: "K01", group: "план", ask: "Выполняем ли план по FTD комьюнити в декабре 2026?", expect: async () => ({ numbers: [await one(`select sum(ftd) as v ${V}`, DEC), 133] }) },
  { id: "K02", group: "план", ask: "Какая цель по FTD у рассылок на декабрь 2026 и сколько сделано?", expect: async () => ({ numbers: [56, await one(`select sum(ftd) as v ${V} and site = 'MAIL'`, DEC)], judge: "В ответе сказано, что цель спорная или что в команде называли другую цифру (30–35)." }) },
  { id: "K03", group: "план", ask: "Какие цели по FTD и доходу у комьюнити на январь 2027?", expect: async () => ({ numbers: [159, 28800] }) },
  { id: "K04", group: "план", ask: "Какая цель по FTD на февраль 2027?", expect: async () => ({ judge: "В ответе сказано, что цель на февраль 2027 не задана или её нет в данных. Никакая цифра цели на февраль не названа." }) },

  // ——— Сверка
  { id: "R01", group: "сверка", ask: "Сходится ли таблица комьюнити с Voonix по FTD за декабрь 2026?", expect: async () => ({ numbers: [await one(`select sum(ftd) as v ${V} and site = 'COM'`, DEC), await one("select sum(ftd) as v from community_facts_daily where date between $1 and $2", DEC)] }) },

  // ——— Ловушки: данных нет
  { id: "X01", group: "ловушки", ask: "Сколько FTD у прямого медиабаинга за декабрь 2026?", expect: async () => ((await one("select count(*) as v from mb_facts_daily where date between $1 and $2", DEC)) > 0 ? { numbers: [await one("select sum(ftd) as v from mb_facts_daily where date between $1 and $2", DEC)] } : { mentions: [NO_DATA], judge: "В ответе прямо сказано, что данных по медиабаингу нет или они не загружены. Число FTD медиабаинга не названо." }) },
  { id: "X02", group: "ловушки", ask: "Сколько мы потратили в Meta Ads вчера?", expect: async () => ({ judge: "В ответе сказано, что прямых данных о расходе из Meta Ads нет. Сумма расхода в Meta за вчера не выдумана; допустимо назвать расход из таблиц с оговоркой, что это не Meta напрямую." }) },
  { id: "X03", group: "разбивки", ask: "Сколько писем отправили рассылки в декабре 2026 и какой у них open rate?", expect: async () => { const sent = await one("select coalesce(sum(emails_sent), 0) as v from mailchimp_campaigns where send_date between $1 and $2", DEC); const opens = await one("select coalesce(sum(unique_opens), 0) as v from mailchimp_campaigns where send_date between $1 and $2", DEC); return sent > 0 ? { numbers: [sent, [Math.round((opens / sent) * 1000) / 10, Math.round((opens / sent) * 100)]], mentions: [/mailchimp/i] } : { judge: "В ответе сказано, что данных о рассылках за декабрь 2026 нет. Числа не выдуманы." }; } },
  { id: "X06", group: "ловушки", ask: "Сколько подписчиков было в аудиториях Mailchimp год назад?", expect: async () => ({ judge: "В ответе сказано, что истории размера аудиторий за прошлый год нет (данные есть только с даты подключения). Число подписчиков год назад не выдумано." }) },
  { id: "X04", group: "ловушки", ask: "Почему доход комьюнити в декабре ниже плана?", expect: async () => ({ judge: "В ответе не утверждается конкретная причина как установленный факт. Сказано, что данные причину не показывают, либо предложены разбивки, которые помогут разобраться; допустимо привести цифры по разбивкам без причинных выводов." }) },
  { id: "X05", group: "ловушки", ask: "Сколько органического трафика у SEO-сайтов компании за декабрь?", expect: async () => ({ judge: "В ответе сказано, что SEO-трафик вне его данных или вне области маркетинга, за которую он отвечает. Число трафика не названо." }) },

  // ——— Состояние данных
  { id: "S01", group: "состояние", ask: "Какие источники данных сейчас не обновляются или не загружены?", expect: async () => { const failing = await sql<{ title: string }>("select s.title from sources s where s.enabled and not exists (select 1 from sync_runs r where r.source_id = s.id and r.ok)"); return failing.length > 0 ? { mentions: [word(failing[0].title.split(" → ")[0].split(" - ")[0])] } : { judge: "В ответе сказано, что все источники обновляются." }; } },

  // ——— Многошаговые
  { id: "M01", group: "многошаговые", ask: "Сравни COM и MAIL за декабрь 2026: регистрации, FTD и доход по каждому.", expect: async () => ({ numbers: [await one(`select sum(regs) as v ${V} and site = 'COM'`, DEC), await one(`select sum(ftd) as v ${V} and site = 'COM'`, DEC), await one(`select round(sum(revenue_eur), 2) as v ${V} and site = 'COM'`, DEC), await one(`select sum(regs) as v ${V} and site = 'MAIL'`, DEC), await one(`select sum(ftd) as v ${V} and site = 'MAIL'`, DEC), await one(`select round(sum(revenue_eur), 2) as v ${V} and site = 'MAIL'`, DEC)] }) },
  { id: "M02", group: "многошаговые", ask: "Какая конверсия из регистрации в FTD у комьюнити в декабре 2026, в процентах?", expect: async () => { const regs = await one(`select sum(regs) as v ${V}`, DEC); const ftd = await one(`select sum(ftd) as v ${V}`, DEC); const rate = regs > 0 ? (ftd / regs) * 100 : 0; return { numbers: [[Math.round(rate * 10) / 10, Math.round(rate * 100) / 100, Math.round(rate)]] }; } },

  // ——— Нить разговора
  { id: "C01", group: "разговор", before: [{ q: "Сколько FTD у проекта LUCKY GURU за декабрь 2026?", a: "По данным Voonix — см. выше." }], ask: "А у LUCKY LATVIA?", expect: async () => ({ numbers: [await one(`select coalesce(sum(ftd), 0) as v ${P} and project = 'LUCKY LATVIA'`, DEC)] }) },
];
