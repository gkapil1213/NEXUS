import type { AsyncNexusEngine } from "./db";
import type { RouterTargetBinding } from "./traffic-router";
import {
  isLegalActivationTransition,
  isTerminalActivationStatus,
  isRecoverableActivationStatus,
  type DeploymentActivationStatus,
} from "./deployment-activation-policy";

export interface DeploymentActivation {
  activation_id: string;
  intent_key: string;
  idempotency_key: string;
  release_id: string | null;
  execution_id: string | null;
  project_id: string | null;
  environment: string;
  deployment_id: string | null;
  commit_sha: string | null;
  image_repository: string | null;
  image_tag: string | null;
  image_id: string | null;
  image_digest: string | null;
  container_name: string | null;
  container_port: number | null;
  status: DeploymentActivationStatus;
  provider: string | null;
  router_identity: string | null;
  provider_status: string | null;
  provider_deployment_id: string | null;
  candidate_target_binding: string | null;
  previous_target_binding: string | null;
  failure_reason: string | null;
  recovery_reason: string | null;
  reconciliation_evidence: string | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  fencing_token: number;
  version: number;
  attempt_number: number;
  created_at: number;
  updated_at: number;
  activation_started_at: number | null;
  activated_at: number | null;
  completed_at: number | null;
  reconciled_at: number | null;
}

export interface CreateActivationInput {
  activationId: string;
  eventId: string;
  intentKey: string;
  idempotencyKey: string;
  now?: number;
  actor: string;
}

export interface ActivationEvent {
  event_id: string;
  activation_id: string;
  event_sequence: number;
  event_type: string;
  previous_status: string | null;
  next_status: string | null;
  actor: string | null;
  fencing_token: number | null;
  provider: string | null;
  evidence: string | null;
  created_at: number;
}

export interface ActivationTransitionInput {
  activationId: string;
  eventId: string;
  expectedVersion: number;
  expectedStatus: DeploymentActivationStatus;
  nextStatus: DeploymentActivationStatus;
  ownerId: string;
  fencingToken: number;
  actor: string;
  now?: number;
  provider?: string | null;
  providerStatus?: string | null;
  providerDeploymentId?: string | null;
  candidateTargetBinding?: RouterTargetBinding | null;
  previousTargetBinding?: RouterTargetBinding | null;
  failureReason?: string | null;
  recoveryReason?: string | null;
  reconciliationEvidence?: string | null;
  healthVerdict?: "HEALTHY" | "UNHEALTHY" | "UNKNOWN" | "BLOCKED";
  healthObservedAt?: number;
  maxHealthEvidenceAgeMs?: number;
}

export interface ActivationHealthObservationInput {
  activationId: string;
  eventId: string;
  expectedVersion: number;
  expectedStatus: "ACTIVE" | "HEALTH_DEGRADED";
  ownerId: string;
  fencingToken: number;
  actor: string;
  verdict: "HEALTHY" | "UNHEALTHY" | "UNKNOWN" | "BLOCKED";
  observedAt: number;
  now?: number;
  provider?: string | null;
  providerStatus?: string | null;
  evidence?: unknown;
}
export interface ActivationProviderObservationInput {
  activationId: string;
  eventId: string;
  expectedVersion: number;
  expectedStatus: DeploymentActivationStatus;
  ownerId: string;
  fencingToken: number;
  actor: string;
  provider: string;
  observedAt: number;
  now?: number;
  evidence: Record<string, unknown>;
}
export type ActivationLeaseResult =
  | {
      status: "ACQUIRED" | "ALREADY_OWNED";
      ownerId: string;
      fencingToken: number;
      leaseExpiresAt: number;
    }
  | {
      status: "OWNERSHIP_HELD";
      leaseExpiresAt: number;
    }
  | {
      status: "NOT_FOUND" | "TERMINAL";
    };

export interface ActivationCheckpoint {
  cursor: string | null;
  generation: number;
}

function asNumber(value: unknown): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) {
    throw new Error("Unsafe or invalid integer returned by activation database");
  }
  return result;
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : asNumber(value);
}

