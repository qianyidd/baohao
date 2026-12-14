-- Worker 首次请求时会自动建表，此文件仅供手动初始化使用：
-- npx wrangler d1 execute baohao --remote --file=./schema.sql
CREATE TABLE IF NOT EXISTS numbers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  phone       TEXT    NOT NULL,
  carrier     TEXT,
  expire_date TEXT    NOT NULL,          -- YYYY-MM-DD
  cycle_days  INTEGER NOT NULL DEFAULT 180,
  last_renew  TEXT,                      -- 上次保号日期 YYYY-MM-DD
  note        TEXT,
  created_at  TEXT,
  updated_at  TEXT
);
