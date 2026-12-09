-- 编辑时长（书架「实际编辑小时数」，用户 2026-12-06 定：有操作才计，空闲 5 分钟暂停）
-- 按天累计分钟数；前端每满 1 分钟活跃时间上报一次。
CREATE TABLE edit_time (
    day TEXT PRIMARY KEY NOT NULL,
    minutes INTEGER NOT NULL CHECK (minutes >= 0)
) STRICT;
