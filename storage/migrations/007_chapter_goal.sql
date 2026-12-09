-- 每章目标字数覆盖（文档 04 §7.2，2026-12-08）
-- NULL = 沿用全局默认（设置 → 写作业 targetWords）
ALTER TABLE documents ADD COLUMN goal_words INTEGER;
