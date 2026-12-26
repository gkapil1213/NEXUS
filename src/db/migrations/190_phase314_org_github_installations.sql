-- Phase 314: organization GitHub App installations.
--
-- Distinct from personal_github_connections. An installation belongs to exactly
-- one organization and is authorized by organization membership, never by a
-- NEXUS global role or project membership.
--
-- encrypted_private_key holds the GitHub App private-key material as an
-- AES-256-GCM envelope (same provider/key as personal credentials, distinct
-- record AAD binding). installation_permissions and selected_repositories are
-- JSON metadata â€” never credentials.
--
-- organization_id has a FK (organizations is in the same migration runner);
-- github_installation_id is globally unique per GitHub account.

CREATE TABLE IF NOT EXISTS organization_github_installations (
  id                       TEXT PRIMARY KEY,
  organization_id          TEXT NOT NULL REFERENCES github_organizations(id),
  github_installation_id   BIGINT NOT NULL UNIQUE,
  github_account_id        BIGINT NOT NULL,
  github_account_login     TEXT NOT NULL,
  encrypted_private_key    TEXT NOT NULL,
  encryption_version       INTEGER NOT NULL DEFAULT 1,
  encryption_kid           TEXT NOT NULL,
  installation_permissions TEXT NOT NULL,
  repository_selection     TEXT NOT NULL DEFAULT 'SELECTED'
                             CHECK (repository_selection IN ('ALL','SELECTED')),
  selected_repositories    TEXT,
  status                   TEXT NOT NULL DEFAULT 'ACTIVE'
                             CHECK (status IN ('ACTIVE','SUSPENDED','REMOVED')),
  created_at               BIGINT NOT NULL,
  updated_at               BIGINT NOT NULL,
  verified_at              BIGINT,
  revoked_at               BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_gh_install_one_active_per_org
  ON organization_github_installations (organization_id)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_org_gh_install_account
  ON organization_github_installations (github_account_id);