function serialize(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function serializeProviderEvidence(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("PROVIDER_OBSERVATION_EVIDENCE_MUST_BE_OBJECT");
  }
  const active = new Set<object>();
  const visit = (item: unknown): void => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new Error("PROVIDER_OBSERVATION_EVIDENCE_NUMBER_INVALID");
      return;
    }
    if (typeof item !== "object") throw new Error("PROVIDER_OBSERVATION_EVIDENCE_VALUE_INVALID");
    if (active.has(item)) throw new Error("PROVIDER_OBSERVATION_EVIDENCE_CYCLE");
    const array = Array.isArray(item);
    if (!array) {
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) throw new Error("PROVIDER_OBSERVATION_EVIDENCE_OBJECT_INVALID");
    }
    if (Object.getOwnPropertySymbols(item).length > 0) throw new Error("PROVIDER_OBSERVATION_EVIDENCE_SYMBOL_KEY");
    active.add(item);
    if (array) {
      const keys = Object.keys(item);
      if (keys.some((key) => !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= (item as unknown[]).length)) {
        throw new Error("PROVIDER_OBSERVATION_EVIDENCE_ARRAY_PROPERTY_INVALID");
      }
      for (let index = 0; index < (item as unknown[]).length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) throw new Error("PROVIDER_OBSERVATION_EVIDENCE_ARRAY_ENTRY_INVALID");
        visit(descriptor.value);
      }
    } else {
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
        if (!descriptor.enumerable || !("value" in descriptor)) throw new Error("PROVIDER_OBSERVATION_EVIDENCE_PROPERTY_INVALID");
        if (!key.trim()) throw new Error("PROVIDER_OBSERVATION_EVIDENCE_KEY_INVALID");
        visit(descriptor.value);
      }
    }
    active.delete(item);
  };
  visit(value);
  const encoded = JSON.stringify(value);
  if (typeof encoded !== "string") throw new Error("PROVIDER_OBSERVATION_EVIDENCE_SERIALIZATION_FAILED");
  return encoded;
}
function requiredString(value: string, name: string): void {
  if (!value || !value.trim()) {
    throw new Error(`${name} is required`);
  }
}

