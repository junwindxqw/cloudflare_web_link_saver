-- 0007: 导出/导入与 favicon 代理
-- 适用：执行过 0001-0006 的既有数据库；全新部署直接跑 schema.sql 即可。

-- favicon 代理的服务端缓存表：TTL 需要语句级过期时间戳，rate_limits 的窗口语义不适用
CREATE TABLE IF NOT EXISTS favicon_cache (
  host      TEXT PRIMARY KEY,
  png       BLOB NOT NULL,
  mime      TEXT NOT NULL DEFAULT 'image/png',
  fetched_at INTEGER NOT NULL
);
