-- Комьюнити: главным источником регистраций, FTD и дохода становится Voonix (группа сайтов «Community»:
-- COM — Telegram и остальное комьюнити, MAIL — рассылки). Таблица комьюнити сама берёт цифры из Voonix
-- и покрывает только сайт COM, поэтому она идёт сверкой и сравнивается с этой же частью Voonix.
ALTER TABLE metric_sources ADD COLUMN IF NOT EXISTS compare_as TEXT;

UPDATE metric_sources SET master = 'voonix_community', check_with = 'community_daily', compare_as = 'voonix_com', tolerance_pct = 2, tolerance_abs = 2,
  note = 'Вся ветка комьюнити по Voonix: сайты COM и MAIL (рассылки). Сверка: таблица комьюнити против сайта COM в Voonix — рассылок в таблице нет.'
WHERE branch = 'community' AND metric IN ('regs', 'ftd', 'revenue');
-- Таблица копирует Voonix, поэтому допуск только на задержку обновления.
UPDATE metric_sources SET tolerance_abs = 1 WHERE branch = 'community' AND metric = 'ftd';
UPDATE metric_sources SET tolerance_abs = 3 WHERE branch = 'community' AND metric = 'regs';
UPDATE metric_sources SET tolerance_abs = 5 WHERE branch = 'community' AND metric = 'revenue';
