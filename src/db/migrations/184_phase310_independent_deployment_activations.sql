-- 184_phase310_independent_deployment_activations.sql
-- Phase 310: independent deployment-activation persistence.
--
-- Deployment execution and traffic activation are separate lifecycles.
-- A deployment intent that reaches KNOWN_GOOD remains KNOWN_GOOD.
-- One deployment intent may have multiple activation attempts.
--
-- Additive migration. No explicit BEGIN: MigrationRunner owns the
-- SQLite IMMEDIATE transaction and migration-history recording.

CREATE TABLE IF NOT EXISTS deployment_activations (
    activation_id            TEXT PRIMARY KEY,
    intent_key               TEXT NOT NULL
                               REFERENCES release_deployment_intents(intent_key),
    idempotency_key          TEXT NOT NULL,

    release_id               TEXT,
    execution_id             TEXT,
    project_id               TEXT,
    environment              TEXT NOT NULL,
    deployment_id            TEXT,

    commit_sha               TEXT,
    image_repository         TEXT,
    image_tag                TEXT,
    image_id                 TEXT,
    image_digest             TEXT,
    container_name           TEXT,
    container_port           INTEGER,

    status                   TEXT NOT NULL
                               CHECK (status IN (
                                 'ACTIVATION_REQUESTED',
                                 'ACTIVATING',
                                 'TRAFFIC_CUTOVER',
                                 'POST_ACTIVATION_HEALTH_CHECK',
                                 'ACTIVE',
                                 'HEALTH_DEGRADED',
                                 'ACTIVATION_FAILED',
                                 'RECONCILIATION_REQUIRED',
                                 'BLOCKED',
                                 'CANCELLED',
                                 'ROLLBACK_REQUESTED',
                                 'ROLLING_BACK',
                                 'TRAFFIC_RESTORED',
                                 'POST_ROLLBACK_HEALTH_CHECK',
                                 'ROLLBACK_COMPLETED',
                                 'ROLLBACK_FAILED'
                               )),

    provider                 TEXT,
    router_identity          TEXT,
    provider_status          TEXT,
    provider_deployment_id   TEXT,

    candidate_target_binding TEXT,
    previous_target_binding TEXT,

    failure_reason           TEXT,
    recovery_reason          TEXT,
    reconciliation_evidence TEXT,

    lease_owner              TEXT,
    lease_expires_at         INTEGER,
    fencing_token            INTEGER NOT NULL DEFAULT 0
                               CHECK (fencing_token >= 0),
    version                  INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
    attempt_number           INTEGER NOT NULL DEFAULT 1
                               CHECK (attempt_number >= 1),

    created_at               INTEGER NOT NULL,
    updated_at               INTEGER NOT NULL,
    activation_started_at    INTEGER,
    activated_at             INTEGER,
    completed_at             INTEGER,
    reconciled_at            INTEGER,

    UNIQUE (intent_key, idempotency_key),
    UNIQUE (intent_key, attempt_number),

    CHECK (
      status <> 'ACTIVE' OR activated_at IS NOT NULL
    ),
    CHECK (
      lease_owner IS NULL OR lease_expires_at IS NOT NULL
    )
);

CREATE INDEX IF NOT EXISTS idx_dep_activations_intent
    ON deployment_activations(intent_key);

CREATE INDEX IF NOT EXISTS idx_dep_activations_status
    ON deployment_activations(status);

CREATE INDEX IF NOT EXISTS idx_dep_activations_env_status
    ON deployment_activations(environment, status);

CREATE INDEX IF NOT EXISTS idx_dep_activations_lease
    ON deployment_activations(status, lease_expires_at);

CREATE INDEX IF NOT EXISTS idx_dep_activations_idem
    ON deployment_activations(idempotency_key);

CREATE TABLE IF NOT EXISTS deployment_activation_events (
    event_id          TEXT PRIMARY KEY,
    activation_id     TEXT NOT NULL
                        REFERENCES deployment_activations(activation_id),
    event_sequence    INTEGER NOT NULL CHECK (event_sequence >= 1),
    event_type        TEXT NOT NULL,
    previous_status   TEXT,
    next_status       TEXT,
    actor             TEXT,
    fencing_token     INTEGER,
    provider          TEXT,
    evidence          TEXT,
    created_at        INTEGER NOT NULL,

    UNIQUE (activation_id, event_sequence)
);

CREATE INDEX IF NOT EXISTS idx_dep_activation_events_activation
    ON deployment_activation_events(activation_id, event_sequence);

CREATE INDEX IF NOT EXISTS idx_dep_activation_events_type
    ON deployment_activation_events(event_type, created_at);

-- Event history is append-only. Corrections must be represented by
-- additional events, never by rewriting historical evidence.
CREATE TRIGGER IF NOT EXISTS trg_dep_activation_events_no_update
BEFORE UPDATE ON deployment_activation_events
BEGIN
    SELECT RAISE(ABORT, 'deployment_activation_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_dep_activation_events_no_delete
BEFORE DELETE ON deployment_activation_events
BEGIN
    SELECT RAISE(ABORT, 'deployment_activation_events is append-only');
END;
-- Phase 310: independent activation-health fairness checkpoint.
-- Cursor is an activation_id, never a deployment intent key.
CREATE TABLE IF NOT EXISTS deployment_activation_health_checkpoints (
    scope_key   TEXT PRIMARY KEY,
    cursor      TEXT,
    generation  INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    updated_at  INTEGER NOT NULL
);
