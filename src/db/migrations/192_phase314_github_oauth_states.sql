-- Phase 314: GitHub OAuth authorization state (short-lived, single-use).
--
-- One row per initiated OAuth flow. The state value itself is NEVER stored:
-- state_hash = sha256(state) is the PK so a DB read cannot leak a usable CSRF
-- token. The raw state is returned to the browser in the redirect and only
-- its hash is validated on callback.
--
-- consumed_at implements single-use: the callback UPDATE is
--   WHERE state_hash = ? AND consumed_at IS NULL AND expires_at > ?
-- setting consumed_at = now. A replay finds consumed_at non-null and fails.
--
-- pkce_code_verifier_encrypted holds the PKCE code_verifier as an AES-256-GCM
-- envelope (it is a secret until the token exchange completes).
--
-- user_id references users.id by convention (no FK, app-layer).

CREATE TABLE IF NOT EXISTS github_oauth_states (
  state_hash                    TEXT PRIMARY KEY,
  user_id                       TEXT NOT NULL,
  connection_kind               TEXT NOT NULL DEFAULT 'PERSONAL_OAUTH'
                                  CHECK (connection_kind IN ('PERSONAL_OAUTH')),
  pkce_code_verifier_encrypted  TEXT,
  encryption_version            INTEGER,
  encryption_kid                TEXT,
  redirect_uri                  TEXT NOT NULL,
  requested_scopes              TEXT NOT NULL,
  created_at                    BIGINT NOT NULL,
  expires_at                    BIGINT NOT NULL,
  consumed_at                   BIGINT
);

CREATE INDEX IF NOT EXISTS idx_gh_oauth_state_user
  ON github_oauth_states (user_id);
CREATE INDEX IF NOT EXISTS idx_gh_oauth_state_expires
  ON github_oauth_states (expires_at);