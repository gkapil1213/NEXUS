-- Phase 314: GitHub integration organization foundation.
--
-- NOTE: A separate `organizations` table already exists (Phase 87 autonomy
-- control plane, migration 129). This table is the GitHub-integration
-- organization domain and is intentionally named `github_organizations` to
-- avoid collision. Do not merge the two — Phase 87 governance and GitHub
-- App authorization are distinct concerns.
--
-- user_id intentionally has no FOREIGN KEY declaration: users is created
-- outside this migration runner; app-layer enforcement per convention.

CREATE TABLE IF NOT EXISTS github_organizations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  status      TEXT NOT NULL DEFAULT 'ACTIVE'
                CHECK (status IN ('ACTIVE','SUSPENDED','ARCHIVED')),
  created_by  TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS organization_memberships (
  org_id      TEXT NOT NULL REFERENCES github_organizations(id),
  user_id     TEXT NOT NULL,
  role        TEXT NOT NULL
                CHECK (role IN ('ORG_OWNER','ORG_ADMIN','ORG_OPERATOR','ORG_MEMBER','ORG_VIEWER')),
  status      TEXT NOT NULL DEFAULT 'ACTIVE'
                CHECK (status IN ('ACTIVE','SUSPENDED','REVOKED')),
  invited_by  TEXT,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_org_memberships_user
  ON organization_memberships (user_id);
CREATE INDEX IF NOT EXISTS idx_org_memberships_org_role
  ON organization_memberships (org_id, role);