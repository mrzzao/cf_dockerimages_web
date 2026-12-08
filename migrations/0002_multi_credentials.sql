CREATE TABLE IF NOT EXISTS credential_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  ct TEXT NOT NULL,
  iv TEXT NOT NULL,
  hint TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_credential_profiles
  ON credential_profiles(user_id, kind, created_at);

INSERT INTO credential_profiles (id, user_id, kind, label, ct, iv, hint, created_at, updated_at)
SELECT
  lower(hex(randomblob(16))),
  user_id,
  kind,
  CASE kind WHEN 'github' THEN '默认 GitHub' ELSE '默认阿里云' END,
  ct,
  iv,
  hint,
  updated_at,
  updated_at
FROM credentials;

ALTER TABLE settings ADD COLUMN input_arch TEXT NOT NULL DEFAULT 'arch';
ALTER TABLE settings ADD COLUMN default_github_id TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN default_aliyun_id TEXT NOT NULL DEFAULT '';

ALTER TABLE tasks ADD COLUMN arch TEXT NOT NULL DEFAULT 'amd64';
ALTER TABLE tasks ADD COLUMN github_profile TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN aliyun_profile TEXT NOT NULL DEFAULT '';
