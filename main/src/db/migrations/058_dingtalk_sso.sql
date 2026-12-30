-- MC21（企业套件 70 T-P-29、T-P-30）：钉钉 SSO。企业内部应用的免登：钉钉中打开见智或应用面板的地址时，按免登码取钉钉用户，
-- 匹配或绑定见智用户后签发与口令登录相同的令牌。
-- jz_sso_configs：每个身份提供方一行（本期只有 dingtalk）；config 为不含密钥的设置（corpId、agentId、appKey、匹配方式等），
-- secret_enc 为 AppSecret 的密文（与应用凭证同一密钥，AES-256-GCM），接口不返回。
CREATE TABLE IF NOT EXISTS jz_sso_configs (
  provider    TEXT PRIMARY KEY CHECK (provider IN ('dingtalk')),
  enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  config      JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_enc  TEXT,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- jz_user_identities：见智用户与外部账号（钉钉 userid）的绑定；首次按匹配规则成功后写入，之后按绑定登录；解除绑定即删除这一行
CREATE TABLE IF NOT EXISTS jz_user_identities (
  id             TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  provider       TEXT NOT NULL CHECK (provider IN ('dingtalk')),
  corp_id        TEXT NOT NULL,
  external_id    TEXT NOT NULL,
  union_id       TEXT,
  external_name  TEXT,
  user_id        TEXT NOT NULL REFERENCES jz_users(id) ON DELETE CASCADE,
  -- 绑定方式：mobile、email、job_number（按匹配规则）、created（自动创建的用户）
  bound_by       TEXT NOT NULL DEFAULT 'mobile',
  bound_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at  TIMESTAMPTZ,
  CONSTRAINT uq_user_identities_external UNIQUE (provider, corp_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_user_identities_user ON jz_user_identities (user_id, provider);
