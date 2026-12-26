-- Phase 314: GitHub service identities for background CI/CD.
--
-- A service identity is an explicit, named credential context bound to one
-- organization (and optionally one repository scope). Background operations
-- MUST resolve to a service identity or an organization installation --
-- never to an interactive user's personal connection.
--
-- service_identity_kind distinguishes the credential source:
--   INSTALLATION     : resolves via organization_github_installations (no secret here)
--   DEDICATED_TOKEN  : encrypted_credential holds an AES-256-GCM envelope
--
-- organization_id has a FK (organizations is in the same migration runner).
-- created_by / revoked_by reference users.id by convention (no FK, app-layer).

CREATE TABLE IF NOT EXISTS github_service_identities (
  id                       TEXT PRIMARY KEY,
  organization_id          TEXT NOT NULL REFERENCES github_organizations(id),
  name                     TEXT NOT NULL,
  service_identity_kind    TEXT NOT NULL
                             CHECK (service_identity_kind IN ('INSTALLATION','DEDICATED_TOKEN')),
  github_installation_ref  TEXT,
  encrypted_credential     TEXT,
  encryption_version       INTEGER,
  encryption_kid           TEXT,
  scopes                   TEXT,
  repository_scope         TEXT,
  status                   TEXT NOT NULL DEFAULT 'ACTIVE'
                             CHECK (status IN ('ACTIVE','REVOKED')),
  created_by               TEXT NOT NULL,
  created_at               BIGINT NOT NULL,
  updated_at               BIGINT NOT NULL,
  verified_at              BIGINT,
  last_used_at             BIGINT,
  revoked_by               TEXT,
  revoked_at               BIGINT,
  CHECK (
    (service_identity_kind = 'INSTALLATION'     AND github_installation_ref IS NOT NULL AND encrypted_credential IS NULL)
    OR
    (service_identity_kind = 'DEDICATED_TOKEN'  AND encrypted_credential IS NOT NULL AND github_installation_ref IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_gh_service_identity_name_per_org
  ON github_service_identities (organization_id, name)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_gh_service_identity_org_status
  ON github_service_identities (organization_id, status);