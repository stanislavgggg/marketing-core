-- Экзамен Scout: каждый вопрос методички, ответ и оценка.
CREATE TABLE IF NOT EXISTS exam_results (
  id BIGSERIAL PRIMARY KEY,
  run_label TEXT NOT NULL,
  question_id TEXT NOT NULL,
  grp TEXT NOT NULL,
  question TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  reasons TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL DEFAULT '',
  tools TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_exam_run ON exam_results (run_label, question_id);