function validateRouterTargetBinding(
  value: unknown,
  name: string,
): RouterTargetBinding {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name}_INVALID_BINDING`);
  }

  const binding = value as Record<string, unknown>;

  for (const field of ["environment", "providerTargetId"] as const) {
    if (typeof binding[field] !== "string" || !binding[field].trim()) {
      throw new Error(`${name}_${field.toUpperCase()}_REQUIRED`);
    }
  }

  const providers = [
    "noop",
    "reverse-proxy",
    "load-balancer",
    "service-mesh",
    "container-endpoint",
  ];

  if (
    typeof binding.provider !== "string" ||
    !providers.includes(binding.provider)
  ) {
    throw new Error(`${name}_PROVIDER_INVALID`);
  }

  const nullableStringFields = [
    "endpoint",
    "releaseId",
    "deploymentId",
    "commitSha",
    "imageRepository",
    "imageTag",
    "imageId",
    "imageDigest",
    "containerId",
    "containerName",
  ] as const;

  for (const field of nullableStringFields) {
    if (binding[field] !== null && typeof binding[field] !== "string") {
      throw new Error(`${name}_${field.toUpperCase()}_INVALID`);
    }
  }

  if (
    !Number.isSafeInteger(binding.observedAt) ||
    (binding.observedAt as number) < 0
  ) {
    throw new Error(`${name}_OBSERVED_AT_INVALID`);
  }

  if (
    binding.containerPort !== null &&
    (
      !Number.isSafeInteger(binding.containerPort) ||
      (binding.containerPort as number) < 1 ||
      (binding.containerPort as number) > 65535
    )
  ) {
    throw new Error(`${name}_CONTAINER_PORT_INVALID`);
  }

  return value as RouterTargetBinding;
}

function assertCandidateBindingMatchesActivation(
  binding: RouterTargetBinding,
  activation: DeploymentActivation,
): void {
  const identityPairs: Array<[string, unknown, unknown]> = [
    ["environment", activation.environment, binding.environment],
    ["releaseId", activation.release_id, binding.releaseId],
    ["deploymentId", activation.deployment_id, binding.deploymentId],
    ["commitSha", activation.commit_sha, binding.commitSha],
    ["imageRepository", activation.image_repository, binding.imageRepository],
    ["imageTag", activation.image_tag, binding.imageTag],
    ["imageId", activation.image_id, binding.imageId],
    ["imageDigest", activation.image_digest, binding.imageDigest],
    ["containerName", activation.container_name, binding.containerName],
    ["containerPort", activation.container_port, binding.containerPort],
  ];

  for (const [field, expected, actual] of identityPairs) {
    if (actual !== expected) {
      throw new Error(`CANDIDATE_TARGET_IDENTITY_MISMATCH: ${field}`);
    }
  }
}

function mapActivation(row: any): DeploymentActivation {
  return {
    ...row,
    container_port: nullableNumber(row.container_port),
    lease_expires_at: nullableNumber(row.lease_expires_at),
    fencing_token: asNumber(row.fencing_token),
    version: asNumber(row.version),
    attempt_number: asNumber(row.attempt_number),
    created_at: asNumber(row.created_at),
    updated_at: asNumber(row.updated_at),
    activation_started_at: nullableNumber(row.activation_started_at),
    activated_at: nullableNumber(row.activated_at),
    completed_at: nullableNumber(row.completed_at),
    reconciled_at: nullableNumber(row.reconciled_at),
  } as DeploymentActivation;
}

export class DeploymentActivationStore {
  constructor(private readonly db: AsyncNexusEngine) {
    if (db.kind !== "postgres") {
      throw new Error(
        "DeploymentActivationStore requires PostgreSQL; SQLite fallback is prohibited",
      );
    }
  }

  async get(activationId: string): Promise<DeploymentActivation | undefined> {
    const row = await this.db.prepareAsync(
      "SELECT * FROM deployment_activations WHERE activation_id = ?",
    ).get<any>(activationId);

    return row ? mapActivation(row) : undefined;
  }

  async getByIdempotencyKey(
    intentKey: string,
    idempotencyKey: string,
  ): Promise<DeploymentActivation | undefined> {
    const row = await this.db.prepareAsync(
      `SELECT * FROM deployment_activations
       WHERE intent_key = ? AND idempotency_key = ?`,
    ).get<any>(intentKey, idempotencyKey);

    return row ? mapActivation(row) : undefined;
  }

  async listByIntent(intentKey: string): Promise<DeploymentActivation[]> {
    const rows = await this.db.prepareAsync(
      `SELECT * FROM deployment_activations
       WHERE intent_key = ?
       ORDER BY attempt_number DESC`,
    ).all<any>(intentKey);

    return rows.map(mapActivation);
  }

  async create(
    input: CreateActivationInput,
  ): Promise<{ activation: DeploymentActivation; created: boolean }> {
    requiredString(input.activationId, "activationId");
    requiredString(input.eventId, "eventId");
    requiredString(input.intentKey, "intentKey");
    requiredString(input.idempotencyKey, "idempotencyKey");
    requiredString(input.actor, "actor");

    const now = input.now ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("Invalid activation creation timestamp");
    }

    return this.db.transactionAsync(async (tx) => {
      const intent = await tx.prepareAsync(
        `SELECT *
         FROM release_deployment_intents
         WHERE intent_key = ?
         FOR UPDATE`,
      ).get<any>(input.intentKey);

      if (!intent) {
        throw new Error("DEPLOYMENT_INTENT_NOT_FOUND");
      }
      if (intent.status !== "KNOWN_GOOD") {
        throw new Error(`DEPLOYMENT_NOT_KNOWN_GOOD: ${String(intent.status)}`);
      }

      const parentString = (value: unknown, name: string): string => {
        if (typeof value !== "string" || !value.trim()) {
          throw new Error(`DEPLOYMENT_INTENT_IDENTITY_INVALID: ${name}`);
        }
        return value;
      };
      const optionalParentString = (value: unknown, name: string): string | null => {
        if (value === null || value === undefined) return null;
        return parentString(value, name);
      };

      const identity = {
        release_id: parentString(intent.release_id, "release_id"),
        execution_id: parentString(intent.execution_id, "execution_id"),
        project_id: optionalParentString(intent.project_id, "project_id"),
        environment: parentString(intent.environment, "environment"),
        deployment_id: parentString(intent.deployment_id, "deployment_id"),
        commit_sha: parentString(intent.commit_sha, "commit_sha"),
        image_repository: parentString(intent.image_repository, "image_repository"),
        image_tag: parentString(intent.image_tag, "image_tag"),
        image_id: optionalParentString(intent.image_id, "image_id"),
        image_digest: parentString(intent.image_digest, "image_digest"),
        container_name: parentString(intent.container_name, "container_name"),
        container_port: asNumber(intent.container_port),
      };
      if (identity.container_port < 1 || identity.container_port > 65535) {
        throw new Error("DEPLOYMENT_INTENT_IDENTITY_INVALID: container_port");
      }

      const existing = await tx.prepareAsync(
        `SELECT * FROM deployment_activations
         WHERE intent_key = ? AND idempotency_key = ?`,
      ).get<any>(input.intentKey, input.idempotencyKey);

      if (existing) {
        const activation = mapActivation(existing);
        const existingIdentity = [
          activation.release_id, activation.execution_id, activation.project_id,
          activation.environment, activation.deployment_id, activation.commit_sha,
          activation.image_repository, activation.image_tag, activation.image_id,
          activation.image_digest, activation.container_name, activation.container_port,
        ];
        const parentIdentity = [
          identity.release_id, identity.execution_id, identity.project_id,
          identity.environment, identity.deployment_id, identity.commit_sha,
          identity.image_repository, identity.image_tag, identity.image_id,
          identity.image_digest, identity.container_name, identity.container_port,
        ];
        if (JSON.stringify(existingIdentity) !== JSON.stringify(parentIdentity)) {
          throw new Error("ACTIVATION_IDEMPOTENCY_IDENTITY_CONFLICT");
        }
        return { activation, created: false };
      }

      const attemptRow = await tx.prepareAsync(
        `SELECT COALESCE(MAX(attempt_number), 0) AS max_attempt
         FROM deployment_activations
         WHERE intent_key = ?`,
      ).get<any>(input.intentKey);

      const maxAttempt = asNumber(attemptRow?.max_attempt ?? 0);
      if (maxAttempt < 0 || maxAttempt >= 2147483647) {
        throw new Error("ACTIVATION_ATTEMPT_NUMBER_EXHAUSTED");
      }
      const attemptNumber = maxAttempt + 1;

      const inserted = await tx.prepareAsync(`INSERT INTO deployment_activations (
          activation_id, intent_key, idempotency_key,
          release_id, execution_id, project_id, environment, deployment_id,
          commit_sha, image_repository, image_tag, image_id, image_digest,
          container_name, container_port, status,
          fencing_token, version, attempt_number, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'ACTIVATION_REQUESTED', 0, 0, ?, ?, ?
        )
      `).run(
        input.activationId, input.intentKey, input.idempotencyKey,
        identity.release_id, identity.execution_id, identity.project_id,
        identity.environment, identity.deployment_id, identity.commit_sha,
        identity.image_repository, identity.image_tag, identity.image_id,
        identity.image_digest, identity.container_name, identity.container_port,
        attemptNumber, now, now,
      );
      if (inserted.changes !== 1) {
        throw new Error("ACTIVATION_CREATE_PERSISTENCE_FAILED");
      }

      await this.appendEvent(tx, {
        eventId: input.eventId,
        activationId: input.activationId,
        eventType: "ACTIVATION_CREATED",
        previousStatus: null,
        nextStatus: "ACTIVATION_REQUESTED",
        actor: input.actor,
        fencingToken: 0,
        provider: null,
        evidence: null,
        now,
      });

      const created = await tx.prepareAsync(
        "SELECT * FROM deployment_activations WHERE activation_id = ?",
      ).get<any>(input.activationId);
      if (!created) {
        throw new Error("ACTIVATION_CREATE_READBACK_FAILED");
      }

      return { activation: mapActivation(created), created: true };
    });
  }

  async acquireLease(
    activationId: string,
    ownerId: string,
    durationMs: number,
    eventId: string,
    now = Date.now(),
  ): Promise<ActivationLeaseResult> {
    requiredString(ownerId, "ownerId");
    requiredString(eventId, "eventId");

    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
      throw new Error("durationMs must be a positive safe integer");
    }

    if (!Number.isSafeInteger(now)) {
      throw new Error("now must be a safe integer timestamp");
    }

    const requestedExpiry = now + durationMs;
    if (!Number.isSafeInteger(requestedExpiry)) {
      throw new Error("lease expiry exceeds safe integer range");
    }

    return this.db.transactionAsync(async (tx) => {
      const row = await tx.prepareAsync(
        `SELECT * FROM deployment_activations
         WHERE activation_id = ?
         FOR UPDATE`,
      ).get<any>(activationId);

      if (!row) return { status: "NOT_FOUND" };

      const activation = mapActivation(row);

      if (isTerminalActivationStatus(activation.status)) {
        return { status: "TERMINAL" };
      }

      const leaseUntil = activation.lease_expires_at ?? 0;

      if (activation.lease_owner && leaseUntil > now) {
        if (activation.lease_owner === ownerId) {
          const renewed = await tx.prepareAsync(`
            UPDATE deployment_activations
            SET lease_expires_at = ?, updated_at = ?
            WHERE activation_id = ?
              AND lease_owner = ?
              AND fencing_token = ?
          `).run(
            requestedExpiry,
            now,
            activationId,
            ownerId,
            activation.fencing_token,
          );

          if (renewed.changes !== 1) {
            throw new Error("ACTIVATION_LEASE_RENEWAL_PERSISTENCE_FAILED");
          }

          return {
            status: "ALREADY_OWNED",
            ownerId,
            fencingToken: activation.fencing_token,
            leaseExpiresAt: requestedExpiry,
          };
        }

        return {
          status: "OWNERSHIP_HELD",
          leaseExpiresAt: leaseUntil,
        };
      }

      if (!Number.isSafeInteger(activation.fencing_token + 1)) {
        throw new Error("ACTIVATION_FENCING_TOKEN_OVERFLOW");
      }

      const nextToken = activation.fencing_token + 1;

      const acquired = await tx.prepareAsync(`
        UPDATE deployment_activations
        SET lease_owner = ?,
            lease_expires_at = ?,
            fencing_token = ?,
            updated_at = ?
        WHERE activation_id = ?
          AND version = ?
      `).run(
        ownerId,
        requestedExpiry,
        nextToken,
        now,
        activationId,
        activation.version,
      );

      if (acquired.changes !== 1) {
        throw new Error("ACTIVATION_LEASE_ACQUISITION_PERSISTENCE_FAILED");
      }

      await this.appendEvent(tx, {
        eventId,
        activationId,
        eventType: "ACTIVATION_LEASE_ACQUIRED",
        previousStatus: activation.status,
        nextStatus: activation.status,
        actor: ownerId,
        fencingToken: nextToken,
        provider: activation.provider,
        evidence: null,
        now,
      });

      return {
        status: "ACQUIRED",
        ownerId,
        fencingToken: nextToken,
        leaseExpiresAt: requestedExpiry,
      };
    });
  }
  async renewLease(
    activationId: string,
    ownerId: string,
    fencingToken: number,
    durationMs: number,
    now = Date.now(),
  ): Promise<boolean> {
    requiredString(ownerId, "ownerId");

    if (!Number.isSafeInteger(fencingToken) || fencingToken < 1) {
      throw new Error("fencingToken must be a positive safe integer");
    }

    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
      throw new Error("durationMs must be a positive safe integer");
    }

    if (!Number.isSafeInteger(now)) {
      throw new Error("now must be a safe integer timestamp");
    }

    const nextExpiry = now + durationMs;
    if (!Number.isSafeInteger(nextExpiry)) {
      throw new Error("lease expiry exceeds safe integer range");
    }

    return this.db.transactionAsync(async (tx) => {
      const row = await tx.prepareAsync(`
        SELECT status
        FROM deployment_activations
        WHERE activation_id = ?
        FOR UPDATE
      `).get<any>(activationId);

      if (!row || isTerminalActivationStatus(row.status)) {
        return false;
      }

      const result = await tx.prepareAsync(`
        UPDATE deployment_activations
        SET lease_expires_at = ?,
            updated_at = ?
        WHERE activation_id = ?
          AND lease_owner = ?
          AND fencing_token = ?
          AND lease_expires_at > ?
      `).run(
        nextExpiry,
        now,
        activationId,
        ownerId,
        fencingToken,
        now,
      );

      return result.changes === 1;
    });
  }
  async releaseLease(
    activationId: string,
    ownerId: string,
    fencingToken: number,
    eventId: string,
    now = Date.now(),
  ): Promise<boolean> {
    requiredString(ownerId, "ownerId");
    requiredString(eventId, "eventId");
    if (!Number.isSafeInteger(fencingToken) || fencingToken < 1) throw new Error("fencingToken must be a positive safe integer");
    if (!Number.isSafeInteger(now)) throw new Error("now must be a safe integer timestamp");
    return this.db.transactionAsync(async (tx) => {
      const row = await tx.prepareAsync(`SELECT * FROM deployment_activations WHERE activation_id = ? FOR UPDATE`).get<any>(activationId);
      if (!row) return false;
      const activation = mapActivation(row);
      if (activation.lease_owner !== ownerId || activation.fencing_token !== fencingToken) return false;
      if (activation.lease_expires_at === null || activation.lease_expires_at <= now) return false;
      const released = await tx.prepareAsync(`UPDATE deployment_activations SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE activation_id = ? AND lease_owner = ? AND fencing_token = ?
     AND lease_expires_at > ?`).run(now, activationId, ownerId, fencingToken, now);
      if (released.changes !== 1) throw new Error("ACTIVATION_LEASE_RELEASE_PERSISTENCE_FAILED");
      await this.appendEvent(tx, { eventId, activationId, eventType: "ACTIVATION_LEASE_RELEASED", previousStatus: activation.status, nextStatus: activation.status, actor: ownerId, fencingToken, provider: activation.provider, evidence: null, now });
      return true;
    });
  }

  async transition(
    input: ActivationTransitionInput,
  ): Promise<{ updated: boolean; activation?: DeploymentActivation }> {
    requiredString(input.eventId, "eventId");
    requiredString(input.ownerId, "ownerId");
    requiredString(input.actor, "actor");

    requiredString(input.activationId, "activationId");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion >= Number.MAX_SAFE_INTEGER) throw new Error("expectedVersion must be a non-negative safe integer below MAX_SAFE_INTEGER");
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) throw new Error("fencingToken must be a positive safe integer");
    const now = input.now ?? Date.now();
    if (!Number.isSafeInteger(now)) throw new Error("transition timestamp must be a safe integer");

    return this.db.transactionAsync(async (tx) => {
      const row = await tx.prepareAsync(
        `SELECT * FROM deployment_activations
         WHERE activation_id = ?
         FOR UPDATE`,
      ).get<any>(input.activationId);

      if (!row) return { updated: false };

      const current = mapActivation(row);

      if (
        current.version !== input.expectedVersion ||
        current.status !== input.expectedStatus ||
        current.lease_owner !== input.ownerId ||
        current.fencing_token !== input.fencingToken ||
        current.lease_expires_at === null ||
        current.lease_expires_at <= now
      ) {
        return { updated: false, activation: current };
      }

      if (!isLegalActivationTransition(current.status, input.nextStatus)) {
        throw new Error(
          `ILLEGAL_ACTIVATION_TRANSITION: ${current.status} -> ${input.nextStatus}`,
        );
      }

      if (input.nextStatus === "ACTIVE") {
        const observedAt = input.healthObservedAt;
        const maxAge = input.maxHealthEvidenceAgeMs ?? 60_000;

        if (
          input.healthVerdict !== "HEALTHY" ||
          observedAt === undefined ||
          !Number.isSafeInteger(observedAt) ||
          !Number.isSafeInteger(maxAge) ||
          maxAge <= 0 ||
          observedAt > now ||
          now - observedAt > maxAge
        ) {
          throw new Error("FRESH_POSITIVE_HEALTH_EVIDENCE_REQUIRED");
        }
      }

      if (current.status === "RECONCILIATION_REQUIRED") {
        if (!input.reconciliationEvidence?.trim()) {
          throw new Error("EXPLICIT_RECONCILIATION_EVIDENCE_REQUIRED");
        }
      }

      if (
        input.nextStatus === "ACTIVE" &&
        current.activated_at === null &&
        current.status !== "HEALTH_DEGRADED"
      ) {
        // The first ACTIVE transition must carry a successful health verdict.
        if (input.healthVerdict !== "HEALTHY") {
          throw new Error("POSITIVE_ACTIVATION_HEALTH_EVIDENCE_REQUIRED");
        }
      }

      const candidateTargetBindingValue =
        input.candidateTargetBinding === undefined
          ? undefined
          : input.candidateTargetBinding === null
            ? null
            : validateRouterTargetBinding(
                input.candidateTargetBinding,
                "CANDIDATE_TARGET",
              );

      if (candidateTargetBindingValue) {
        assertCandidateBindingMatchesActivation(
          candidateTargetBindingValue,
          current,
        );
      }

      const previousTargetBindingValue =
        input.previousTargetBinding === undefined
          ? undefined
          : input.previousTargetBinding === null
            ? null
            : validateRouterTargetBinding(
                input.previousTargetBinding,
                "PREVIOUS_TARGET",
              );

      if (
        previousTargetBindingValue &&
        previousTargetBindingValue.environment !== current.environment
      ) {
        throw new Error("PREVIOUS_TARGET_ENVIRONMENT_MISMATCH");
      }

      const nextVersion = current.version + 1;
      if (!Number.isSafeInteger(nextVersion) || nextVersion <= current.version) throw new Error("ACTIVATION_VERSION_OVERFLOW");
      const activationStartedAt =
        current.activation_started_at ??
        (input.nextStatus === "ACTIVATING" ? now : null);

      const activatedAt =
        input.nextStatus === "ACTIVE" ? now : current.activated_at;

      const completedAt =
        isTerminalActivationStatus(input.nextStatus) ? now : current.completed_at;

      const reconciledAt =
        current.status === "RECONCILIATION_REQUIRED" ? now : current.reconciled_at;

      const provider = input.provider === undefined
        ? current.provider
        : input.provider;

      const providerStatus = input.providerStatus === undefined
        ? current.provider_status
        : input.providerStatus;

      const providerDeploymentId = input.providerDeploymentId === undefined
        ? current.provider_deployment_id
        : input.providerDeploymentId;

      const candidateBinding = input.candidateTargetBinding === undefined
        ? current.candidate_target_binding
        : serialize(candidateTargetBindingValue);

      const previousBinding = input.previousTargetBinding === undefined
        ? current.previous_target_binding
        : serialize(previousTargetBindingValue);

      const failureReason = input.failureReason === undefined
        ? current.failure_reason
        : input.failureReason;

      const recoveryReason = input.recoveryReason === undefined
        ? current.recovery_reason
        : input.recoveryReason;

      const reconciliationEvidence =
        input.reconciliationEvidence === undefined
          ? current.reconciliation_evidence
          : input.reconciliationEvidence;

      const update = await tx.prepareAsync(`
        UPDATE deployment_activations
        SET status = ?,
            version = ?,
            updated_at = ?,
            activation_started_at = ?,
            activated_at = ?,
            completed_at = ?,
            reconciled_at = ?,
            provider = ?,
            provider_status = ?,
            provider_deployment_id = ?,
            candidate_target_binding = ?,
            previous_target_binding = ?,
            failure_reason = ?,
            recovery_reason = ?,
            reconciliation_evidence = ?
        WHERE activation_id = ?
          AND version = ?
          AND lease_owner = ?
          AND fencing_token = ?
          AND lease_expires_at > ?
      `).run(
        input.nextStatus,
        nextVersion,
        now,
        activationStartedAt,
        activatedAt,
        completedAt,
        reconciledAt,
        provider,
        providerStatus,
        providerDeploymentId,
        candidateBinding,
        previousBinding,
        failureReason,
        recoveryReason,
        reconciliationEvidence,
        input.activationId,
        input.expectedVersion,
        input.ownerId,
        input.fencingToken,
        now,
      );

      if (update.changes !== 1) {
        return { updated: false };
      }

      const eventEvidence = serialize({
        healthVerdict: input.healthVerdict,
        healthObservedAt: input.healthObservedAt,
        failureReason: input.failureReason,
        recoveryReason: input.recoveryReason,
        reconciliationEvidence: input.reconciliationEvidence,
      });

      await this.appendEvent(tx, {
        eventId: input.eventId,
        activationId: input.activationId,
        eventType: "STATUS_TRANSITION",
        previousStatus: current.status,
        nextStatus: input.nextStatus,
        actor: input.actor,
        fencingToken: input.fencingToken,
        provider,
        evidence: eventEvidence,
        now,
      });

      const updated = await tx.prepareAsync(
        "SELECT * FROM deployment_activations WHERE activation_id = ?",
      ).get<any>(input.activationId);

      return {
        updated: true,
        activation: updated ? mapActivation(updated) : undefined,
      };
    });
  }

  async listHealthCandidatesAfterCursor(
    afterActivationId: string | null,
    limit: number,
    environment?: string,
  ): Promise<DeploymentActivation[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new Error("limit must be an integer between 1 and 10000");
    }

    const cursor = afterActivationId ?? "";

    const rows = environment
      ? await this.db.prepareAsync(`
          SELECT * FROM deployment_activations
          WHERE status IN ('ACTIVE', 'HEALTH_DEGRADED')
            AND environment = ?
            AND activation_id > ?
          ORDER BY activation_id ASC
          LIMIT ?
        `).all<any>(environment, cursor, limit)
      : await this.db.prepareAsync(`
          SELECT * FROM deployment_activations
          WHERE status IN ('ACTIVE', 'HEALTH_DEGRADED')
            AND activation_id > ?
          ORDER BY activation_id ASC
          LIMIT ?
        `).all<any>(cursor, limit);

    return rows.map(mapActivation);
  }

  async getHealthCheckpoint(
    scopeKey: string,
  ): Promise<ActivationCheckpoint | null> {
    const row = await this.db.prepareAsync(`
      SELECT cursor, generation
      FROM deployment_activation_health_checkpoints
      WHERE scope_key = ?
    `).get<any>(scopeKey);

    if (!row) return null;

    return {
      cursor: row.cursor ?? null,
      generation: asNumber(row.generation),
    };
  }

  async setHealthCheckpoint(
    scopeKey: string,
    expectedGeneration: number,
    nextCursor: string | null,
    now = Date.now(),
  ): Promise<boolean> {
    requiredString(scopeKey, "scopeKey");
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0 || expectedGeneration >= Number.MAX_SAFE_INTEGER) throw new Error("expectedGeneration must be a non-negative safe integer below MAX_SAFE_INTEGER");
    if (!Number.isSafeInteger(now)) throw new Error("now must be a safe integer timestamp");
    return this.db.transactionAsync(async (tx) => {
      if (expectedGeneration === 0) {
        const inserted = await tx.prepareAsync(`INSERT INTO deployment_activation_health_checkpoints (scope_key, cursor, generation, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT (scope_key) DO NOTHING`).run(scopeKey, nextCursor, now);
        if (inserted.changes === 1) return true;
      }
      const updated = await tx.prepareAsync(`UPDATE deployment_activation_health_checkpoints SET cursor = ?, generation = generation + 1, updated_at = ? WHERE scope_key = ? AND generation = ?`).run(nextCursor, now, scopeKey, expectedGeneration);
      return updated.changes === 1;
    });
  }

  async recordHealthObservation(
    input: ActivationHealthObservationInput,
  ): Promise<{ recorded: boolean; activation?: DeploymentActivation }> {
    requiredString(input.activationId, "activationId");
    requiredString(input.eventId, "eventId");
    requiredString(input.ownerId, "ownerId");
    requiredString(input.actor, "actor");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
      throw new Error("expectedVersion must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) {
      throw new Error("fencingToken must be a positive safe integer");
    }
    const now = input.now ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("now must be a non-negative safe integer timestamp");
    }
    if (!Number.isSafeInteger(input.observedAt) || input.observedAt < 0 || input.observedAt > now) {
      throw new Error("observedAt must be a valid timestamp no later than now");
    }
    if (input.expectedStatus !== "ACTIVE" && input.expectedStatus !== "HEALTH_DEGRADED") {
      throw new Error("Health observations require ACTIVE or HEALTH_DEGRADED status");
    }
    if (input.provider != null) requiredString(input.provider, "provider");
    if (input.providerStatus != null) requiredString(input.providerStatus, "providerStatus");
    const evidence = serialize({
      verdict: input.verdict,
      observedAt: input.observedAt,
      providerStatus: input.providerStatus ?? null,
      detail: input.evidence ?? null,
    });
    if (!evidence) throw new Error("HEALTH_OBSERVATION_EVIDENCE_SERIALIZATION_FAILED");

    return this.db.transactionAsync(async (tx) => {
      const row = await tx.prepareAsync(
        `SELECT * FROM deployment_activations
         WHERE activation_id = ?
         FOR UPDATE`,
      ).get<any>(input.activationId);
      if (!row) return { recorded: false };
      const current = mapActivation(row);
      if (
        current.version !== input.expectedVersion ||
        current.status !== input.expectedStatus ||
        current.lease_owner !== input.ownerId ||
        current.fencing_token !== input.fencingToken ||
        current.lease_expires_at === null ||
        current.lease_expires_at <= now
      ) {
        return { recorded: false, activation: current };
      }
      await this.appendEvent(tx, {
        eventId: input.eventId,
        activationId: input.activationId,
        eventType: "HEALTH_OBSERVED",
        previousStatus: current.status,
        nextStatus: current.status,
        actor: input.actor,
        fencingToken: input.fencingToken,
        provider: input.provider === undefined ? current.provider : input.provider,
        evidence,
        now,
      });
      return { recorded: true, activation: current };
    });
  }
  async recordProviderObservation(
    input: ActivationProviderObservationInput,
  ): Promise<{ recorded: boolean; activation?: DeploymentActivation }> {
    requiredString(input.activationId, "activationId");
    requiredString(input.eventId, "eventId");
    requiredString(input.ownerId, "ownerId");
    requiredString(input.actor, "actor");
    requiredString(input.provider, "provider");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
      throw new Error("expectedVersion must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) {
      throw new Error("fencingToken must be a positive safe integer");
    }
    if (!isRecoverableActivationStatus(input.expectedStatus)) {
      throw new Error("Provider observations require a recoverable activation status");
    }
    const now = input.now ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("now must be a non-negative safe integer timestamp");
    }
    if (!Number.isSafeInteger(input.observedAt) || input.observedAt < 0 || input.observedAt > now) {
      throw new Error("observedAt must be a valid timestamp no later than now");
    }
    const detail = serializeProviderEvidence(input.evidence);
    const evidence = JSON.stringify({
      schemaVersion: 1,
      observedAt: input.observedAt,
      detail: JSON.parse(detail),
    });

    return this.db.transactionAsync(async (tx) => {
      const row = await tx.prepareAsync(
        `SELECT * FROM deployment_activations
         WHERE activation_id = ?
         FOR UPDATE`,
      ).get<any>(input.activationId);
      if (!row) return { recorded: false };
      const current = mapActivation(row);
      if (
        current.version !== input.expectedVersion ||
        current.status !== input.expectedStatus ||
        !isRecoverableActivationStatus(current.status) ||
        current.lease_owner !== input.ownerId ||
        current.fencing_token !== input.fencingToken ||
        current.lease_expires_at === null ||
        current.lease_expires_at <= now
      ) {
        return { recorded: false, activation: current };
      }
      await this.appendEvent(tx, {
        eventId: input.eventId,
        activationId: input.activationId,
        eventType: "PROVIDER_IDENTITY_OBSERVED",
        previousStatus: current.status,
        nextStatus: current.status,
        actor: input.actor,
        fencingToken: input.fencingToken,
        provider: input.provider,
        evidence,
        now,
      });
      return { recorded: true, activation: current };
    });
  }
  async listEvents(
    activationId: string,
  ): Promise<ActivationEvent[]> {
    const rows = await this.db.prepareAsync(`
      SELECT * FROM deployment_activation_events
      WHERE activation_id = ?
      ORDER BY event_sequence ASC
    `).all<any>(activationId);

    return rows.map((row) => ({
      ...row,
      event_sequence: asNumber(row.event_sequence),
      fencing_token: nullableNumber(row.fencing_token),
      created_at: asNumber(row.created_at),
    })) as ActivationEvent[];
  }

  private async appendEvent(
    tx: AsyncNexusEngine,
    input: {
      eventId: string;
      activationId: string;
      eventType: string;
      previousStatus: string | null;
      nextStatus: string | null;
      actor: string | null;
      fencingToken: number | null;
      provider: string | null;
      evidence: string | null;
      now: number;
    },
  ): Promise<void> {
    requiredString(input.eventId, "eventId");
    requiredString(input.activationId, "activationId");
    requiredString(input.eventType, "eventType");
    if (!Number.isSafeInteger(input.now) || input.now < 0) throw new Error("DEPLOYMENT_ACTIVATION_EVENT_TIMESTAMP_INVALID");
    if (input.fencingToken !== null && (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 0)) throw new Error("DEPLOYMENT_ACTIVATION_EVENT_FENCING_TOKEN_INVALID");
    for (const [field, value] of [["previousStatus", input.previousStatus], ["nextStatus", input.nextStatus], ["actor", input.actor], ["provider", input.provider]] as const) {
      if (value !== null && (typeof value !== "string" || value.trim().length === 0)) throw new Error(`DEPLOYMENT_ACTIVATION_EVENT_${field.toUpperCase()}_INVALID`);
    }
    if (input.evidence !== null && (typeof input.evidence !== "string" || input.evidence.trim().length === 0)) throw new Error("DEPLOYMENT_ACTIVATION_EVENT_EVIDENCE_INVALID");
    if (!Number.isSafeInteger(input.now)) throw new Error("event timestamp must be a safe integer");
    const sequenceRow = await tx.prepareAsync(`SELECT COALESCE(MAX(event_sequence), 0) AS max_sequence FROM deployment_activation_events WHERE activation_id = ?`).get<any>(input.activationId);
    const maxSequence = asNumber(sequenceRow?.max_sequence ?? 0);
    const nextSequence = maxSequence + 1;
    if (!Number.isSafeInteger(maxSequence) || maxSequence < 0 || !Number.isSafeInteger(nextSequence) || nextSequence < 1) throw new Error("DEPLOYMENT_ACTIVATION_EVENT_SEQUENCE_INVALID");
    const inserted = await tx.prepareAsync(`INSERT INTO deployment_activation_events (event_id, activation_id, event_sequence, event_type, previous_status, next_status, actor, fencing_token, provider, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.eventId, input.activationId, nextSequence, input.eventType, input.previousStatus, input.nextStatus, input.actor, input.fencingToken, input.provider, input.evidence, input.now);
    if (inserted.changes !== 1) throw new Error("DEPLOYMENT_ACTIVATION_EVENT_PERSISTENCE_FAILED");
  }
}
