-- Регистрации медиабаинга: сверка с Keitaro по названию кампании снята — название в Daily это общая метка,
-- а не кампания трекера, и сравнение давало ложные расхождения.
UPDATE metric_sources SET check_with = NULL, note = 'Регистрации вносятся в Daily вручную. Сверки нет: название кампании в Daily — общая метка байера, а не кампания Keitaro, поэтому сопоставить их по названию нельзя.' WHERE metric = 'regs' AND branch = 'media_buying';
UPDATE data_issues SET status = 'resolved', resolved_at = NOW() WHERE check_kind = 'reconcile' AND status = 'open';
UPDATE data_issues SET status = 'resolved', resolved_at = NOW() WHERE check_kind = 'new_value' AND source_id = 'mb_daily' AND status = 'open';
