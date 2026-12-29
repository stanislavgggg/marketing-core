-- В Voonix у каждого сайта есть группа. Группа «Community» (сайты COM и MAIL) — это ветка комьюнити,
-- поэтому делить Voonix по веткам можно без справочника трекеров.
ALTER TABLE voonix_facts_daily ADD COLUMN IF NOT EXISTS site_group TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_voonix_group ON voonix_facts_daily (site_group, date);
