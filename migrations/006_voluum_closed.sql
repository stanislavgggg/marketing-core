-- Voluum отключён: контракт закончился 30.10.2026, новые кампании в нём не ведутся. Трекер один — Keitaro.
UPDATE metric_sources SET note = 'Клики есть только в трекере. Трекер один — Keitaro: Voluum отключён с 30.10.2026, его история в ядро не загружена.' WHERE metric = 'clicks' AND branch = 'all';
