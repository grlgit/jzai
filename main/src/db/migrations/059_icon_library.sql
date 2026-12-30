-- 059: 平台图标库（内置图标之外，从应用载入的图标）。原为 057_icon_library，与 057_open_api 版本号重复（迁移按版本号记录，
-- 同号的第二个不会执行或在新装时主键冲突），2026-12-23 改为 059；全部语句为 IF NOT EXISTS，已建过的库重复执行没有作用。
-- scope='global' 全局共享；预留 scope='user' + owner_user_id 供后续用户私有配置。
-- 图标内容在载入时固化，卸载来源应用不影响已载入图标；只能手动移除。
CREATE TABLE IF NOT EXISTS jz_icon_library (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  zh_name       TEXT,
  style         TEXT NOT NULL DEFAULT 'line',
  source_app_id TEXT,
  view_box      TEXT NOT NULL DEFAULT '0 0 24 24',
  svg           TEXT NOT NULL,
  scope         TEXT NOT NULL DEFAULT 'global',
  owner_user_id TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_jz_icon_library_owner ON jz_icon_library (scope, owner_user_id);
CREATE INDEX IF NOT EXISTS idx_jz_icon_library_source ON jz_icon_library (source_app_id, style, name);
