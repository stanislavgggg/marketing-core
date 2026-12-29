-- Строки Voonix были загружены до появления колонки label. Перезагружаем окно целиком, чтобы названия
-- появились сразу, а журнал изменений не заполнился 27 тысячами записей «название: пусто → значение».
DELETE FROM voonix_facts_daily WHERE label = '';
UPDATE sync_runs SET ok = FALSE, message = left(message || ' — данные перезагружаются: добавлены названия трекеров', 2000) WHERE source_id = 'voonix' AND ok;
