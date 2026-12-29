-- Справочник названий: как трекер назван в Voonix → тип активности, проект, бренд.
-- Источник — лист «COM Tracker naming» таблицы Marketing activity tracker; его ведут люди.
CREATE TABLE IF NOT EXISTS tracker_directory (
  row_key TEXT PRIMARY KEY,
  voonix_name TEXT NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  activity_type TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tracker_directory_name ON tracker_directory (lower(voonix_name));

-- Одно название трекера → один проект. Если в справочнике у названия несколько проектов, берётся первый по алфавиту,
-- а само разночтение уходит в проверки.
CREATE OR REPLACE VIEW tracker_projects AS
  SELECT lower(voonix_name) AS name_key, min(activity_type) AS activity_type, min(project) AS project, count(DISTINCT lower(project)) AS project_variants
  FROM tracker_directory GROUP BY 1;

-- Название, под которым трекер заведён в Voonix (campaign_label), — по нему строки связываются со справочником.
ALTER TABLE voonix_facts_daily ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_voonix_label ON voonix_facts_daily (lower(label));

INSERT INTO sources (id, branch, title, kind, schedule_hours, stale_after_hours, lookback_days) VALUES
  ('tracker_naming', 'community', 'Marketing activity tracker → COM Tracker naming', 'sheet', 12, 72, 0)
ON CONFLICT (id) DO NOTHING;
