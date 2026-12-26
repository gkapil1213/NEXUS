-- Phase 314: personal GitHub connections.
--
-- One active connection per NEXUS user (partial unique index on user_id
-- WHERE status = 'ACTIVE'). Credentials are stored encrypted (AES-256-GCM);
-- encryption_version + encryption_kid identify the envelope for rotation.
-- Raw tokens never appear in this table.
--
-- user_id intentionally has no FOREIGN KEY declaration (see 188 comment).

CREATE TABLE IF NOT EXISTS personal_github_connections (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL,
  provider             TEXT NOT NULL DEFAULT 'GITHUB'
                         CHECK (provider IN ('GITHUB')),
  github_user_id       BIGINT NOT NULL,
  github_login         TEXT NOT NULL,
  encrypted_credential TEXT NOT NULL,
  encryption_version   INTEGER NOT NULL DEFAULT 1,
  encryption_kid       TEXT NOT NULL,
  scopes               TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'ACTIVE'
                         CHECK (status IN ('ACTIVE','REVOKED','EXPIRED')),
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL,
  verified_at          BIGINT,
  last_used_at         BIGINT,
  expires_at           BIGINT,
  revoked_at           BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_personal_gh_one_active_per_user
  ON personal_github_connections (user_id)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_personal_gh_github_user
  ON personal_github_connections (github_user_id);