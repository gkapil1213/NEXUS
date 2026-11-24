// src/core/release-deployment-intent.ts
// Phase 103: durable release deployment intent. Deterministic key from immutable
// inputs = natural idempotency. Lives in ExecutionStore (SQLite) for real
// durability across process restarts.

import { Err } from "./errors";
import type { PersistenceMode } from "./persistence-mode";
import type { ExecutionStore, ReleaseDeploymentIntent, ReleaseIntentStatus } from "./execution-store";

export interface ReleaseIntentInput {
  // Phase 119: rollback linkage.
  intentKind?: "DEPLOY" | "ROLLBACK";
  rollbackTargetReleaseId?: string | null;
  rollbackJobId?: string | null;
  releaseId: string;
  executionId: string;
  attemptId: string;
  artifactId: string;
  artifactDigest: string;
  commitSha: string;
  environment: string;
  projectId?: string | null;
  imageRepository: string;
  imageTag: string;
  imageId: string | null;
  imageDigest: string;
  containerName: string;
  containerPort: number;
}

export interface AcquireResult {
  acquired: boolean;
  holder: string | null;
  expiresAt: number | null;
}

export const DEFAULT_LEASE_MS = 120_000;

export class ReleaseDeploymentIntentService {
  constructor(
    private readonly store: ExecutionStore,
    readonly persistenceMode: PersistenceMode = "sqlite",
  ) {}

  /** Deterministic key binding every immutable input. Same logical deploy = same key. */
  computeKey(input: ReleaseIntentInput): string {
    // Phase 119: rollback intents use a distinct key space.
    if ((input.intentKind ?? "DEPLOY") === "ROLLBACK") {
      return [
        "rollback",
        input.rollbackTargetReleaseId ?? "",
        input.environment,
        input.rollbackJobId ?? input.executionId,
      ].join("|");
    }
    return [
      "intent",
      input.releaseId,
      input.executionId,
      input.attemptId,
      input.artifactId,
      input.artifactDigest,
      input.commitSha,
      input.environment,
      input.imageRepository,
      input.imageTag,
      input.imageId ?? "",
      input.imageDigest,
    ].join("|");
  }

  /**
   * Idempotent. Two calls with identical inputs return the same intent.
   * `created=false` means an intent already existed (idempotent hit).
   * Never mutates an existing intent's immutable fields.
   */
  async getOrCreate(input: ReleaseIntentInput): Promise<{ intent: ReleaseDeploymentIntent; created: boolean }> {
    const intentKey = this.computeKey(input);
    const __result = this.store.createReleaseIntentIdempotent({
      intentKey,
      releaseId: input.releaseId,
      executionId: input.executionId,
      attemptId: input.attemptId,
      artifactId: input.artifactId,
      artifactDigest: input.artifactDigest,
      commitSha: input.commitSha,
      environment: input.environment,
      projectId: input.projectId ?? null,
      imageRepository: input.imageRepository,
      imageTag: input.imageTag,
      imageId: input.imageId,
      imageDigest: input.imageDigest,
      containerName: input.containerName,
      containerPort: input.containerPort,
      intentKind: input.intentKind ?? "DEPLOY",
      rollbackTargetReleaseId: input.rollbackTargetReleaseId ?? null,
      rollbackJobId: input.rollbackJobId ?? null,
    });
    return __result;
  }

  get(intentKey: string): ReleaseDeploymentIntent | undefined {
    return this.store.getReleaseIntent(intentKey);
  }

  requestCancellation(intentKey: string): boolean {
    return this.store.requestIntentCancellation(intentKey);
  }

  acknowledgeCancellation(intentKey: string): boolean {
    return this.store.acknowledgeIntentCancellation(intentKey);
  }
  transition(
    intentKey: string,
    status: ReleaseIntentStatus,
    patch: { deploymentId?: string | null; failureReason?: string | null; recoveryReason?: string | null; provider?: string | null; providerStatus?: string | null; providerDeploymentId?: string | null; startedAt?: number | null; completedAt?: number | null; reconciledAt?: number | null; recoveryAttempts?: number | null; nextRetryAt?: number | null; lastFailureClass?: string | null; reconciliationEvidence?: string | null; lastRecoveryDecision?: string | null; lastRecoveryDecisionAt?: number | null } = {},
  ): ReleaseDeploymentIntent | undefined {
    return this.store.updateReleaseIntentStatus(intentKey, status, patch);
  }

