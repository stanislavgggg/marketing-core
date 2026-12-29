-- Проект трекера определяется парой «название трекера + бренд»: в справочнике ни одна такая пара
-- не записана на два проекта, а одно название без бренда — бывает (TGmrk, LGmrk, LGmrkother, SBGmrkother, LD_AT_sms).
-- Порядок: точное совпадение бренда → совпадение по началу («Beef» и «Beef.casino») → если у названия
-- всего один проект, берём его → иначе проект не определён и строка уходит в проверки.
CREATE OR REPLACE VIEW voonix_with_project AS
SELECT v.*,
  CASE WHEN m.project IS NOT NULL AND (m.brand_match OR n.project_variants = 1) THEN m.project
       WHEN n.name_key IS NULL THEN '(трекера нет в справочнике)'
       ELSE '(бренда нет в справочнике)' END AS project,
  CASE WHEN m.project IS NOT NULL AND (m.brand_match OR n.project_variants = 1) THEN m.activity_type
       WHEN n.name_key IS NULL THEN '(трекера нет в справочнике)'
       ELSE '(бренда нет в справочнике)' END AS activity_type,
  (m.project IS NOT NULL AND (m.brand_match OR n.project_variants = 1)) AS project_known
FROM voonix_facts_daily v
LEFT JOIN tracker_projects n ON n.name_key = lower(v.label)
LEFT JOIN LATERAL (
  SELECT d.project, d.activity_type,
    (b.dk <> '' AND b.vk <> '' AND (b.dk = b.vk OR b.vk LIKE b.dk || '%' OR b.dk LIKE b.vk || '%')) AS brand_match
  FROM tracker_directory d
  CROSS JOIN LATERAL (SELECT regexp_replace(lower(d.brand), '[^a-z0-9]', '', 'g') AS dk, regexp_replace(lower(v.advertiser), '[^a-z0-9]', '', 'g') AS vk) b
  WHERE lower(d.voonix_name) = lower(v.label)
  ORDER BY (b.dk = b.vk AND b.dk <> '') DESC, (b.dk <> '' AND b.vk <> '' AND (b.vk LIKE b.dk || '%' OR b.dk LIKE b.vk || '%')) DESC, d.project
  LIMIT 1
) m ON TRUE;

-- Цели (KPI) по месяцам. Значения «не меньше».
CREATE TABLE IF NOT EXISTS kpi_targets (
  month DATE NOT NULL,
  scope TEXT NOT NULL,
  metric TEXT NOT NULL,
  target NUMERIC(14, 2) NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'disputed')),
  source TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (month, scope, metric)
);

INSERT INTO kpi_targets (month, scope, metric, target, status, source, note) VALUES
  ('2026-12-01', 'community_com', 'ftd', 77, 'draft', 'Документ KPI; Sandra назвала KPI на декабрь и январь согласованными 03.12.2026', ''),
  ('2026-12-01', 'community_mail', 'ftd', 56, 'disputed', 'Документ KPI', 'В документе 56, а Sandra 15.12.2026 пишет «30-35 target», Kasparis 21.12.2026 исходит из 30. Какая цель верная, не решено.'),
  ('2026-12-01', 'community', 'ftd', 133, 'draft', 'Документ KPI', 'Сумма COM и MAIL; зависит от спорной цели MAIL.'),
  ('2026-12-01', 'community', 'revenue', 25000, 'draft', 'Документ KPI', 'Что значит «net revenue» в KPI, нигде не расшифровано; факт считается как доход Voonix (REV + CPA).'),
  ('2026-12-01', 'community', 'paid_ftd', 35, 'disputed', 'Документ KPI', 'Sandra 15.12.2026 назвала цель нереалистичной. Факта в ядре нет.'),
  ('2026-12-01', 'community', 'retained_members_14d', 1000, 'draft', 'Документ KPI', 'Новые участники каналов, оставшиеся через 14 дней. Факта в ядре нет.'),
  ('2027-01-01', 'community_com', 'ftd', 95, 'draft', 'Документ KPI', ''),
  ('2027-01-01', 'community_mail', 'ftd', 64, 'draft', 'Документ KPI', ''),
  ('2027-01-01', 'community', 'ftd', 159, 'draft', 'Документ KPI', ''),
  ('2027-01-01', 'community', 'revenue', 28800, 'draft', 'Документ KPI', ''),
  ('2027-01-01', 'community', 'paid_ftd', 35, 'draft', 'Документ KPI', 'Факта в ядре нет.'),
  ('2027-01-01', 'community', 'retained_members_14d', 1500, 'draft', 'Документ KPI', 'Факта в ядре нет.')
ON CONFLICT DO NOTHING;

-- Группа META в Voonix не равна прямому медиабаингу (в ней SMS LeadDeus и SEO-трекеры, а Rollcasino, Admiral,
-- Cbet и фиксированные выплаты — вне её), поэтому сверять по ней FTD и доход из Daily нельзя.
UPDATE metric_sources SET note = 'FTD вносятся в Daily по отчётам партнёрок. Сверки нет: депозиты в Keitaro неполные, а группа META в Voonix не совпадает с медиабаингом.' WHERE metric = 'ftd' AND branch = 'media_buying';
UPDATE metric_sources SET note = 'Доход вносится в Daily по отчётам партнёрок. Сверки нет: группа META в Voonix не совпадает с медиабаингом.' WHERE metric = 'revenue' AND branch = 'media_buying';
