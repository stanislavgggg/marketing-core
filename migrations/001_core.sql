-- Ядро данных маркетинга. Деньги хранятся в EUR; где источник в USD, рядом лежит исходная сумма.

-- ===== Служебный слой: источники, загрузки, изменения, проверки =====

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  branch TEXT NOT NULL CHECK (branch IN ('media_buying', 'community', 'shared')),
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('api', 'sheet')),
  -- как часто перечитывать и когда считать источник устаревшим
  schedule_hours INTEGER NOT NULL DEFAULT 24,
  stale_after_hours INTEGER NOT NULL DEFAULT 36,
  -- за сколько дней назад перечитывать, чтобы увидеть правки задним числом
  lookback_days INTEGER NOT NULL DEFAULT 35,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id BIGSERIAL PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  ok BOOLEAN,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_inserted INTEGER NOT NULL DEFAULT 0,
  rows_changed INTEGER NOT NULL DEFAULT 0,
  rows_removed INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sync_runs_source ON sync_runs (source_id, started_at DESC);

-- Что поменялось в уже загруженных данных: было и стало.
CREATE TABLE IF NOT EXISTS change_log (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT REFERENCES sync_runs(id),
  source_id TEXT NOT NULL REFERENCES sources(id),
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  fact_date DATE,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_change_log_source ON change_log (source_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_change_log_date ON change_log (fact_date);

-- Найденные проблемы в данных. Одна проблема = одна строка, пока не исчезнет.
CREATE TABLE IF NOT EXISTS data_issues (
  id BIGSERIAL PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  source_id TEXT REFERENCES sources(id),
  check_kind TEXT NOT NULL CHECK (check_kind IN ('freshness', 'sync_failed', 'structure', 'gap', 'duplicate', 'new_value', 'reconcile')),
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'error')),
  title TEXT NOT NULL,
  expected TEXT NOT NULL DEFAULT '',
  actual TEXT NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  notified_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_issue_open ON data_issues (fingerprint) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS fx_rates (
  date DATE PRIMARY KEY,
  usd_eur NUMERIC(10, 6) NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual'
);

CREATE TABLE IF NOT EXISTS mcp_audit (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor TEXT NOT NULL,
  role TEXT NOT NULL,
  tool TEXT NOT NULL,
  args JSONB NOT NULL DEFAULT '{}'::jsonb,
  ok BOOLEAN NOT NULL
);

-- Справочник: как одно и то же названо в разных источниках (партнёры, бренды, игры).
CREATE TABLE IF NOT EXISTS aliases (
  kind TEXT NOT NULL,
  raw TEXT NOT NULL,
  canonical TEXT NOT NULL,
  PRIMARY KEY (kind, raw)
);

-- ===== Медиабаинг =====

-- Таблица Media Buying Report, вкладка Daily. Ключа в таблице нет, поэтому ключ строки =
-- дата + кампания + бренд + лендинг + игра + порядковый номер среди одинаковых.
CREATE TABLE IF NOT EXISTS mb_facts_daily (
  row_key TEXT PRIMARY KEY,
  date DATE NOT NULL,
  manager TEXT NOT NULL DEFAULT '',
  fb_partner TEXT NOT NULL DEFAULT '',
  campaign TEXT NOT NULL DEFAULT '',
  affiliate_partner TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL DEFAULT '',
  landing TEXT NOT NULL DEFAULT '',
  vertical TEXT NOT NULL DEFAULT '',
  geo TEXT NOT NULL DEFAULT '',
  game TEXT NOT NULL DEFAULT '',
  ad_spend_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  fee_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  cost_eur NUMERIC(12, 2),
  visits INTEGER NOT NULL DEFAULT 0,
  regs INTEGER NOT NULL DEFAULT 0,
  ftd INTEGER NOT NULL DEFAULT 0,
  cpa_target_usd NUMERIC(12, 2),
  revenue_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  revenue_eur NUMERIC(12, 2),
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mb_date ON mb_facts_daily (date);
CREATE INDEX IF NOT EXISTS idx_mb_geo_brand ON mb_facts_daily (geo, brand, date);

-- Клиенты на spend-модели (Admiral, CBET): платят за расход, цель кампаний — установки.
CREATE TABLE IF NOT EXISTS spend_model_daily (
  row_key TEXT PRIMARY KEY,
  client TEXT NOT NULL,
  date DATE NOT NULL,
  geo TEXT NOT NULL DEFAULT '',
  manager TEXT NOT NULL DEFAULT '',
  -- в один день бывает несколько строк: по одной на PWA-домен
  pwa_domain TEXT NOT NULL DEFAULT '',
  cost_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  cost_eur NUMERIC(12, 2),
  clicks INTEGER NOT NULL DEFAULT 0,
  installs INTEGER NOT NULL DEFAULT 0,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_spend_model_date ON spend_model_daily (client, date);

-- Keitaro: день × кампания. Клики полные, регистрации и депозиты только там, где настроены постбеки.
CREATE TABLE IF NOT EXISTS keitaro_facts_daily (
  row_key TEXT PRIMARY KEY,
  date DATE NOT NULL,
  campaign_id INTEGER NOT NULL,
  campaign TEXT NOT NULL,
  campaign_group TEXT NOT NULL DEFAULT '',
  traffic_source TEXT NOT NULL DEFAULT '',
  clicks INTEGER NOT NULL DEFAULT 0,
  unique_clicks INTEGER NOT NULL DEFAULT 0,
  regs INTEGER NOT NULL DEFAULT 0,
  deposits INTEGER NOT NULL DEFAULT 0,
  revenue NUMERIC(12, 2) NOT NULL DEFAULT 0,
  cost NUMERIC(12, 2) NOT NULL DEFAULT 0,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_keitaro_date ON keitaro_facts_daily (date);

-- ===== Комьюнити =====

CREATE TABLE IF NOT EXISTS community_facts_daily (
  row_key TEXT PRIMARY KEY,
  date DATE NOT NULL,
  community TEXT NOT NULL,
  geo TEXT NOT NULL DEFAULT '',
  subscribers INTEGER,
  delta_subs INTEGER,
  delta_subs_paid INTEGER,
  regs INTEGER NOT NULL DEFAULT 0,
  ftd INTEGER NOT NULL DEFAULT 0,
  revenue_eur NUMERIC(12, 2) NOT NULL DEFAULT 0,
  spend_eur NUMERIC(12, 2) NOT NULL DEFAULT 0,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_community_date ON community_facts_daily (date);

CREATE TABLE IF NOT EXISTS tg_joins_daily (
  row_key TEXT PRIMARY KEY,
  date DATE NOT NULL,
  project TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '',
  joins INTEGER NOT NULL DEFAULT 0,
  left_count INTEGER NOT NULL DEFAULT 0,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tg_joins_date ON tg_joins_daily (date);

-- ===== Общее: Voonix и Mailchimp =====

CREATE TABLE IF NOT EXISTS voonix_facts_daily (
  row_key TEXT PRIMARY KEY,
  date DATE NOT NULL,
  site TEXT NOT NULL DEFAULT '',
  tracker TEXT NOT NULL DEFAULT '',
  advertiser TEXT NOT NULL DEFAULT '',
  campaign TEXT NOT NULL DEFAULT '',
  clicks INTEGER NOT NULL DEFAULT 0,
  regs INTEGER NOT NULL DEFAULT 0,
  ftd INTEGER NOT NULL DEFAULT 0,
  deposits_eur NUMERIC(12, 2) NOT NULL DEFAULT 0,
  revenue_eur NUMERIC(12, 2) NOT NULL DEFAULT 0,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_voonix_date ON voonix_facts_daily (date);
CREATE INDEX IF NOT EXISTS idx_voonix_tracker ON voonix_facts_daily (tracker, date);

-- Справочник трекеров: трекер Voonix → проект, тип активности, бренд (из COM Tracker naming).
CREATE TABLE IF NOT EXISTS tracker_map (
  tracker TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  activity_type TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tracker, brand, link)
);

-- Только счётчики. Адреса подписчиков в ядро не попадают.
CREATE TABLE IF NOT EXISTS mailchimp_audience_daily (
  row_key TEXT PRIMARY KEY,
  date DATE NOT NULL,
  list_id TEXT NOT NULL,
  name TEXT NOT NULL,
  members INTEGER NOT NULL DEFAULT 0,
  unsubscribed INTEGER NOT NULL DEFAULT 0,
  cleaned INTEGER NOT NULL DEFAULT 0,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mailchimp_campaigns (
  row_key TEXT PRIMARY KEY,
  list_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  send_date DATE,
  emails_sent INTEGER NOT NULL DEFAULT 0,
  unique_opens INTEGER NOT NULL DEFAULT 0,
  unique_clicks INTEGER NOT NULL DEFAULT 0,
  unsubscribed INTEGER NOT NULL DEFAULT 0,
  bounces INTEGER NOT NULL DEFAULT 0,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ===== Словарь метрик (паспорта понятий, перенесены из marketing-brain) =====

CREATE TABLE IF NOT EXISTS concept_passports (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'archived')),
  definition TEXT NOT NULL,
  formula TEXT NOT NULL,
  source TEXT NOT NULL,
  period TEXT NOT NULL,
  currency TEXT NOT NULL,
  not_to_confuse TEXT NOT NULL DEFAULT '',
  evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  open_questions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  change_note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  UNIQUE (slug, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_passport_one_approved ON concept_passports (slug) WHERE status = 'approved';

-- ===== Источники первой версии =====

INSERT INTO sources (id, branch, title, kind, schedule_hours, stale_after_hours, lookback_days) VALUES
  ('mb_daily', 'media_buying', 'Media Buying Report → Daily', 'sheet', 6, 72, 60),
  ('mb_admiral', 'media_buying', 'Casino Admiral - LT', 'sheet', 12, 96, 60),
  ('mb_cbet', 'media_buying', 'CBET - LT', 'sheet', 12, 96, 60),
  ('keitaro', 'shared', 'Keitaro', 'api', 3, 12, 14),
  ('voonix', 'shared', 'Voonix', 'api', 12, 36, 35),
  ('community_daily', 'community', 'TG Communities Everyday → _auto_data', 'sheet', 6, 24, 45),
  ('tg_joins', 'community', 'TG Tracker — Joins', 'sheet', 6, 36, 30),
  ('mailchimp', 'community', 'Mailchimp', 'api', 12, 36, 30)
ON CONFLICT (id) DO NOTHING;

-- Коннектор Voonix переносится из marketing-brain отдельным шагом; до этого источник выключен.
UPDATE sources SET enabled = FALSE WHERE id = 'voonix';