  /**
   * Phase 174: fenced transition. Only the current, non-expired lease owner
   * may mutate the intent; optionally gated to an expected status set.
   * Returns { updated: false } for a stale worker.
   */
  transitionIfOwned(
    intentKey: string,
    status: ReleaseIntentStatus,
    workerId: string,
    patch: { deploymentId?: string | null; failureReason?: string | null; recoveryReason?: string | null; provider?: string | null; providerStatus?: string | null; providerDeploymentId?: string | null; startedAt?: number | null; completedAt?: number | null; reconciledAt?: number | null; recoveryAttempts?: number | null; nextRetryAt?: number | null; lastFailureClass?: string | null; reconciliationEvidence?: string | null; lastRecoveryDecision?: string | null; lastRecoveryDecisionAt?: number | null } = {},
    expectedStatuses?: ReleaseIntentStatus[],
  ): { updated: boolean; intent: ReleaseDeploymentIntent | undefined } {
    return this.store.updateReleaseIntentStatusIfOwned(intentKey, status, workerId, patch, expectedStatuses);
  }

  acquireLease(intentKey: string, workerId: string, durationMs = DEFAULT_LEASE_MS): AcquireResult {
    return this.store.acquireReleaseIntentLease(intentKey, workerId, durationMs);
  }

  renewLease(intentKey: string, workerId: string, durationMs = DEFAULT_LEASE_MS): boolean {
    return this.store.renewReleaseIntentLease(intentKey, workerId, durationMs);
  }

  releaseLease(intentKey: string, workerId: string): boolean {
    return this.store.releaseReleaseIntentLease(intentKey, workerId);
  }

  listRecoverable(): ReleaseDeploymentIntent[] {
    return this.store.listRecoverableReleaseIntents();
  }
  /** Phase 123: list intents by status. Reuses the durable store query. */
  listByStatus(status: ReleaseIntentStatus): ReleaseDeploymentIntent[] {
    return this.store.listReleaseIntentsByStatus(status);
  }

  /**
   * Phase 130: check for another intent in the same environment that is still
   * non-terminal. Used by ReleaseDeploymentBridge to prevent concurrent
   * deployments to the same environment. `excludeIntentKey` is the caller's
   * own intent key (which may itself be non-terminal at check time).
   */
  hasActiveIntentForEnvironment(environment: string, excludeIntentKey: string): boolean {
    const nonTerminal: ReleaseIntentStatus[] = [
      'PENDING',
      'AUTHORIZED',
      'DEPLOYMENT_INTENT_CREATED',
      'DEPLOYING',
      'HEALTH_CHECKING',
      'SMOKE_TESTING',
      'ROLLING_BACK',
      'RECOVERY_REQUIRED',
    ];
    for (const s of nonTerminal) {
      const list = this.store.listReleaseIntentsByStatus(s);
      for (const i of list) {
        if (i.environment === environment && i.intentKey !== excludeIntentKey) return true;
      }
    }
    return false;
  }

  // ============================================================
  // Phase 183b: async siblings. Same business logic; routes through
  // ExecutionStore's async Postgres path when shared mode is active.
  // Bridge selects sync vs async per call based on hasAsyncBackend().
  // ============================================================

  hasAsyncBackend(): boolean {
    return this.store.hasAsyncBackend();
  }

  /**
   * REC-01: Shared mode must use PostgreSQL exclusively.
   * Never infer standalone mode from backend availability.
   */
  private requireSharedBackend(): void {
    if (this.persistenceMode === "shared" && !this.store.hasPostgresAsyncBackend()) {
      throw new Error(
        "REC-01: shared persistence requires the PostgreSQL async intent backend; SQLite fallback is forbidden",
      );
    }
  }

