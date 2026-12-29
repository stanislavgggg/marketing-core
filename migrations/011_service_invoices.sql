-- Счета сервисов, у которых нет выгрузки расхода: сумма относится на дату счёта.
-- Mailchimp: история оплат в аккаунте GG Group Media, прочитана 29.12.2026. API Mailchimp счета не отдаёт,
-- поэтому новые счета добавляются сюда вручную раз в месяц (счёт приходит 23-го числа).
CREATE TABLE IF NOT EXISTS service_invoices (
  invoice_id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  scope TEXT NOT NULL,
  date DATE NOT NULL,
  amount_eur NUMERIC(12, 2) NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);

INSERT INTO service_invoices (invoice_id, service, scope, date, amount_eur, note) VALUES
  ('MC23409075', 'mailchimp', 'community_mail', '2026-01-23', 353.15, 'Monthly plan'),
  ('MC23654751', 'mailchimp', 'community_mail', '2026-02-23', 350.93, 'Monthly plan, 31001–40000 subscribers'),
  ('MC23911487', 'mailchimp', 'community_mail', '2026-03-23', 357.57, 'Monthly plan, 31001–40000 subscribers'),
  ('MC24170499', 'mailchimp', 'community_mail', '2026-04-23', 391.64, 'Monthly plan, 31001–40000 subscribers'),
  ('MC24427031', 'mailchimp', 'community_mail', '2026-05-23', 395.52, 'Monthly plan, 31001–40000 subscribers'),
  ('MC24674859', 'mailchimp', 'community_mail', '2026-06-23', 401.38, 'Monthly plan, 31001–40000 subscribers'),
  ('MC24920203', 'mailchimp', 'community_mail', '2026-07-23', 402.26, 'Monthly plan, 31001–40000 subscribers'),
  ('MC25160407', 'mailchimp', 'community_mail', '2026-08-23', 392.78, 'Monthly plan, 31001–40000 subscribers'),
  ('MC25396583', 'mailchimp', 'community_mail', '2026-09-23', 401.03, 'Monthly plan, 31001–40000 subscribers'),
  ('MC25629203', 'mailchimp', 'community_mail', '2026-10-23', 409.63, 'Monthly plan, 31001–40000 subscribers'),
  ('MC25858783', 'mailchimp', 'community_mail', '2026-11-23', 433.90, 'Monthly plan, 40001–50000 subscribers'),
  ('MC26088175', 'mailchimp', 'community_mail', '2026-12-23', 442.47, 'Monthly plan, 40001–50000 subscribers')
ON CONFLICT DO NOTHING;

UPDATE metric_sources SET master = 'community_spend',
  note = 'Расход из таблицы комьюнити плюс счета Mailchimp (на дату счёта). Прямой выгрузки из Meta нет; платный сбор email-адресов сюда не входит.'
WHERE metric = 'spend' AND branch = 'community';
