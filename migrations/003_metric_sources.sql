-- Какому источнику верить. У каждой метрики в каждой ветке один главный источник:
-- бот отвечает только из него. Второй источник, если он есть, служит для сверки.
CREATE TABLE IF NOT EXISTS metric_sources (
  metric TEXT NOT NULL CHECK (metric IN ('clicks', 'spend', 'regs', 'ftd', 'revenue', 'subscribers_change')),
  branch TEXT NOT NULL CHECK (branch IN ('media_buying', 'community', 'all')),
  -- имена запросов из src/metrics.ts
  master TEXT NOT NULL,
  check_with TEXT,
  -- расхождение считается нормальным, если оно не больше любого из двух порогов
  tolerance_pct NUMERIC(5, 2) NOT NULL DEFAULT 10,
  tolerance_abs NUMERIC(12, 2) NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (metric, branch)
);

INSERT INTO metric_sources (metric, branch, master, check_with, tolerance_pct, tolerance_abs, note) VALUES
  ('clicks', 'all', 'keitaro', NULL, 0, 0, 'Клики есть только в трекере. Кампании, идущие через Voluum, сюда пока не входят.'),
  ('spend', 'media_buying', 'mb_tables', NULL, 0, 0, 'Daily (с комиссией агентства) плюс Admiral и CBET. Ведётся вручную, сверить пока нечем.'),
  ('regs', 'media_buying', 'mb_daily', 'keitaro_mb', 10, 5, 'Keitaro видит регистрации только по кампаниям с постбеками.'),
  ('ftd', 'media_buying', 'mb_daily', NULL, 0, 0, 'FTD вносятся в Daily по отчётам партнёрок. Депозиты в Keitaro неполные, для сверки не годятся.'),
  ('revenue', 'media_buying', 'mb_daily', NULL, 0, 0, 'Доход вносится в Daily по отчётам партнёрок.'),
  ('spend', 'community', 'community_daily', NULL, 0, 0, 'Расход из таблицы комьюнити. Прямой выгрузки из Meta нет.'),
  ('regs', 'community', 'community_daily', 'voonix', 5, 3, 'Таблица комьюнити сама берёт эти цифры из Voonix; сверка включится, когда подключим Voonix.'),
  ('ftd', 'community', 'community_daily', 'voonix', 5, 1, 'То же.'),
  ('revenue', 'community', 'community_daily', 'voonix', 3, 5, 'Voonix пересчитывает доход задним числом, поэтому допуск небольшой, но не нулевой.'),
  ('subscribers_change', 'community', 'community_daily', 'tg_joins', 10, 10, 'Прирост подписчиков против вступлений минус выходы из TG Tracker.')
ON CONFLICT DO NOTHING;