  /** REC-01: authoritative idempotent intent creation. */
  async getOrCreateAuthoritative(
    input: ReleaseIntentInput,
  ): Promise<{ intent: ReleaseDeploymentIntent; created: boolean }> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.getOrCreateAsync(input);
    }
    return this.getOrCreate(input);
  }

  /** REC-01: authoritative intent read. */
  async getAuthoritative(
    intentKey: string,
  ): Promise<ReleaseDeploymentIntent | undefined> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.getAsync(intentKey);
    }
    return this.get(intentKey);
  }

  /** REC-01: authoritative cancellation request. */
  async requestCancellationAuthoritative(intentKey: string): Promise<boolean> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.requestCancellationAsync(intentKey);
    }
    return this.requestCancellation(intentKey);
  }

  /** REC-01: authoritative cancellation acknowledgement. */
  async acknowledgeCancellationAuthoritative(intentKey: string): Promise<boolean> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.acknowledgeCancellationAsync(intentKey);
    }
    return this.acknowledgeCancellation(intentKey);
  }

  /** REC-01: authoritative status transition. */
  async transitionAuthoritative(
    intentKey: string,
    status: ReleaseIntentStatus,
    patch: Parameters<ReleaseDeploymentIntentService["transition"]>[2] = {},
  ): Promise<ReleaseDeploymentIntent | undefined> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.transitionAsync(intentKey, status, patch);
    }
    return this.transition(intentKey, status, patch);
  }

  /** REC-01: authoritative fenced status transition. */
  async transitionIfOwnedAuthoritative(
    intentKey: string,
    status: ReleaseIntentStatus,
    workerId: string,
    patch: Parameters<ReleaseDeploymentIntentService["transitionIfOwned"]>[3] = {},
    expectedStatuses?: ReleaseIntentStatus[],
  ): Promise<{ updated: boolean; intent: ReleaseDeploymentIntent | undefined }> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.transitionIfOwnedAsync(
        intentKey,
        status,
        workerId,
        patch,
        expectedStatuses,
      );
    }
    return this.transitionIfOwned(
      intentKey,
      status,
      workerId,
      patch,
      expectedStatuses,
    );
  }

  /** REC-01: authoritative lease acquisition. */
  async acquireLeaseAuthoritative(
    intentKey: string,
    workerId: string,
    durationMs = DEFAULT_LEASE_MS,
  ): Promise<AcquireResult> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.acquireLeaseAsync(intentKey, workerId, durationMs);
    }
    return this.acquireLease(intentKey, workerId, durationMs);
  }

  /** REC-01: authoritative lease renewal. */
  async renewLeaseAuthoritative(
    intentKey: string,
    workerId: string,
    durationMs = DEFAULT_LEASE_MS,
  ): Promise<boolean> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.renewLeaseAsync(intentKey, workerId, durationMs);
    }
    return this.renewLease(intentKey, workerId, durationMs);
  }

  /** REC-01: authoritative lease release. */
  async releaseLeaseAuthoritative(
    intentKey: string,
    workerId: string,
  ): Promise<boolean> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.releaseLeaseAsync(intentKey, workerId);
    }
    return this.releaseLease(intentKey, workerId);
  }

  /** REC-01: authoritative recoverable-intent listing. */
  async listRecoverableAuthoritative(): Promise<ReleaseDeploymentIntent[]> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.listRecoverableAsync();
    }
    return this.listRecoverable();
  }

  /** REC-01: authoritative status listing. */
  async listByStatusAuthoritative(
    status: ReleaseIntentStatus,
  ): Promise<ReleaseDeploymentIntent[]> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.listByStatusAsync(status);
    }
    return this.listByStatus(status);
  }

  /** REC-01: authoritative environment concurrency check. */
  async hasActiveIntentForEnvironmentAuthoritative(
    environment: string,
    excludeIntentKey: string,
  ): Promise<boolean> {
    if (this.persistenceMode === "shared") {
      this.requireSharedBackend();
      return this.hasActiveIntentForEnvironmentAsync(
        environment,
        excludeIntentKey,
      );
    }
    return this.hasActiveIntentForEnvironment(environment, excludeIntentKey);
  }

  async getOrCreateAsync(input: ReleaseIntentInput): Promise<{ intent: ReleaseDeploymentIntent; created: boolean }> {
    const intentKey = this.computeKey(input);
    return this.store.createReleaseIntentIdempotentAsync({
      intentKey,
      releaseId: input.releaseId,
      executionId: input.executionId,
      attemptId: input.attemptId,
      artifactId: input.artifactId,
      artifactDigest: input.artifactDigest,
      commitSha: input.commitSha,
      environment: input.environment,
      projectId: input.projectId ?? null,
      imageRepository: input.imageRepository,
      imageTag: input.imageTag,
      imageId: input.imageId,
      imageDigest: input.imageDigest,
      containerName: input.containerName,
      containerPort: input.containerPort,
      intentKind: input.intentKind ?? "DEPLOY",
      rollbackTargetReleaseId: input.rollbackTargetReleaseId ?? null,
      rollbackJobId: input.rollbackJobId ?? null,
    });
  }

  async getAsync(intentKey: string): Promise<ReleaseDeploymentIntent | undefined> {
    return this.store.getReleaseIntentAsync(intentKey);
  }

  async requestCancellationAsync(intentKey: string): Promise<boolean> {
    return this.store.requestIntentCancellationAsync(intentKey);
  }

  async acknowledgeCancellationAsync(intentKey: string): Promise<boolean> {
    return this.store.acknowledgeIntentCancellationAsync(intentKey);
  }

  async transitionAsync(
    intentKey: string,
    status: ReleaseIntentStatus,
    patch: Parameters<ReleaseDeploymentIntentService["transition"]>[2] = {},
  ): Promise<ReleaseDeploymentIntent | undefined> {
    return this.store.updateReleaseIntentStatusAsync(intentKey, status, patch);
  }

  async transitionIfOwnedAsync(
    intentKey: string,
    status: ReleaseIntentStatus,
    workerId: string,
    patch: Parameters<ReleaseDeploymentIntentService["transitionIfOwned"]>[3] = {},
    expectedStatuses?: ReleaseIntentStatus[],
  ): Promise<{ updated: boolean; intent: ReleaseDeploymentIntent | undefined }> {
    return this.store.updateReleaseIntentStatusIfOwnedAsync(intentKey, status, workerId, patch, expectedStatuses);
  }

  async acquireLeaseAsync(intentKey: string, workerId: string, durationMs = DEFAULT_LEASE_MS): Promise<AcquireResult> {
    return this.store.acquireReleaseIntentLeaseAsync(intentKey, workerId, durationMs);
  }

  async renewLeaseAsync(intentKey: string, workerId: string, durationMs = DEFAULT_LEASE_MS): Promise<boolean> {
    return this.store.renewReleaseIntentLeaseAsync(intentKey, workerId, durationMs);
  }

  async releaseLeaseAsync(intentKey: string, workerId: string): Promise<boolean> {
    return this.store.releaseReleaseIntentLeaseAsync(intentKey, workerId);
  }

  async listRecoverableAsync(): Promise<ReleaseDeploymentIntent[]> {
    return this.store.listRecoverableReleaseIntentsAsync();
  }

  async listByStatusAsync(status: ReleaseIntentStatus): Promise<ReleaseDeploymentIntent[]> {
    return this.store.listReleaseIntentsByStatusAsync(status);
  }
  /** Phase 239: atomic acquire-or-renew supervisor lease. */
  async acquireSupervisorLeaseAsync(
    scopeKey: string,
    ownerId: string,
    ttlMs: number,
    now?: number,
  ): Promise<{
    acquired: boolean;
    generation: number | null;
    leaseUntil: number | null;
    heldBy: string | null;
  }> {
    return this.store.acquireSupervisorLeaseAsync(scopeKey, ownerId, ttlMs, now);
  }

  /** Phase 239: fenced renewal. */
  async renewSupervisorLeaseAsync(
    scopeKey: string,
    ownerId: string,
    generation: number,
    ttlMs: number,
  ): Promise<boolean> {
    return this.store.renewSupervisorLeaseAsync(scopeKey, ownerId, generation, ttlMs);
  }

  /** Phase 239: fenced release. */
  async releaseSupervisorLeaseAsync(
    scopeKey: string,
    ownerId: string,
    generation: number,
  ): Promise<boolean> {
    return this.store.releaseSupervisorLeaseAsync(scopeKey, ownerId, generation);
  }

  /** Phase 239: read supervisor lease. */
  async getSupervisorLeaseAsync(
    scopeKey: string,
  ): Promise<{ ownerId: string; generation: number; leaseUntil: number } | null> {
    return this.store.getSupervisorLeaseAsync(scopeKey);
  }

  /** Phase 238: read durable active-health fairness checkpoint for a scope. */
  async getActiveHealthCheckpointAsync(
    scopeKey: string,
  ): Promise<{ cursor: string | null; generation: number } | null> {
    return this.store.getActiveHealthCheckpointAsync(scopeKey);
  }

  /** Phase 238 fix: CAS on generation. */
  async setActiveHealthCheckpointAsync(
    scopeKey: string,
    expectedGeneration: number,
    nextCursor: string | null,
  ): Promise<boolean> {
    return this.store.setActiveHealthCheckpointAsync(scopeKey, expectedGeneration, nextCursor);
  }

  /** Phase 237: keyset-paginated ACTIVE listing for fair health observation. */
  async listActiveIntentsAfterCursorAsync(
    afterIntentKey: string | null,
    limit: number,
    environment?: string,
  ): Promise<ReleaseDeploymentIntent[]> {
    return this.store.listActiveIntentsAfterCursorAsync(afterIntentKey, limit, environment);
  }

  async hasActiveIntentForEnvironmentAsync(environment: string, excludeIntentKey: string): Promise<boolean> {
    const nonTerminal: ReleaseIntentStatus[] = [
      'PENDING',
      'AUTHORIZED',
      'DEPLOYMENT_INTENT_CREATED',
      'DEPLOYING',
      'HEALTH_CHECKING',
      'SMOKE_TESTING',
      'ROLLING_BACK',
      'RECOVERY_REQUIRED',
    ];
    for (const s of nonTerminal) {
      const list = await this.store.listReleaseIntentsByStatusAsync(s);
      for (const i of list) {
        if (i.environment === environment && i.intentKey !== excludeIntentKey) return true;
      }
    }
    return false;
  }
}
