/**
 * NEXUS Phase 1 - NexusKernel.
 *
 * The platform foundation: initializes persistence, events, audit, agents,
 * services and orchestration in a strict order, tracks boot steps for the
 * UI, and fails loudly (never partially-silently) when a subsystem cannot
 * start. Contains no business logic - that lives in services and agents.
 */
import { AuditService, redactText, redactMetadata } from "./audit";
import { AgentRegistry, InspectorAgent } from "./agents";
import { CONFIG, configBlocked, safeConfigView } from "./config";
import { openEngine, probeEngine, nid, randomTokenHex, type NexusEngine } from "./db";
import { resolvePersistenceMode } from "./persistence-mode";
import { resolveBackendConfig } from "./backend-config";
import { PgClient, setPgClient, getPgClient } from "./pg-client";
import { bootstrapPgSchema } from "./pg-bootstrap";
import { PgAsyncEngine } from "./pg-async-engine";
import { Err, NexusError } from "./errors";
import { EventService } from "./events";
import { NexusOrchestrator } from "./orchestration";
import { ArtifactService, ExecutionService, EvidenceService, ProjectService, type ServiceContext } from "./services";
import {
  AuthorizationService,
  IdentityService,
  LocalSecretProvider,
  SessionService,
  createUserRecord,
  toPublicUser,
  verifyPassword,
  type SecretProvider,
} from "./security";
import { GitHubService } from "./github";
import { ExecutionStore } from "./execution-store";
import { ArtifactStore } from "./artifact-store";
import { EngineeringRunService } from "./engineering-run-service";
import { EngineeringPlanningOrchestrator } from "./engineering-planning-orchestrator";
import { EngineeringImplementationOrchestrator } from "./engineering-implementation-orchestrator";
import { EngineeringBuildExecutor } from "./engineering-build-executor";
import { EngineeringTestExecutor } from "./engineering-test-executor";
import { EngineeringDiagnosisExecutor } from "./engineering-diagnosis-executor";
import { EngineeringRepairExecutor } from "./engineering-repair-executor";
import { EngineeringSecurityReviewExecutor } from "./engineering-security-review-executor";
import { EngineeringReleaseReadyExecutor } from "./engineering-release-ready-executor";
import { EngineeringStageExecutor } from "./engineering-stage-executor";
import { EngineeringCapabilityRegistry } from "./engineering-capability-registry";
import { createRuntimeCommandExecutor } from "./runtime-command-adapter";
import { DispatchService } from "./dispatch-service";
import { ExecutionEngine, type ExecutionDeps } from "./execution-engine";
import { WorkerRegistry } from "./worker-registry";
import { LeaseManager } from "./lease-manager";
import { RetryEngine } from "./retry-engine";
import { JobDispatcher } from "./job-dispatcher";
import { RemoteWorkerStore } from "./remote-worker-store";
import { RemoteWorkerRegistry } from "./remote-worker-registry";
import { WorkerAuthentication } from "./worker-authentication";
import { resolveHmacProvider } from "./hmac-provider-resolver";
import type { WorkerGateway } from "./worker-gateway";
import type { RemoteExecutionAdapter } from "./remote-execution-adapter";
import { SqliteWorkerAuthStore } from "./sqlite-worker-auth-store";
import { ExecutionAdapterRegistry } from "./execution-adapter-registry";
import { RemoteExecutionManager } from "./remote-execution-manager";
import { SkippedEnvironmentRemoteAdapter } from "./skipped-environment-adapter";
import { SkippedEnvironmentExecutionAdapter } from "./skipped-environment-execution-adapter";
import type { ExecutionAdapterRequest } from "./execution-adapter";
import { AgentPolicyEngine, ExecutionPolicyEngine, AgentExecutionService } from "./execution-policy";
import type { AuditRecord, ExecutionSandbox, BootStep, HealthReport, OperationalHealthSnapshot, OperationalComponentHealth, OperationalComponentStatus, PublicUser, Session, SubsystemHealth, User } from "./types";
import { ProjectDetector } from "./devops";
import {
  PipelineAgent,
  PipelineValidator,
  GitHubActionsGenerator,
  GitLabCIGenerator,
  GitHubProvider,
  GitLabProvider,
  CiPipelineEngine,
  type CiCicdBridge,
} from "./cicd";
import { CICDProviderRegistry } from "./cicd-provider-registry";
import { CICDRunManager } from "./cicd-run-manager";
import { GitHubActionsCICDProvider } from "./github-actions-cicd-provider";
import { BrowserSandbox, FileAccessPolicy, WorkspaceService, DEFAULT_WORKSPACE_LIMITS } from "./workspace";
import { RuntimeBridge, getHostBridge, TokenBoundExecutor, DockerAdapter, PlaywrightAdapter, SmokeTestService } from "./runtime";
import { DeploymentHistoryService } from "./deployment-history";
import { CanonicalDeploymentOrchestrator } from "./deployment-orchestrator";
import { SecurityApi } from "./security-api";
import { ExecutionAuditProvenanceService } from "./execution-audit-provenance-service";
import { ProjectMembershipStore } from "./project-membership-store";
import { ProjectMembershipService } from "./project-membership-service";
import { SecurityReleaseGate } from "./security-release-gate";
import { ProductionReleaseDecisionService } from "./production-release-decision";
import { ProductionReleaseEnforcementService } from "./production-release-enforcement";
import { ReleaseExecutionGate } from "./release-execution-gate";
import { ReleaseDeploymentExecutor } from "./release-deployment-executor";
import { DeploymentActivationService } from "./deployment-activation-service";
import { Phase313ActivationOrchestrator } from "./phase313-activation-orchestrator";
import { Phase313DeploymentExecutor } from "./phase313-deployment-executor";
import { DeploymentActivationStore } from "./deployment-activation-store";
import { createCloudActivationAdapter } from "./cloud-activation-adapters";
import { NoopTrafficRouter } from "./traffic-router";
import { discoverTrafficRouter } from "./traffic-router-factory";
import { ReleaseDeploymentBridge } from "./deployment-release-bridge";
import { ReleaseDeploymentIntentService } from "./release-deployment-intent";
import { AwsEcsIdentityService } from "./aws-ecs-identity-service";
import { AwsEcsIdentityResolver } from "./aws-ecs-identity-resolver";
import { SpawnAwsCliRunner } from "./aws-traffic-router";
import { DockerDeploymentObserver } from "./docker-deployment-observer";
import type { CicdReconciliationService } from "./cicd-reconciliation.service";
import type { CicdReconciliationScheduler } from "./cicd-reconciliation-scheduler";
import type { CiReconciliationOwnershipService } from "./ci-reconciliation-ownership.service";
import type { CiArtifactReconciliationService } from "./ci-artifact-reconciliation.service";
import { ReleaseRecoveryService } from "./release-recovery";
import { ReleaseRecoveryExecutor, type RecoveryRunReport } from "./release-recovery-executor";
import { ReleaseRecoveryEvidenceReconciler } from "./release-recovery-evidence-reconciliation";
import { ReleaseRecoverySupervisor, type RecoverySupervisorStatus } from "./release-recovery-supervisor";
import { DistributedScheduler, type SchedulerTickReport } from "./distributed-scheduler";
import { EngineeringRunEventDrainer, type DrainReport } from "./engineering-run-event-drainer";
import { RecoveryOperationsService } from "./recovery-operations";
import { RecoveryControlService } from "./recovery-control-service";
import { DriftObservationSupervisor, type DriftObservationSupervisorStatus, type DriftObservationScope } from "./drift-observation-supervisor";

export interface KernelServices {
  engine: NexusEngine;
  events: EventService;
  audit: AuditService;
  memberships: ProjectMembershipStore;
  membershipService: ProjectMembershipService;
  registry: AgentRegistry;
  orchestrator: NexusOrchestrator;
  projects: ProjectService;
  executions: ExecutionService;
  evidence: EvidenceService;
  artifacts: ArtifactService;
  sessions: SessionService;
  secrets: SecretProvider;
  github: GitHubService;
  persistenceMode?: "sqlite" | "shared";
  // Phase 314: GitHub integration subsystem (optional; requires NEXUS_GITHUB_CREDENTIALS_KEY + NEXUS_GITHUB_CREDENTIALS_KID).
  githubCredentials?: import("./github/github-credential-repository").GitHubCredentialRepository;
  githubCredentialsAsync?: import("./github/github-credential-repository-async").GitHubCredentialRepositoryAsync;
  githubResolver?: import("./github/github-credential-resolver").GitHubCredentialResolver;
  githubResolverAsync?: import("./github/github-credential-resolver-async").GitHubCredentialResolverAsync;
  githubApiClient?: import("./github/github-api-client").GitHubApiClient;
  githubOAuth?: import("./github/github-oauth-service").GitHubOAuthService;
  githubAudit?: import("./github/github-audit-service").GitHubAuditService;
  // Phase 2 Pass 1 - centralized authorization + identity lifecycle.
  authz: AuthorizationService;
  identity: IdentityService;
  // Phase 2 Pass 2 - secure agent execution & execution policy.
  agentPolicy: AgentPolicyEngine;
  execPolicy: ExecutionPolicyEngine;
  agentExec: AgentExecutionService;
  // Phase 2 Pass 3 - workspace isolation & sandbox.
  workspaces: WorkspaceService;
  sandbox: ExecutionSandbox;
  // Phase 3 Pass 3 - CI/CD pipeline + Git provider foundation. The GitHub
  cicd: {
    agent: PipelineAgent;
    validator: PipelineValidator;
    github: GitHubProvider;
    gitlab: GitLabProvider;
    engine: CiPipelineEngine;
  };
  // Phase 3 Pass 5 ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â runtime bridge (process execution + Docker/Trivy/Playwright).
  runtime: RuntimeBridge;
  // Canonical deployment orchestration: real Docker container + real
  // health/smoke verification + rollback against previous KNOWN_GOOD.
  deployments: CanonicalDeploymentOrchestrator;
  // Phase 102: production release control plane wired to canonical deployment.
  // Consumes ProductionReleaseEnforcementService with a ReleaseDeploymentBridge
  // provider; enforcement BLOCKED/FAIL prevents Docker run.
  releaseEnforcement: ProductionReleaseEnforcementService;
  // Phase 225: outer release execution gate (Phase 210 safety +
  // durable intent/lease + Phase 138 enforcement). Undefined when no
  // durable intent store is available; callers must fail closed.
  releaseExecutionGate: ReleaseExecutionGate | undefined;
  // Phase 225: translation layer from RELEASE_READY evidence to the gate.
  releaseDeploymentExecutor: ReleaseDeploymentExecutor | undefined;
  // Phase 131: durable execution identity + release intents for the
  // engineering execution path. Both are undefined when the sqlite
  // engine is unavailable; callers must handle that honestly.
  executionStore: ExecutionStore | undefined;
  releaseIntents: ReleaseDeploymentIntentService | undefined;
  // Phase 310: explicitly invoked, read-only AWS ECS identity inspection.
  awsEcsIdentity: AwsEcsIdentityService | undefined;
  // Phase 227: production activation + traffic cutover lifecycle.
  deploymentActivationService: DeploymentActivationService | undefined;
  // Phase 313 Stage 4 P3: opt-in production integration. Both undefined
  // unless CONFIG.phase313.enabled and a persistent backend is available.
  phase313ActivationOrchestrator: import("./phase313-activation-orchestrator").Phase313ActivationOrchestrator | undefined;
  phase313DeploymentExecutor: import("./phase313-deployment-executor").Phase313DeploymentExecutor | undefined;
  // Phase 178: read-only operational inspection of durable recovery state.
  // Undefined whenever executionStore is.
  recoveryOperations: RecoveryOperationsService | undefined;
  // Phase 178: operator control surface (reconcile request / cancellation).
  // Write operations delegate to existing lease + transition paths only.
  recoveryControl: RecoveryControlService | undefined;
  // Phase 167: read-only audit/provenance service over the same
  // durable executionStore. Undefined whenever executionStore is, since it
  // reads through the same connection.
  auditProvenance: ExecutionAuditProvenanceService | undefined;
  operationalHealth: () => OperationalHealthSnapshot;
}

const BOOT_ORDER = [
  ["config", "validate configuration"],
  ["persistence", "open persistence engine"],
  ["events", "start event system"],
  ["audit", "attach audit trail"],
  ["secrets", "initialize secret provider"],
  ["agents", "register agent framework"],
  ["orchestration", "assemble orchestration"],
  ["runtime", "detect execution runtime"],
  ["recovery", "recover in-flight releases"],
  ["drift-observer", "wire durable drift observation"],
] as const;

/**
 * @internal Phase 303 test hook. Called inside _boot() after this.services
 * is wired and before the boot-transaction can reach status = "ready".
 * A throw here simulates mid-boot failure and exercises the NOT_BOOTED
 * guard in startGateway(). Never set from production code.
 */
export interface KernelBootHooks {
  /** Called after this.services is set, before audit.record(). Throw to fail mid-boot. */
  afterServicesWired?: () => void;
}

let __testBootHooks: KernelBootHooks | null = null;

/** @internal Phase 303 test hook. Set or clear (null) the active boot hooks. */
export function __testSetBootHooks(h: KernelBootHooks | null): void {
  __testBootHooks = h;
}

export class NexusKernel {
  /** Phase 219: engineering ArtifactStore, exposed for tests and diagnostics. */
  artifactStore: ArtifactStore | null = null;
  readonly steps: BootStep[] = BOOT_ORDER.map(([id, label]) => ({ id, label, status: "pending", detail: null }));
  services!: KernelServices;
  status: "booting" | "ready" | "failed" = "booting";
  failure: NexusError | null = null;
  executionEngine?: ExecutionEngine;
  jobDispatcher?: JobDispatcher;
  dispatchService?: DispatchService;
  remoteWorkerRegistry?: RemoteWorkerRegistry;
  remoteExecutionManager?: RemoteExecutionManager;
  executionAdapterRegistry?: ExecutionAdapterRegistry;
  // Server-side Worker Gateway. Populated in boot() only when running under
  // Vite SSR (import.meta.env.SSR). Ordinary browser boot leaves this undefined.
  workerGateway?: WorkerGateway;
  // The exact same durable stores the runtime uses. Exposed for callers/tests.
  executionStore?: ExecutionStore;
  /** Phase 313 Stage 4 P4: durable activation store used by the recovery supervisor. */
  activationStore?: import("./deployment-activation-store").DeploymentActivationStore;
  // Phase 314: GitHub credential subsystem (optional; requires NEXUS_GITHUB_CREDENTIALS_KEY).
  private githubCredentials?: import("./github/github-credential-repository").GitHubCredentialRepository;
  private githubResolver?: import("./github/github-credential-resolver").GitHubCredentialResolver;
  private githubCredentialsAsync?: import("./github/github-credential-repository-async").GitHubCredentialRepositoryAsync;
  private githubResolverAsync?: import("./github/github-credential-resolver-async").GitHubCredentialResolverAsync;
  private githubApiClient?: import("./github/github-api-client").GitHubApiClient;
  private githubOAuth?: import("./github/github-oauth-service").GitHubOAuthService;
  private githubAudit?: import("./github/github-audit-service").GitHubAuditService;
  remoteWorkerStore?: RemoteWorkerStore;
  workerAuthStore?: SqliteWorkerAuthStore;
  private gatewayStarted = false;
  // Phase 183: shared-backend client, only present when NEXUS_PERSISTENCE_MODE=shared.
  private pgClient?: PgClient;
  // Phase 125: lifecycle-managed recovery supervisor. Populated in boot() only
  // when durable recovery infrastructure was constructed. Opt-in via
  // CONFIG.recovery.enabled at explicit startRecoverySupervisor() time.
  recoveryExecutor?: ReleaseRecoveryExecutor;
  recoverySupervisor?: ReleaseRecoverySupervisor;
  recoveryWorkerId?: string;
  // Phase 178: operational recovery inspection + control. Both optional and
  // undefined unless durable recovery infrastructure was constructed.
  recoveryOperations?: RecoveryOperationsService;
  recoveryControl?: RecoveryControlService;
  // Phase 252: durable drift observation supervisor. Populated in boot() only
  // when shared (PostgreSQL) persistence is active. Opt-in via
  // CONFIG.driftObserver.enabled at explicit startDriftObserver() time.
  driftObserver?: DriftObservationSupervisor;
  driftObserverWorkerId?: string;
  driftObserverScopes?: DriftObservationScope[];

  private step(id: string, status: BootStep["status"], detail: string | null = null): void {
    const s = this.steps.find((x) => x.id === id);
    if (s) {
      s.status = status;
      s.detail = detail;
    }
  }

  /** Boot in enforced order. Any failure aborts startup with a structured error. */
  /** Phase 193: single in-flight boot promise. Concurrent callers share it. */
  private bootPromise?: Promise<KernelServices>;

  async boot(): Promise<KernelServices> {
    if (this.bootPromise) return this.bootPromise;
    this.bootPromise = this._boot().catch((e) => {
      this.bootPromise = undefined;
      throw e;
    });
    return this.bootPromise;
  }

  private async _boot(): Promise<KernelServices> {
    try {
      // 1. config
      this.step("config", "running");
      if (configBlocked()) {
        throw Err.startup("CONFIG_INVALID", `configuration validation failed: ${CONFIG.issues.join("; ")}`);
      }
      this.step("config", "ok", `${CONFIG.env} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· v${CONFIG.version}`);

      // Phase 183: shared-backend wiring. When NEXUS_PERSISTENCE_MODE=shared
      // is configured with a valid DATABASE_URL, connect to the shared
      // Postgres backend BEFORE the SQLite engine is opened. Shared mode is
      // a hard dependency in this configuration: failure to connect fails
      // the boot closed. ExecutionStore remains local SQLite (Phase 183a
      // boundary; full store port is a later phase).
      const persistenceMode = resolvePersistenceMode();
      if (persistenceMode.mode === "shared") {
          const cfg = resolveBackendConfig();
          if (!cfg.valid || !cfg.sharedUrl) {
            this.step("persistence", "fail", cfg.reason);
            throw Err.startup("SHARED_PERSISTENCE_UNAVAILABLE", cfg.reason);
          }
          try {
            const client = new PgClient();
            await client.connect(cfg.sharedUrl);
            await bootstrapPgSchema(client);
            setPgClient(client);
            this.pgClient = client;
          } catch (e) {
            const msg = (e as Error).message;
            this.step("persistence", "fail", "shared backend unreachable: " + msg);
            throw Err.startup("SHARED_PERSISTENCE_UNREACHABLE", msg);
          }
      }

      // 2. persistence
      this.step("persistence", "running");
      const engine = await openEngine();
      const latency = await probeEngine(engine).catch(() => null);
      if (latency === null) {
        this.step("persistence", "fail", "probe failed");
        throw Err.startup("PERSISTENCE_FAILED", "persistence engine failed its round-trip probe");
      }
      this.step("persistence", "ok", `${engine.kind} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ${latency}ms`);

      // 3. events
      this.step("events", "running");
      const events = new EventService(engine);
      await events.init();
      this.step("events", "ok", "append-only sequence resumed");

      // 4. audit
      this.step("audit", "running");
      const audit = new AuditService(engine);
      await audit.probe();
      this.step("audit", "ok", "immutable ledger attached");

      // 5. secrets
      this.step("secrets", "running");
      const secrets = new LocalSecretProvider(engine);
      this.step("secrets", "ok", "local provider (references only)");

      // 6. agents
      this.step("agents", "running");
      const registry = new AgentRegistry();
      registry.register(new InspectorAgent());
      this.step("agents", "ok", `${registry.count()} agent(s)`);

      // 7. orchestration
      this.step("orchestration", "running");
const rawDb = (engine as any).getDatabase();
      console.info("[NEXUS_DB_DIAGNOSTIC]", JSON.stringify({
        engine: engine.kind,
        database: rawDb?.name ?? null
      }));
const memberships = new ProjectMembershipStore(rawDb);
      const svcCtx: ServiceContext = { engine, events, audit , memberships };
      const projects = new ProjectService(svcCtx);
      const membershipService = new ProjectMembershipService(svcCtx);
      const executions = new ExecutionService(svcCtx);
      const evidence = new EvidenceService(svcCtx);
      const artifacts = new ArtifactService(svcCtx);
      const orchestrator = new NexusOrchestrator({ engine, events, audit, registry, projects, executions, evidence, artifacts });
      // Wire execution stack (production)
      if (engine.kind === "sqlite") {
        if (rawDb) {
                    // Phase 183b: in shared mode, provide a real async
                    // Postgres engine alongside the sync SQLite engine. Async
                    // methods (createJobAsync, transitionExecutionAsync, ...)
                    // execute against Postgres; sync methods keep the legacy
                    // SQLite path. Bounded slice -- other tables migrate later.
                    const _pgClientForAsync = getPgClient();
                    const asyncDb = _pgClientForAsync ? new PgAsyncEngine(_pgClientForAsync) : undefined;
                    const executionStore = new ExecutionStore(rawDb, asyncDb);
          const workerRegistry = new WorkerRegistry(executionStore);
          const leaseManager = new LeaseManager(executionStore);
          const retryEngine = new RetryEngine();

          const remoteWorkerStore = new RemoteWorkerStore(rawDb);
          const authStore = new SqliteWorkerAuthStore(rawDb);
          const workerAuthentication = new WorkerAuthentication(authStore, undefined, rawDb);
          const remoteWorkerRegistry = new RemoteWorkerRegistry(remoteWorkerStore, workerAuthentication);

          const adapterRegistry = new ExecutionAdapterRegistry();
          adapterRegistry.register(new SkippedEnvironmentExecutionAdapter());

          // Server-only Worker Gateway. worker-gateway.ts imports Node's
          // "http" module and must not appear in the browser bundle. The
          // import.meta.env.SSR guard lets Vite tree-shake this entire branch
          // out of browser builds; dynamic imports keep the module lazy so the
          // browser never resolves it.
          let workerGateway: WorkerGateway | undefined;
          let remoteAdapter: RemoteExecutionAdapter;
          if (typeof process !== "undefined" && !!process.versions?.node) {
            const gatewaySpec = "./worker-gateway";
            const adapterSpec = "./worker-gateway-remote-adapter";
            const sessionStoreSpec = "./worker-session-store";
            const { WorkerGateway: GatewayCtor } = await import(/* @vite-ignore */ gatewaySpec);
            const { WorkerGatewayRemoteExecutionAdapter: AdapterCtor } = await import(/* @vite-ignore */ adapterSpec);
            const { WorkerSessionStore } = await import(/* @vite-ignore */ sessionStoreSpec);
            const sessionStore = new WorkerSessionStore(engine);
            // Phase 293: HMAC provider selection gate extracted to a testable
            // pure function. See src/core/hmac-provider-resolver.ts for the
            // fail-closed semantics (no default, no fallback, unknown modes throw).
            const hmacProvider = await resolveHmacProvider(process.env);
            const gw = new GatewayCtor(CONFIG.gateway.port, sessionStore, remoteWorkerStore, workerAuthentication, executionStore, engine, hmacProvider);
            workerGateway = gw;
            remoteAdapter = new AdapterCtor(gw);
          } else {
            // Non-SSR: kernel cannot run worker gateway. This branch is only
            // reached under runtimes where db.ts already refused to open
            // SQLite; fail closed rather than fake remote execution.
            throw Err.startup("GATEWAY_UNAVAILABLE", "WorkerGateway requires Vite SSR runtime");
          }
          const remoteExecutionManager = new RemoteExecutionManager(remoteAdapter, executionStore);
          // Phase 300 / WP5: await authoritative reconciliation before exposing
          // the manager. If this throws, boot() re-throws (already clears
          // bootPromise on failure) and the caller must retry boot() ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â the
          // manager is never exposed half-initialized.
          await remoteExecutionManager.initializeAsync();
          const jobDispatcher = new JobDispatcher(workerRegistry, remoteExecutionManager, executionStore, leaseManager);
          const dispatchService = new DispatchService(jobDispatcher, remoteExecutionManager, executionStore);
          this.dispatchService = dispatchService;
          // Phase 137: late-wire the honest dispatch cancel into the worker gateway.
          if (workerGateway) { workerGateway.attachDispatchService(dispatchService); }

          const executionDeps: ExecutionDeps = {
            dispatchPort: dispatchService,
          };
          const executionEngine = new ExecutionEngine(executionStore, workerRegistry, leaseManager, retryEngine, executionDeps);

          this.executionEngine = executionEngine;
          // Phase 207: durable execution recovery tick.
          const _execTickMs = Number(process.env.NEXUS_EXEC_RECONCILE_MS ?? 30_000);
          if (Number.isFinite(_execTickMs) && _execTickMs > 0) {
            this.executionReconcileTimer = setInterval(() => {
              if (this.executionReconcileInFlight) return;
              this.executionReconcileInFlight = true;
              const _tickNow = Date.now();
              if (this.engineeringOutboxDrainer && !this.outboxShuttingDown) {
                this.trackOutboxDrain("Periodic drain", this.engineeringOutboxDrainer.drain(_tickNow));
              }
              const reconcileRun = this.executionEngine!.recoverStaleJobs(_tickNow)
                .catch(async (err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  this.executionReconcileLastError = msg;
                  try {
                    await this.services?.events?.emit?.({
                      type: "execution.reconcile.tick_error",
                      source: "NexusKernel.executionReconcile",
                      payload: { error: msg, at: _tickNow },
                    });
                  } catch (eventErr) {
                    const eventMsg = eventErr instanceof Error
                      ? eventErr.message
                      : String(eventErr);
                    console.error(
                      "[execution-reconcile] Failed to persist tick error:",
                      eventMsg,
                    );
                  }
                })
                .finally(() => {
                  this.executionReconcileInFlight = false;
                });
              this.executionReconcilePromise = reconcileRun.then(() => undefined, () => undefined);
            }, _execTickMs);
            const _t = this.executionReconcileTimer as { unref?: () => void };
            if (typeof _t.unref === "function") _t.unref();
          }
          this.jobDispatcher = jobDispatcher;
          this.remoteWorkerRegistry = remoteWorkerRegistry;
          this.remoteExecutionManager = remoteExecutionManager;
          this.executionAdapterRegistry = adapterRegistry;
          this.workerGateway = workerGateway;
          this.executionStore = executionStore;
          this.remoteWorkerStore = remoteWorkerStore;
          this.workerAuthStore = authStore;

        }
      }
      this.step("orchestration", "ok", "deterministic path assembled");

      // Phase 2 Pass 1 - centralized authorization + identity lifecycle.
      const authz = new AuthorizationService(audit);
      const identity = new IdentityService(engine, authz, audit);

      // Phase 2 Pass 2 - secure agent execution & execution policy.
      const agentPolicy = new AgentPolicyEngine();
      const execPolicy = new ExecutionPolicyEngine(registry, authz, agentPolicy);
      const agentExec = new AgentExecutionService({ engine, registry, authz, agentPolicy, execPolicy, audit, events });

      // Phase 2 Pass 3 - workspace isolation & sandbox.
      // BrowserSandbox.isolationReport() states the true isolation level).
      const filePolicy = new FileAccessPolicy();
      const workspaces = new WorkspaceService({
        engine,
        memberships,
        authz,
        audit,
        events,
        policy: filePolicy,
        limits: DEFAULT_WORKSPACE_LIMITS,
      });
      const sandbox: ExecutionSandbox = new BrowserSandbox(workspaces);
      agentExec.attachSandbox(workspaces);

      // Phase 3 Pass 3 - CI/CD pipeline + Git provider foundation. The GitHub
      // provider wraps the same GitHubService instance (connection on demand);
      // remote operations stay honestly BLOCKED until a token is connected.
      const github = new GitHubService();
      const cicdValidator = new PipelineValidator();
      const cicdAgent = new PipelineAgent({
        detector: new ProjectDetector(),
        github: new GitHubActionsGenerator(),
        gitlab: new GitLabCIGenerator(),
        validator: cicdValidator,
        events,
        audit,
        evidence,
        artifacts,
        // Phase 171: authoritative project resolution.
        engine,
        memberships,
      });
      // Phase 105 Pass 2: register the real GitHub Actions provider only when
      // a GitHub connection is actually established. When it is not, the
      // bridge is undefined and the engine keeps its legacy (honest BLOCKED)
      // behavior for remote runs. Kernel boot must never fail because the
      // external CI capability is unavailable.
      // Phase 301 Fix A: register the real GitHub Actions provider
      // unconditionally. The provider delegates to the shared GitHubService
      // instance and checks its connection state at operation time, so a
      // token established after boot (via services.github.connect()) works
      // without rebuilding the engine. When GitHub is not connected, the
      // provider returns BLOCKED on every remote operation (see
      // ensureConnected in github-actions-cicd-provider.ts). Kernel boot
      // must never fail because the external CI capability is unavailable.
      let cicdBridge: CiCicdBridge | undefined;
      try {
        const cicdRegistry = new CICDProviderRegistry();
        cicdRegistry.register(new GitHubActionsCICDProvider(github));
        cicdBridge = {
          registry: cicdRegistry,
          manager: new CICDRunManager(cicdRegistry),
          providerId: "github-actions",
        };
      } catch {
        cicdBridge = undefined;
      }
      const cicdEngine = new CiPipelineEngine({ engine, events, audit, evidence, artifacts, authz, cicd: cicdBridge });

      // Phase 132: construct durable CI artifact + reconciliation services.
      // Only wired when the SQLite execution store and the CI/CD bridge exist.
      const _phase132Db = (this as unknown as { executionStore?: { db?: unknown } }).executionStore?.db ?? null;

      // Phase 132/133/134 modules are dynamically imported so Node-only deps
      // (node:crypto, node:zlib) never reach the browser bundle. Mirrors the
      // WorkerGateway pattern elsewhere in this method. Loaded only when the
      // SQLite store exists (Node runtime).
      let CiArtifactReconciliationServiceCtor: (typeof import("./ci-artifact-reconciliation.service"))["CiArtifactReconciliationService"] | undefined;
      let CicdReconciliationServiceCtor: (typeof import("./cicd-reconciliation.service"))["CicdReconciliationService"] | undefined;
      let CicdReconciliationSchedulerCtor: (typeof import("./cicd-reconciliation-scheduler"))["CicdReconciliationScheduler"] | undefined;
      let CiReconciliationOwnershipServiceCtor: (typeof import("./ci-reconciliation-ownership.service"))["CiReconciliationOwnershipService"] | undefined;
      if (_phase132Db) {
        const artSpec = "./ci-artifact-reconciliation.service";
        const svcSpec = "./cicd-reconciliation.service";
        const schedSpec = "./cicd-reconciliation-scheduler";
        const ownSpec = "./ci-reconciliation-ownership.service";
        CiArtifactReconciliationServiceCtor = (await import(/* @vite-ignore */ artSpec)).CiArtifactReconciliationService;
        CicdReconciliationServiceCtor = (await import(/* @vite-ignore */ svcSpec)).CicdReconciliationService;
        CicdReconciliationSchedulerCtor = (await import(/* @vite-ignore */ schedSpec)).CicdReconciliationScheduler;
        CiReconciliationOwnershipServiceCtor = (await import(/* @vite-ignore */ ownSpec)).CiReconciliationOwnershipService;
      }
      let _phase135Ownership: CiReconciliationOwnershipService | undefined;
      if (_phase132Db && CiReconciliationOwnershipServiceCtor) {
        // Phase 135: durable singleton ownership for the CI reconciliation
        // scheduler. This identity is deliberately separate from the release
        // recovery worker identity because the two leases represent different
        // domains and lifecycles.
        const ciSchedulerWorkerId = "nexus-cicd-scheduler-" + crypto.randomUUID();
        _phase135Ownership = new CiReconciliationOwnershipServiceCtor(
          _phase132Db as never,
          ciSchedulerWorkerId,
          events,
          audit,
        );
      }

      const _phase132ArtifactReconciler: CiArtifactReconciliationService | undefined =
        (_phase132Db && cicdBridge)
          ? ((): CiArtifactReconciliationService | undefined => {
              const ghProvider = cicdBridge.registry.get(cicdBridge.providerId);
              if (!(ghProvider instanceof GitHubActionsCICDProvider)) return undefined;
              return new (CiArtifactReconciliationServiceCtor!)(
                _phase132Db as never,
                artifacts,
                ghProvider,
                _phase135Ownership,
              );
            })()
          : undefined;
      const _phase132Reconciler: CicdReconciliationService | undefined =
        (_phase132Db && _phase132ArtifactReconciler)
          ? new (CicdReconciliationServiceCtor!)(
              _phase132Db as never,
              cicdEngine,
              engine as never,
              _phase132ArtifactReconciler,
              events as never,
              audit as never,
              _phase135Ownership,
            )
          : undefined;
      const cicd = {
        agent: cicdAgent,
        validator: cicdValidator,
        github: new GitHubProvider(github),
        gitlab: new GitLabProvider(),
        engine: cicdEngine,
      };

      // Phase 132: attach durable CI reconciler (optional; present only when SQLite store is wired).
      (cicd as Record<string, unknown>).reconciliation = _phase132Reconciler;
      (cicd as Record<string, unknown>).artifactReconciler = _phase132ArtifactReconciler;

      // Phase 133/134: start the durable reconciliation scheduler when the
      // reconciler exists. Bounded one-shot scheduling + jitter + exponential
      // backoff; drains open rows via reconcileOpen(). Stopped by shutdown().
      //
      // Phase 134: durable cross-instance ownership. Only the current owner
      // performs reconciliation. A crashed owner's lease expires and another
      // instance safely takes over. Distinct table so execution_leases
      // semantics are untouched.
      if (_phase132Reconciler && _phase132Db && _phase135Ownership) {
        const scheduler = new (CicdReconciliationSchedulerCtor!)(_phase132Reconciler, { ownership: _phase135Ownership });
        this.cicdScheduler = scheduler;
        this.cicdOwnership = _phase135Ownership;
        scheduler.start();
        (cicd as Record<string, unknown>).scheduler = scheduler;
        (cicd as Record<string, unknown>).ownership = _phase135Ownership;
      }

      // Phase 3 Pass 5 ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â runtime bridge. Detects process-execution capability
      // honestly: BLOCKED in the managed browser workspace, AVAILABLE only after
      // real probes when a host bridge is injected. Emits events + audit.
      this.step("runtime", "running");
      const runtime = new RuntimeBridge({ events, audit });
      await runtime.detect().catch(() => undefined);

      // Phase 219: engineering execution stack wired to the production
      // dispatch boundary. Non-fatal on failure; stages honestly report
      // BLOCKED at the dispatch boundary if wiring could not be completed.
      try {
        const engDbUrl = process.env.DATABASE_URL ?? "";
        const engStore = this.executionStore;
        const dispatchSvc = this.dispatchService;
        if (engDbUrl && engStore && dispatchSvc && engStore.hasAsyncBackend()) {
          const engArtifacts = new ArtifactStore(engStore, engDbUrl);
          this.artifactStore = engArtifacts;
          const engRegistry = new EngineeringCapabilityRegistry(
            undefined, undefined, EngineeringStageExecutor.wiring());
          const engRunService = new EngineeringRunService(engDbUrl, engStore, engRegistry);
          this.engineeringOutboxDrainer = new EngineeringRunEventDrainer(engStore, engRunService);
          // Phase 261: recover pending outbox events after the drainer is initialized.
          this.trackOutboxDrain("Startup drain", this.engineeringOutboxDrainer.drain(Date.now()));
          const engPlanning = new EngineeringPlanningOrchestrator(engDbUrl, engStore, engArtifacts);
          const engImplementation = new EngineeringImplementationOrchestrator(engDbUrl, engArtifacts, workspaces);
          const engBuild = new EngineeringBuildExecutor({
            dbUrl: engDbUrl,
            store: engStore,
            artifacts: engArtifacts,
            workspaces,
            bridge: getHostBridge(),
            commandExecutor: createRuntimeCommandExecutor(runtime.executor),
          });
          const engTest = new EngineeringTestExecutor({
            dbUrl: engDbUrl,
            store: engStore,
            artifacts: engArtifacts,
            workspaces,
            bridge: getHostBridge(),
            commandExecutor: createRuntimeCommandExecutor(runtime.executor),
          });
          const engDiagnosis = new EngineeringDiagnosisExecutor({
            dbUrl: engDbUrl,
            store: engStore,
            artifacts: engArtifacts,
          });
          const engRepair = new EngineeringRepairExecutor({
            dbUrl: engDbUrl,
            store: engStore,
            artifacts: engArtifacts,
            workspaces,
            commandExecutor: createRuntimeCommandExecutor(runtime.executor),
            readArtifact: async (artifactId: string) => {
              try {
                const anyArtifacts = engArtifacts as any;
                if (typeof anyArtifacts.getArtifactAsync === "function") {
                  const rec = await anyArtifacts.getArtifactAsync(artifactId);
                  return rec?.content ?? null;
                }
                if (typeof anyArtifacts.getArtifact === "function") {
                  const rec = anyArtifacts.getArtifact(artifactId);
                  return rec?.content ?? null;
                }
                return null;
              } catch { return null; }
            },
          });
          const engSecurityReview = new EngineeringSecurityReviewExecutor({
            dbUrl: engDbUrl,
            store: engStore,
            artifacts: engArtifacts,
            workspaces,
            processExecutor: runtime.executor,
          });
          const engReleaseReady = new EngineeringReleaseReadyExecutor({
            dbUrl: engDbUrl,
            store: engStore,
            artifacts: engArtifacts,
          });
          const engSystemActor = { id: "kernel-engineering-system", kind: "system" } as any;
          const engStageExec = new EngineeringStageExecutor({
            store: engStore,
            runService: engRunService,
            planning: engPlanning,
            implementation: engImplementation,
            buildExecutor: engBuild,
            testExecutor: engTest,
            diagnosisExecutor: engDiagnosis,
            repairExecutor: engRepair,
            securityReviewExecutor: engSecurityReview,
            releaseReadyExecutor: engReleaseReady,
            workspaceResolver: async (runId: string) => {
              const spec = await engImplementation.getLatestImplementationSpec(runId);
              if (spec && spec.workspaceId) {
                return { workspaceId: spec.workspaceId, actor: engSystemActor };
              }
              return null;
            },
          });
          dispatchSvc.attachEngineeringExecutor(engStageExec);
        }
      } catch { /* non-fatal; engineering stages report BLOCKED */ }
      this.step("runtime", "ok", `${runtime.kind()} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· docker=${runtime.status()?.docker ?? "n/a"} trivy=${runtime.status()?.trivy ?? "n/a"}`);

      // Canonical deployment orchestration ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â uses the same RuntimeBridge
      // (docker + smoke) and the same NexusEngine (via DeploymentHistoryService).
      const deploymentHistory = new DeploymentHistoryService(engine);
      const deployments = new CanonicalDeploymentOrchestrator(
        deploymentHistory,
        runtime.docker,
        runtime.smoke,
        { events, audit },
        // Runtime binder: materializes a workspace token and wraps a
        // fresh DockerAdapter + SmokeTestService around it. The shared
        // RuntimeBridge.executor is never mutated.
        async () => {
          const bridge = getHostBridge();
          if (!bridge || typeof bridge.materializeWorkspace !== "function" || typeof bridge.cleanupWorkspace !== "function") {
            throw new Error("host bridge does not implement workspace materialization");
          }
          let token = nid("dep").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 128);
          if (token.length < 4) token = (token + "deploy").slice(0, 128);
          await bridge.materializeWorkspace({
            token,
            files: [{ path: ".nexus-deployment-probe", content: "NEXUS deployment workspace" }],
          });
          const boundExec = new TokenBoundExecutor(runtime.executor, token);
          const boundDocker = new DockerAdapter(boundExec);
          const boundPlaywright = new PlaywrightAdapter(boundExec);
          const boundSmoke = new SmokeTestService(boundExec, boundPlaywright, { events, audit });
          return {
            docker: boundDocker,
            smoke: boundSmoke,
            cleanup: async () => {
              try { await bridge.cleanupWorkspace!(token); } catch { /* honest no-op */ }
            },
          };
        },
      );

      // Phase 102: production release control plane wired to canonical
      // deployment. releaseEnforcement.requestRelease() runs the existing
      // ProductionReleaseDecisionService (security gate + approval + digest
      // match). executeRelease() dispatches through ReleaseDeploymentBridge,
      // which verifies artifact binding, rejects :latest, and only then calls
      // CanonicalDeploymentOrchestrator.deploy().
      const securityApi = new SecurityApi(engine);
      const securityGate = new SecurityReleaseGate(securityApi);
      const releaseDecision = new ProductionReleaseDecisionService(securityApi, securityGate);

      // Phase 103: durable release intent + lease state lives in the same
      // SQLite ExecutionStore used by the execution runtime. Optional ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â
      // when the sqlite engine is unavailable, the bridge falls back to the
      // legacy Phase 102 path (no durable intent, no crash recovery).
      const releaseIntents = this.executionStore
        ? new ReleaseDeploymentIntentService(
            this.executionStore,
            persistenceMode.mode,
          )
        : undefined;

      // Inert until awsEcsIdentity.resolve() is explicitly called.
      const awsEcsIdentity = releaseIntents
        ? new AwsEcsIdentityService(
            releaseIntents,
            new AwsEcsIdentityResolver(new SpawnAwsCliRunner()),
          )
        : undefined;

      // Phase 167: read-only audit/provenance service. Optional - only
      // constructed when the durable execution store is available. It is
      // the same connection the runtime uses; no second store.
      const auditProvenance = this.executionStore
        ? new ExecutionAuditProvenanceService(this.executionStore, svcCtx)
        : undefined;

      // Phase 178: operational recovery inspection (read-only) + control
      // (reconcile request / cancel) over the same durable release-intent
      // store. No new store, no new lease system, no new executor.
      const recoveryOperations = (this.executionStore && releaseIntents)
        ? new RecoveryOperationsService({ intents: releaseIntents, audit, events })
        : undefined;
      const recoveryControl = (this.executionStore && releaseIntents)
        ? new RecoveryControlService({ intents: releaseIntents, audit, events })
        : undefined;
      this.recoveryOperations = recoveryOperations;
      this.recoveryControl = recoveryControl;

      const releaseBridge = new ReleaseDeploymentBridge({
        deployments,
        artifacts,
        svc: { events, audit },
        intents: releaseIntents,
        // Phase 107: enables the bridge to prefer the authoritative registry
        // digest recorded by REGISTRY_PUBLISH (IMAGE_DIGEST artifact) over the
        // caller-supplied imageDigest. Optional dep ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â falls through when absent.
        engine,
      });
      const deploymentObserver = new DockerDeploymentObserver({ history: deploymentHistory, docker: runtime.docker });
      const releaseEnforcement = new ProductionReleaseEnforcementService(
        securityApi,
        securityGate,
        releaseDecision,
        releaseBridge,
        this.executionStore,
        engine,
        audit,
        deploymentObserver,
      );

      // Phase 211: outer release execution gate.
      // Wraps the enforcement service and adds: Phase 210 evidence-backed
      // safety evaluation, durable Phase 103 intent creation, and a
      // distributed lease + fenced DEPLOYING transition so only one caller
      // can execute a given release. Fail-closed. When the durable intent
      // store is unavailable, the gate is undefined and callers that already
      // hold a direct reference to releaseEnforcement keep working; new
      // callers should route through releaseExecutionGate.
      const releaseExecutionGate = releaseIntents
        ? new ReleaseExecutionGate({
            intents: releaseIntents,
            enforcement: releaseEnforcement,
            workerId:
              "kernel-" +
              Date.now().toString(36) +
              "-" +
              Math.random().toString(36).slice(2, 8),
          })
        : undefined;

      // Phase 225: thin adapter; no logic of its own beyond translating
      // RELEASE_READY evidence into the gate's ReleaseExecutionInput contract.
      const releaseDeploymentExecutor = new ReleaseDeploymentExecutor(releaseExecutionGate);

      // Phase 227: activation lifecycle. NoopTrafficRouter is the honest default
      // because no reverse proxy / load balancer / service mesh exists in this
      // environment. Real cutover attempts return BLOCKED.
      this.activationStore = this.pgClient ? new DeploymentActivationStore(new PgAsyncEngine(this.pgClient)) : undefined;
      // Phase 314: GitHub integration subsystem. Optional; requires
      // NEXUS_GITHUB_CREDENTIALS_KEY + NEXUS_GITHUB_CREDENTIALS_KID. When
      // absent, the subsystem is undefined and /api/github returns BLOCKED.
      try {
        if (process.env.NEXUS_GITHUB_CREDENTIALS_KEY && process.env.NEXUS_GITHUB_CREDENTIALS_KID) {
          const { EnvGitHubCredentialKeyProvider, GitHubCredentialEncryptionProvider } = await import("./github/github-credential-encryption");
          const { GitHubCredentialRepository } = await import("./github/github-credential-repository");
          const { GitHubCredentialResolver } = await import("./github/github-credential-resolver");
          const { GitHubApiClient } = await import("./github/github-api-client");
          const { GitHubOAuthService } = await import("./github/github-oauth-service");
          const { GitHubAuditService } = await import("./github/github-audit-service");
          const enc = new GitHubCredentialEncryptionProvider(new EnvGitHubCredentialKeyProvider(process.env));
          const githubCredentials = new GitHubCredentialRepository(engine, enc);
          const githubResolver = new GitHubCredentialResolver(engine, githubCredentials);
          const githubAsyncEngine =
            persistenceMode.mode === "shared" && this.pgClient
              ? new PgAsyncEngine(this.pgClient)
              : undefined;
          const githubCredentialsAsync = githubAsyncEngine
            ? new (await import("./github/github-credential-repository-async")).GitHubCredentialRepositoryAsync(githubAsyncEngine, enc)
            : undefined;
          const githubResolverAsync =
            githubAsyncEngine && githubCredentialsAsync
              ? new (await import("./github/github-credential-resolver-async")).GitHubCredentialResolverAsync(
                  githubAsyncEngine,
                  githubCredentialsAsync,
                )
              : undefined;
          this.githubCredentialsAsync = githubCredentialsAsync;
          this.githubResolverAsync = githubResolverAsync;
          const githubApiClient = new GitHubApiClient();
          const githubOAuth = new GitHubOAuthService(engine, enc, {
            clientId: process.env.NEXUS_GITHUB_OAUTH_CLIENT_ID,
            clientSecret: process.env.NEXUS_GITHUB_OAUTH_CLIENT_SECRET,
            redirectUri: process.env.NEXUS_GITHUB_OAUTH_REDIRECT_URI ?? "",
          });
          const githubAudit = new GitHubAuditService(audit);
          this.githubCredentials = githubCredentials;
          this.githubResolver = githubResolver;
          this.githubApiClient = githubApiClient;
          this.githubOAuth = githubOAuth;
          this.githubAudit = githubAudit;
          this.step("github", "ok", "credential subsystem configured");
        } else {
          this.step("github", "ok", "skipped: NEXUS_GITHUB_CREDENTIALS_KEY not set");
        }
      } catch (e) {
        this.step("github", "fail", e instanceof Error ? e.message : String(e));
        // Do NOT fail boot: GitHub integration is optional.
      }
      const trafficRouterDiscovery = await discoverTrafficRouter();
      const cloudActivationAdapter =
        trafficRouterDiscovery.kind === "noop-no-config"
          ? undefined
          : createCloudActivationAdapter("aws", {
              cli: new SpawnAwsCliRunner(),
            });

      const deploymentActivationService = new DeploymentActivationService(
        releaseIntents,
        trafficRouterDiscovery.router,
        deploymentHistory,
        this.activationStore,
        cloudActivationAdapter,
      );

      // Phase 313 Stage 4 P3: opt-in production integration.
      // Both undefined when CONFIG.phase313.enabled is false OR
      // the persistent backend (this.pgClient) is unavailable.
      // Callers must treat undefined as an explicit BLOCKED integration.
      const phase313ActivationOrchestrator =
        CONFIG.phase313.enabled && this.activationStore
          ? new Phase313ActivationOrchestrator(this.activationStore, {
              activationLeaseDurationMs: 3_600_000,
            })
          : undefined;
      const phase313DeploymentExecutor = phase313ActivationOrchestrator
        ? new Phase313DeploymentExecutor(phase313ActivationOrchestrator, undefined)
        : undefined;

      // Phase 104: durable release recovery. Runs once at boot, only when
      // the SQLite ExecutionStore exists. When it does not, recovery state
      // cannot exist either - skip cleanly rather than invent one.
      if (this.executionStore && releaseIntents) {
        this.step("recovery", "running");
        try {
          const recoveryWorkerId = "nexus-" + crypto.randomUUID();
          this.recoveryWorkerId = recoveryWorkerId;
          // Phase 254: post-KNOWN_GOOD completion reconciler. Only constructible
          // when a shared PostgreSQL AsyncIncidentStore is available; the
          // durable incident lives there, not in SQLite. Absent -> executor
          // behavior identical to Phase 253.
          let completionReconciler: { reconcileCompleted(now?: number): Promise<unknown> } | undefined;
          if (this.pgClient) {
            const { PgAsyncEngine } = await import("./pg-async-engine");
            const { AsyncIncidentStore } = await import("./async-incident-store");
            const { RecoveryCompletionReconciler } = await import("./recovery-completion-reconciler");
            const incidentStore = new AsyncIncidentStore(new PgAsyncEngine(this.pgClient));
            const observer = new DockerDeploymentObserver({ history: deploymentHistory, docker: runtime.docker });
            completionReconciler = new RecoveryCompletionReconciler({
              incidentStore,
              history: deploymentHistory,
              observer,
              intents: releaseIntents,
              svc: { events },
              workerId: recoveryWorkerId,
            });
          }
          const executor = new ReleaseRecoveryExecutor({
            intents: releaseIntents,
            recovery: new ReleaseRecoveryService(),
            orchestrator: deployments,
            history: deploymentHistory,
            docker: runtime.docker,
            smoke: runtime.smoke,
            svc: { events, audit },
            workerId: recoveryWorkerId,
            engine,
            reconciler: new ReleaseRecoveryEvidenceReconciler({
              intents: releaseIntents,
              events,
              audit,
              workerId: recoveryWorkerId,
            }),
            completionReconciler,
            verifyRecoveredRollback: {
              async verify(intent: any, context?: { stagingUrl?: string; hostPort?: number }) {
                if (!context?.stagingUrl) {
                  return { status: "BLOCKED" as const, message: "no verification URL available" };
                }
                try {
                  const r: any = await runtime.smoke.run({
                    execution_id: intent.executionId ?? null,
                    staging_url: context.stagingUrl,
                  });
                  if (r?.verdict === "PASS") return { status: "VERIFIED" as const, message: "health+smoke PASS" };
                  if (r?.verdict === "BLOCKED") return { status: "BLOCKED" as const, message: String(r.reason ?? "smoke blocked") };
                  return { status: "VERIFICATION_FAILED" as const, message: String(r?.reason ?? "smoke FAIL") };
                } catch (e) {
                  return { status: "BLOCKED" as const, message: "verifier threw: " + ((e as Error).message ?? String(e)) };
                }
              },
            },
          });
          this.recoveryExecutor = executor;
          // Phase 193: recovery work is deferred to the supervisor, which
          // is started later in this method and owns the scheduled tick.
          // The inline runOnce() here duplicated the supervisor's work on
          // the boot critical path and did not return in production; boot
          // never reached READY. The supervisor runs the same runOnce()
          // with error handling, backoff, and a no-overlap guard.
          this.step("recovery", "ok", "deferred to supervisor");
        } catch (e) {
          this.step("recovery", "fail", e instanceof Error ? e.message : String(e));
        }
      } else {
        this.step("recovery", "ok", "skipped: durable intent store unavailable");
      }

      // Phase 252: durable drift observation supervisor. Only wired when
      // shared (PostgreSQL) persistence is active, because AsyncIncidentStore
      // requires an AsyncNexusEngine. Scopes default to empty; callers set
      // them via setDriftObservationScopes(). Constructing this supervisor
      // does NOT start any timer - startDriftObserver() is the opt-in start.
      if (this.pgClient) {
        try {
          const { PgAsyncEngine } = await import("./pg-async-engine");
          const { AsyncIncidentStore } = await import("./async-incident-store");

          const driftWorkerId = "nexus-drift-" + crypto.randomUUID();
          this.driftObserverWorkerId = driftWorkerId;
          const incidentStore = new AsyncIncidentStore(new PgAsyncEngine(this.pgClient));
          const observer = new DockerDeploymentObserver({ history: deploymentHistory, docker: runtime.docker });
          this.driftObserver = new DriftObservationSupervisor({
            incidentStore,
            history: deploymentHistory,
            observer,
            workerId: driftWorkerId,
            intervalMs: CONFIG.driftObserver.intervalMs,
            maxScopesPerTick: CONFIG.driftObserver.maxScopesPerTick,
            enumerateScopes: async () => this.driftObserverScopes ?? [],
            intentService: releaseIntents,
            svc: {
              events: {
                emit: async (event) => {
                  await events.emit(event as Parameters<typeof events.emit>[0]);
                },
              },
            },
          });
          this.step("drift-observer", "ok", "constructed (opt-in via CONFIG.driftObserver.enabled)");
        } catch (e) {
          this.step("drift-observer", "fail", e instanceof Error ? e.message : String(e));
        }
      } else {
        this.step("drift-observer", "ok", "skipped: shared persistence unavailable");
      }
      this.services = {
        engine,
        events,
        audit,
        memberships,
        membershipService,
        registry,
        orchestrator,
        projects,
        executions,
        evidence,
        artifacts,
        sessions: new SessionService(engine),
        secrets,
        authz,
        identity,
        agentPolicy,
        execPolicy,
        agentExec,
        workspaces,
        sandbox,
        // Optional integration: no boot dependency, connects on demand.
        github,
        persistenceMode: persistenceMode.mode,
        githubCredentials: this.githubCredentials,
        githubCredentialsAsync: this.githubCredentialsAsync,
        githubResolver: this.githubResolver,
        githubResolverAsync: this.githubResolverAsync,
        githubApiClient: this.githubApiClient,
        githubOAuth: this.githubOAuth,
        githubAudit: this.githubAudit,
        cicd,
        runtime,
        deployments,
        releaseEnforcement,
        releaseExecutionGate,
        releaseDeploymentExecutor,
        deploymentActivationService,
        // Phase 313 Stage 4 P3: opt-in production integration.
        // Both stay undefined when CONFIG.phase313.enabled is false OR
        // the persistent backend is unavailable. Callers must treat
        // undefined as BLOCKED (explicit unavailable integration).
        phase313ActivationOrchestrator,
        phase313DeploymentExecutor,
        // Phase 131: exposed for the engineering execution path.
        executionStore: this.executionStore,
        releaseIntents,
        awsEcsIdentity,
        auditProvenance,
        operationalHealth: () => this.operationalHealth(),
        recoveryOperations,
        recoveryControl,
      };

      // Phase 303: test-only mid-boot failure injection. No-op unless a test
      // has called __testSetBootHooks(). Placed here so the fail path exercises
      // the exact window Phase 300 WP7 claim 3 was concerned with:
      // services wired + status not yet "ready".
      if (__testBootHooks?.afterServicesWired) __testBootHooks.afterServicesWired();

      await audit.record({
        actor: "system",
        action: "kernel.boot",
        resource_type: "platform",
        resource_id: "nexus",
        result: "info",
        metadata: { version: CONFIG.version, env: CONFIG.env, engine: engine.kind },
      });
      this.status = "ready";
      return this.services;
    } catch (e) {
      this.status = "failed";
      this.failure = e instanceof NexusError ? e : Err.startup("STARTUP_FAILED", (e as Error).message ?? "startup failed");
      const running = this.steps.find((s) => s.status === "running");
      if (running) this.step(running.id, "fail", this.failure.message);

      // Phase 193 ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§7: boot is a transaction-like lifecycle. Release any
      // resources already acquired so a subsequent boot does not inherit
      // leaked state. Reuses the same idempotent stop methods shutdown()
      // uses. Never throws ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â the original boot failure is the root cause.
      await this.cleanupOnFailedBoot();

      throw this.failure;
    }
  }

  /**
   * Start the Worker Gateway HTTP listener.
   *
   * Deliberately NOT called by boot(). Ordinary browser/test boot must never
   * open a TCP port. Server-mode callers set CONFIG.gateway.enabled = true
   * and then call this method explicitly. Repeated calls are safe no-ops.
   */
  async startGateway(): Promise<void> {
    if (!CONFIG.gateway.enabled) return;
    if (!this.services || this.status !== "ready") {
      throw Err.startup("NOT_BOOTED", "startGateway() requires a completed, successful boot()");
    }
    if (!this.workerGateway) {
      throw Err.startup("GATEWAY_NOT_WIRED", "kernel did not construct a WorkerGateway (requires Vite SSR runtime and sqlite persistence)");
    }
    if (this.gatewayStarted) return;
    await this.workerGateway.start();
    this.gatewayStarted = true;
  }

  /** Stop the Worker Gateway if it was started. Idempotent. */
  async stopGateway(): Promise<void> {
    if (!this.gatewayStarted || !this.workerGateway) return;
    await this.workerGateway.stop();
    this.gatewayStarted = false;
  }

  /**
   * Start periodic durable recovery. Opt-in via CONFIG.recovery.enabled.
   *
   * Deliberately NOT called by boot(). Ordinary browser/test boot must never
   * start a background timer. Server-mode callers set CONFIG.recovery.enabled
   * = true and then call this method explicitly. Repeated calls are safe
   * no-ops once RUNNING.
   */
  async startRecoverySupervisor(): Promise<void> {
    if (!CONFIG.recovery.enabled) return;
    if (!this.executionStore?.hasPostgresAsyncBackend()) {
      throw Err.startup(
        "RECOVERY_DISTRIBUTED_LEASE_UNAVAILABLE",
        "recovery supervisor requires a PostgreSQL-backed ExecutionStore for durable lease ownership",
      );
    }
    if (!this.services?.releaseIntents) {
      throw Err.startup("RECOVERY_INTENTS_UNAVAILABLE", "durable release intent service is unavailable");
    }
    const leaseIntervalMs = CONFIG.recovery.intervalMs;
    if (!Number.isSafeInteger(leaseIntervalMs) || leaseIntervalMs <= 0) {
      throw Err.startup("RECOVERY_INTERVAL_INVALID", "recovery interval must be a positive safe integer");
    }
    const leaseTtlMs = Math.max(leaseIntervalMs * 3, 90_000);
    if (!this.recoveryExecutor || !this.recoveryWorkerId) {
      throw Err.startup(
        "RECOVERY_NOT_WIRED",
        "kernel did not construct a ReleaseRecoveryExecutor (requires sqlite persistence and a durable intent store)",
      );
    }
    if (!this.recoverySupervisor) {
      this.recoverySupervisor = new ReleaseRecoverySupervisor({
        executor: this.recoveryExecutor,
        svc: { events: this.services.events, audit: this.services.audit },
        workerId: this.recoveryWorkerId,
        intervalMs: CONFIG.recovery.intervalMs,
        // Phase 236: run active-health observation as the first phase of each
        // recovery tick. Same timer, same lifecycle, same shutdown path.
        activation: this.services.deploymentActivationService,
        intents: this.services.releaseIntents,
        // Phase 313 Stage 4 P4: reuse existing recovery integration instances.
        phase313ActivationStore: this.activationStore,
        phase313Orchestrator: this.services.phase313ActivationOrchestrator,
        phase313Enforcement: this.services.releaseEnforcement,
        supervisorLease: {
          scopeKey: "release-recovery-supervisor/__global__",
          ttlMs: leaseTtlMs,
        },
      });
    }
    await this.recoverySupervisor.start();
  }

  /**
   * Phase 207: start the production DistributedScheduler tick loop.
   * Shared (PostgreSQL) mode only. NOT called by boot(); server-mode
   * callers opt in explicitly, mirroring startGateway().
   * Interval: NEXUS_SCHEDULER_INTERVAL_MS (default 5000). 0 disables. Idempotent.
   */
  async startDistributedScheduler(): Promise<void> {
    if (this.distributedSchedulerTimer) return;
    if (!this.executionStore) {
      throw Err.startup("SCHEDULER_NOT_WIRED", "kernel did not construct an ExecutionStore");
    }
    if (!this.executionStore.hasAsyncBackend()) {
      throw Err.startup(
        "SCHEDULER_REQUIRES_SHARED",
        "DistributedScheduler requires NEXUS_PERSISTENCE_MODE=shared",
      );
    }
    const intervalMs = Number(process.env.NEXUS_SCHEDULER_INTERVAL_MS ?? 5_000);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;

    if (!this.distributedScheduler) {
      this.distributedScheduler = new DistributedScheduler(
        this.executionStore,
        {},
        this.recoveryWorkerId ?? undefined,
      );
    }
    const scheduler = this.distributedScheduler;
    this.distributedSchedulerTimer = setInterval(() => {
      if (this.distributedSchedulerInFlight) {
        this.distributedSchedulerSkippedTicks++;
        return;
      }
      this.distributedSchedulerInFlight = true;
      const now = Date.now();
      const tick = (async () => {
        try {
          await scheduler.recoverStaleAttemptsTick(now);
          const result = await scheduler.tick(now);
          this.distributedSchedulerLastResult = result;
          this.distributedSchedulerLastTickAt = now;
          this.distributedSchedulerLastError = null;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.distributedSchedulerLastError = msg;
          try {
            await this.services?.events?.emit?.({
              type: "scheduler.tick_error",
              source: "NexusKernel.distributedScheduler",
              payload: { error: msg, at: now },
            });
          } catch (eventErr) {
            const eventMsg = eventErr instanceof Error
              ? eventErr.message
              : String(eventErr);
            console.error(
              "[distributed-scheduler] Failed to persist tick error:",
              eventMsg,
            );
          }
        } finally {
          this.distributedSchedulerInFlight = false;
        }
      })();
      this.distributedSchedulerPromise = tick.then(() => undefined, () => undefined);
    }, intervalMs);
    const t = this.distributedSchedulerTimer as { unref?: () => void };
    if (typeof t.unref === "function") t.unref();
  }

  /** Phase 207: stop the DistributedScheduler tick loop. Idempotent. */
  async stopDistributedScheduler(): Promise<void> {
    if (this.distributedSchedulerTimer) {
      try { clearInterval(this.distributedSchedulerTimer); } catch { /* ignore */ }
      this.distributedSchedulerTimer = undefined;
    }
    // Phase 263e: await the tracked tick promise rather than a fixed bound.
    // The tick's own error handling means this never rejects; awaiting it
    // guarantees no scheduler work is outstanding when stop() returns.
    try { await this.distributedSchedulerPromise; } catch { /* never throws */ }
  }

  /** Phase 207: scheduler status snapshot. */
  getDistributedSchedulerStatus(): {
    wired: boolean; running: boolean; inFlight: boolean; skippedTicks: number;
    lastTickAt: number | null; lastResult: SchedulerTickReport | null; lastError: string | null;
  } {
    return {
      wired: !!this.distributedScheduler,
      running: !!this.distributedSchedulerTimer,
      inFlight: this.distributedSchedulerInFlight,
      skippedTicks: this.distributedSchedulerSkippedTicks,
      lastTickAt: this.distributedSchedulerLastTickAt,
      lastResult: this.distributedSchedulerLastResult,
      lastError: this.distributedSchedulerLastError,
    };
  }
  /** Stop the recovery supervisor. Idempotent. */
  async stopRecoverySupervisor(options?: { finalPass?: boolean }): Promise<void> {
    if (!this.recoverySupervisor) return;
    await this.recoverySupervisor.stop(options);
  }

  /** Execute exactly one recovery cycle, respecting the supervisor's no-overlap guard. */
  async runRecoveryNow(): Promise<RecoveryRunReport | null> {
    // Never execute recovery directly: the started supervisor enforces durable lease ownership.
    if (!this.recoverySupervisor) return null;
    return this.recoverySupervisor.runNow();
  }

  /** Supervisor lifecycle status, or null when no supervisor has been constructed. */
  getRecoverySupervisorStatus(): RecoverySupervisorStatus | null {
    return this.recoverySupervisor?.status() ?? null;
  }

  // Phase 252: drift observation supervisor lifecycle.
  setDriftObservationScopes(scopes: DriftObservationScope[]): void {
    this.driftObserverScopes = scopes.slice();
  }
  async startDriftObserver(): Promise<void> {
    if (!CONFIG.driftObserver.enabled) return;
    if (!this.driftObserver) {
      throw Err.startup(
        "DRIFT_OBSERVER_NOT_WIRED",
        "kernel did not construct a DriftObservationSupervisor (requires shared persistence)",
      );
    }
    await this.driftObserver.start();
  }
  async stopDriftObserver(): Promise<void> {
    if (!this.driftObserver) return;
    await this.driftObserver.stop();
  }
  async runDriftObservationNow(): Promise<unknown | null> {
    if (!this.driftObserver) return null;
    return this.driftObserver.runNow();
  }
  getDriftObserverStatus(): DriftObservationSupervisorStatus | null {
    return this.driftObserver?.status() ?? null;
  }

  /**
   * Orderly kernel shutdown. Stops background lifecycle services in reverse
   * order of their start. Idempotent. The final recovery pass is opt-in.
   */
  /** Phase 133: durable CI reconciliation scheduler (undefined when SQLite store isn't wired). */
  private cicdScheduler?: CicdReconciliationScheduler;
  /** Phase 207: production distributed scheduler (shared mode only). */
  private distributedScheduler?: DistributedScheduler;
  private distributedSchedulerTimer?: ReturnType<typeof setInterval>;
  private distributedSchedulerInFlight = false;
  /** Phase 263e: in-flight distributed-scheduler tick promise. Tracked so
   *  stopDistributedScheduler() can await the active tick rather than
   *  returning after a fixed bound with work still running. Never rejects. */
  private distributedSchedulerPromise: Promise<void> = Promise.resolve();
  private distributedSchedulerLastResult: SchedulerTickReport | null = null;
  private distributedSchedulerLastError: string | null = null;
  private distributedSchedulerLastTickAt: number | null = null;
  private distributedSchedulerSkippedTicks = 0;
  /** Phase 261: transactional outbox drainer (shared mode only). */
  private engineeringOutboxDrainer?: EngineeringRunEventDrainer;
  /**
   * Phase 262L: in-flight outbox drain promises started by the eager
   * startup drain at boot, by the periodic reconcile tick, or by an
   * explicit call. Each entry is a promise whose .catch() has already
   * been attached, so it never surfaces as an unhandled rejection.
   * The set empties itself as each tracked promise settles.
   */
  private outboxDrainsInFlight = new Set<Promise<unknown>>();
  /** Phase 262L: set true at the start of shutdown/cleanup, prevents
   *  new periodic drains from starting. */
  private outboxShuttingDown = false;
  /** Phase 262L: memoized shutdown promise. Repeated shutdown() calls
   *  return the same promise; no duplicate cleanup work. */
  private shutdownPromise?: Promise<void>;
  /** Phase 207: execution reconcile tick timer (all modes). */
  private executionReconcileTimer?: ReturnType<typeof setInterval>;
  private executionReconcileInFlight = false;
  /** Phase 263e: in-flight reconcile promise. Tracked so shutdown can
   *  await the active tick before closing the shared pool. Assigned in
   *  the periodic tick; resolves to undefined either way (never rejects). */
  private executionReconcilePromise: Promise<void> = Promise.resolve();
  private executionReconcileLastError: string | null = null;

  /** Phase 134: durable cross-instance ownership for the CI reconciliation scheduler. */
  private cicdOwnership?: CiReconciliationOwnershipService;

  /**
   * Phase 193 ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â§7: best-effort cleanup after a failed boot. Reverse order of
   * acquisition. Never throws; the original boot failure is the root cause.
   */
  /**
   * Phase 262L: track an outbox drain promise. Attaches a .catch so it
   * can never become an unhandled rejection, logs any failure via the
   * same console.error pattern as the eager startup drain, and removes
   * itself from the in-flight set when it settles.
   */
  private trackOutboxDrain(label: string, p: Promise<unknown>): void {
    let tracked: Promise<unknown>;
    tracked = p
      .catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[engineering-outbox] ${label} failed:`, msg);
      })
      .finally(() => {
        this.outboxDrainsInFlight.delete(tracked);
      });
    this.outboxDrainsInFlight.add(tracked);
  }

  /**
   * Phase 262L: wait for every tracked outbox drain to settle. The loop
   * re-checks the set because a settling promise could, in principle,
   * be replaced by a new one before outboxShuttingDown is honored.
   * Promise.allSettled sees no rejections because each tracked promise
   * already carries a .catch.
   */
  private async awaitInFlightOutboxDrains(): Promise<void> {
    while (this.outboxDrainsInFlight.size > 0) {
      const pending = Array.from(this.outboxDrainsInFlight);
      await Promise.allSettled(pending);
    }
  }

  private async cleanupOnFailedBoot(): Promise<void> {
    try { await this.stopDistributedScheduler(); } catch { /* best-effort */ }
    this.outboxShuttingDown = true;
    if (this.executionReconcileTimer) {
      try { clearInterval(this.executionReconcileTimer); } catch { /* ignore */ }
      this.executionReconcileTimer = undefined;
    }
    try { await this.stopCicdReconciliationScheduler(); } catch { /* best-effort */ }
    try { await this.stopRecoverySupervisor({ finalPass: false }); } catch { /* best-effort */ }
    try { await this.awaitInFlightOutboxDrains(); } catch { /* best-effort */ }
    try { this.executionEngine?.markShuttingDown(); } catch { /* best-effort */ }
    try { await this.executionReconcilePromise; } catch { /* best-effort */ }
    if (this.pgClient) {
      try { await this.pgClient.close(); } catch { /* best-effort */ }
      setPgClient(null);
      this.pgClient = undefined;
    }
    try { await this.stopGateway(); } catch { /* best-effort */ }
    this.cicdOwnership = undefined;
  }

  /**
   * Phase 262L: memoized shutdown. Repeated calls return the same
   * promise; no duplicate cleanup work and no interleaved cleanup.
   */
  async shutdown(options?: { finalRecoveryPass?: boolean }): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this._shutdown(options);
    return this.shutdownPromise;
  }

  private async _shutdown(options?: { finalRecoveryPass?: boolean }): Promise<void> {
    try { await this.stopDistributedScheduler(); } catch { /* best-effort */ }
    // Phase 262L: block new periodic drains and wait for in-flight ones
    // before we clear the timer and close the pool.
    this.outboxShuttingDown = true;
    if (this.executionReconcileTimer) {
      try { clearInterval(this.executionReconcileTimer); } catch { /* ignore */ }
      this.executionReconcileTimer = undefined;
    }
    await this.stopCicdReconciliationScheduler();
    try { await this.stopDriftObserver(); } catch { /* best-effort */ }
    try { await this.stopRecoverySupervisor({ finalPass: options?.finalRecoveryPass ?? false }); } catch { /* best-effort */ }

    // Phase 262L: await any in-flight startup/periodic drains before the
    // shutdown drain runs and before the pool closes.
    try { await this.awaitInFlightOutboxDrains(); } catch { /* best-effort */ }
    try { this.executionEngine?.markShuttingDown(); } catch { /* best-effort */ }
    try { await this.executionReconcilePromise; } catch { /* best-effort */ }

    // Phase 261 / 262B: observable shutdown drain. Even when finalRecoveryPass
    // is false, do one bounded drain and emit a signal if anything was still
    // pending. Phase 262B: the emit is awaited (previously `void`) so the
    // event is persisted before the pool closes, and both drain and emit
    // failures are logged instead of silently swallowed. Neither failure
    // aborts the remaining shutdown sequence.
    if (!(options?.finalRecoveryPass ?? false) && this.engineeringOutboxDrainer) {
      let drainReport: DrainReport | null = null;
      try {
        drainReport = await this.engineeringOutboxDrainer.drain(Date.now());
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[engineering-outbox] Shutdown drain failed:", msg);
      }

      if (drainReport && (drainReport.claimed > 0 || drainReport.delivered > 0)) {
        try {
          await this.services?.events?.emit?.({
            type: "outbox_drain_on_shutdown",
            source: "NexusKernel.shutdown",
            payload: { ...drainReport, finalRecoveryPass: false },
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error("[engineering-outbox] Shutdown drain event persist failed:", msg);
        }
      }
    }

    // Phase 183: close the shared-backend pool if we opened one.
    if (this.pgClient) {
      try { await this.pgClient.close(); } catch { /* ignore */ }
      setPgClient(null);
      this.pgClient = undefined;
    }
    try { await this.stopGateway(); } catch { /* best-effort */ }
    this.bootPromise = undefined;
  }

  /** Phase 133: stop the CI reconciliation scheduler; never throws. Idempotent. */
  private async stopCicdReconciliationScheduler(): Promise<void> {
    if (!this.cicdScheduler) return;
    try { await this.cicdScheduler.stop(); } catch { /* shutdown must not throw */ }
    this.cicdScheduler = undefined;
  }


  /**
   * Phase 306: safe operational snapshot from existing in-memory lifecycle state.
   * This is diagnostic-only: it does not start, stop, or probe background services.
   */
  operationalHealth(): OperationalHealthSnapshot {
    const components: OperationalComponentHealth[] = [];

    const add = (
      name: string,
      status: OperationalComponentStatus,
      detail: string,
    ): void => {
      components.push({ name, status, detail, latency_ms: null });
    };

    // Core kernel lifecycle.
    if (this.status === "ready") {
      add("kernel", "healthy", "Kernel is ready");
    } else if (this.status === "failed") {
      add("kernel", "blocked", "Kernel boot failed");
    } else {
      add("kernel", "degraded", "Kernel is still booting");
    }

    // Gateway is opt-in.
    if (!CONFIG.gateway.enabled) {
      add("gateway", "unknown", "Optional gateway is disabled");
    } else if (!this.workerGateway) {
      add("gateway", "unavailable", "Gateway is enabled but not wired");
    } else if (this.gatewayStarted) {
      add("gateway", "healthy", "Gateway is running");
    } else {
      add("gateway", "degraded", "Gateway is enabled but not running");
    }

    // Execution reconciliation is managed by the kernel timer.
    if (this.executionReconcileTimer) {
      add(
        "execution-reconciliation",
        this.executionReconcileLastError ? "degraded" : "healthy",
        this.executionReconcileLastError
          ? "Most recent reconciliation tick reported an error"
          : this.executionReconcileInFlight
            ? "Reconciliation tick is in progress"
            : "Reconciliation timer is active",
      );
    } else {
      add("execution-reconciliation", "unknown", "Reconciliation timer is not active");
    }

    // Transactional outbox is available only when wired.
    if (!this.engineeringOutboxDrainer) {
      add("engineering-outbox", "unknown", "Outbox drainer is not configured");
    } else if (this.outboxShuttingDown) {
      add("engineering-outbox", "unavailable", "Outbox is shutting down");
    } else {
      add(
        "engineering-outbox",
        "unknown",
        this.outboxDrainsInFlight.size > 0
          ? `${this.outboxDrainsInFlight.size} drain operation(s) in progress; drain success is not verified`
          : "Outbox drainer is configured; drain success is not verified",
      );
    }

    // Distributed scheduler is explicitly started by server-mode callers.
    const scheduler = this.getDistributedSchedulerStatus();
    if (!scheduler.wired) {
      add("distributed-scheduler", "unknown", "Distributed scheduler is not wired");
    } else if (scheduler.lastError) {
      add("distributed-scheduler", "degraded", "Most recent scheduler tick reported an error");
    } else if (scheduler.running) {
      add("distributed-scheduler", "healthy", "Distributed scheduler is running");
    } else {
      add("distributed-scheduler", "unknown", "Distributed scheduler is not running");
    }

    // Recovery supervisor is opt-in.
    if (!CONFIG.recovery.enabled) {
      add("recovery-supervisor", "unknown", "Optional recovery supervisor is disabled");
    } else {
      const recovery = this.getRecoverySupervisorStatus();
      if (!recovery) {
        add("recovery-supervisor", "unavailable", "Recovery supervisor is enabled but unavailable");
      } else if (recovery.state === "FAILED") {
        add("recovery-supervisor", "blocked", "Recovery supervisor has failed");
      } else if (recovery.state === "RUNNING") {
        add("recovery-supervisor", "healthy", "Recovery supervisor is running");
      } else {
        add("recovery-supervisor", "degraded", "Recovery supervisor is not running");
      }
    }

    // Drift observer is opt-in.
    if (!CONFIG.driftObserver.enabled) {
      add("drift-observer", "unknown", "Optional drift observer is disabled");
    } else {
      const drift = this.getDriftObserverStatus();
      if (!drift) {
        add("drift-observer", "unavailable", "Drift observer is enabled but unavailable");
      } else if (drift.lastError) {
        add("drift-observer", "degraded", "Most recent drift-observer tick reported an error");
      } else if (drift.running) {
        add("drift-observer", "healthy", "Drift observer is running");
      } else {
        add("drift-observer", "degraded", "Drift observer is not running");
      }
    }

    const status: OperationalComponentStatus =
      components.some((component) => component.status === "blocked")
        ? "blocked"
        : components.some((component) => component.status === "degraded")
          ? "degraded"
          : components.some((component) => component.status === "unavailable")
            ? "unavailable"
            : components.some((component) => component.status === "unknown")
              ? "unknown"
              : components.length > 0 &&
                  components.every((component) => component.status === "healthy")
                ? "healthy"
                : "unknown";

    return { status, components, timestamp: Date.now() };
  }
  /** Real health: probes each subsystem; never reports healthy when a probe fails. */
  async health(): Promise<HealthReport> {
    const subsystems: SubsystemHealth[] = [];

    const dbT0 = performance.now();
    let dbOk = false;
    try {
      await probeEngine(this.services.engine);
      dbOk = true;
    } catch {
      dbOk = false;
    }
    subsystems.push({
      name: "database",
      status: dbOk ? "healthy" : "blocked",
      detail: dbOk ? `${this.services.engine.kind} round-trip ok` : "probe failed",
      latency_ms: dbOk ? Math.round((performance.now() - dbT0) * 10) / 10 : null,
    });

    const eventsOk = await this.services.events.probe();
    subsystems.push({ name: "events", status: eventsOk ? "healthy" : "blocked", detail: eventsOk ? "append-only store readable" : "unreadable", latency_ms: null });

    const auditOk = await this.services.audit.probe();
    subsystems.push({ name: "audit", status: auditOk ? "healthy" : "blocked", detail: auditOk ? "ledger readable" : "unreadable", latency_ms: null });

    subsystems.push({
      name: "agents",
      status: this.services.registry.count() > 0 ? "healthy" : "degraded",
      detail: `${this.services.registry.count()} agent(s) registered`,
      latency_ms: null,
    });

    subsystems.push({
      name: "config",
      status: configBlocked() ? "blocked" : CONFIG.issues.length > 0 ? "degraded" : "healthy",
      detail: CONFIG.issues.length > 0 ? CONFIG.issues[0] : `${CONFIG.env} validated`,
      latency_ms: null,
    });

    // GitHub is optional and does not block core startup.
    const gh = this.services.github.state();
    const rate = gh.rate;
    subsystems.push({
      name: "github",
      status: gh.connected ? "healthy" : "degraded",
      detail: gh.connected
        ? `connected as @${gh.identity?.login}${rate ? ` - rate ${rate.remaining}/${rate.limit}` : ""}`
        : "not connected - optional integration (token held in memory only)",
      latency_ms: null,
    });

    const overall = subsystems.some((s) => s.status === "blocked") ? "blocked" : subsystems.some((s) => s.status === "degraded") ? "degraded" : "healthy";
    return { status: overall, subsystems, version: CONFIG.version, engine: this.services.engine.kind, timestamp: Date.now() };
  }

  configView(): Record<string, unknown> {
    return safeConfigView();
  }
}

/* ------------------------- auth convenience (Phase 1) ---------------------- */

export interface AuthApi {
  bootstrapFirstUser(email: string, name: string, password: string): Promise<{ user: PublicUser; session: Session }>;
  login(email: string, password: string): Promise<{ user: PublicUser; session: Session }>;
  logout(token: string): Promise<void>;
  validate(token: string | null): Promise<{ user: PublicUser; session: Session }>;
  hasUsers(): Promise<boolean>;
}

export function createAuthApi(services: KernelServices): AuthApi {
  const findUserByEmail = async (email: string): Promise<User | undefined> => {
    const users = await services.engine.all<User>("users");
    return users.find((u) => u.email === email.toLowerCase());
  };

  return {
    async hasUsers() {
      return (await services.engine.all<User>("users")).length > 0;
    },

    async bootstrapFirstUser(email, name, password) {
      // Atomic bootstrap is supported only by the server SQLite engine.
      // Other persistence backends fail closed.
      const sqliteModulePath = "./sqlite-engine";
      const { SQLiteEngine } = await import(/* @vite-ignore */ sqliteModulePath);

      if (!(services.engine instanceof SQLiteEngine)) {
        throw Err.persistence(
          "ATOMIC_BOOTSTRAP_UNSUPPORTED",
          "first-user bootstrap requires the SQLite persistence engine",
        );
      }

      const sqliteEngine = services.engine;

      // Preserve existing validation and password hashing.
      // This asynchronous work occurs before the SQLite transaction.
      const user = await createUserRecord({
        email,
        name,
        password,
        role: "OWNER",
      });

      const now = Date.now();

      const session: Session = {
        token: randomTokenHex(32),
        user_id: user.id,
        created_at: now,
        expires_at: now + CONFIG.sessionTtlMs,
        revoked: false,
      };

      // Preserve AuditService record structure and redaction.
      const makeAuditRecord = (
        action: string,
        resourceType: string,
        resourceId: string,
        metadata: Record<string, unknown> = {},
      ): AuditRecord => ({
        id: nid("aud"),
        timestamp: Date.now(),
        actor: redactText(user.email),
        action: redactText(action),
        resource_type: redactText(resourceType),
        resource_id: redactText(resourceId),
        result: "allow",
        metadata: (redactMetadata(metadata) as Record<string, unknown>) ?? {},
      });

      const bootstrapAudit = makeAuditRecord(
        "platform.bootstrap",
        "user",
        user.id,
        { role: "OWNER" },
      );

      const loginAudit = makeAuditRecord(
        "auth.login",
        "session",
        session.token.slice(0, 8) + "ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦",
      );

      // The existence check and all four writes are inside one
      // synchronous SQLite IMMEDIATE transaction.
      if (typeof sqliteEngine.transactionImmediate !== "function") {
        throw Err.startup("ATOMIC_BOOTSTRAP_UNAVAILABLE", "engine does not support immediate transactions");
      }
      return sqliteEngine.transactionImmediate(() => {
        const existingUser = sqliteEngine.prepare(
          "SELECT 1 AS present FROM nexus_records WHERE store = ? LIMIT 1",
        ).get("users");

        if (existingUser) {
          throw Err.conflict(
            "ALREADY_INITIALIZED",
            "platform identity already initialized",
          );
        }

        const insert = sqliteEngine.prepare(
          "INSERT INTO nexus_records (store, key, value) VALUES (?, ?, ?)",
        );

        insert.run("users", user.id, JSON.stringify(user));
        insert.run("sessions", session.token, JSON.stringify(session));
        insert.run("audit", bootstrapAudit.id, JSON.stringify(bootstrapAudit));
        insert.run("audit", loginAudit.id, JSON.stringify(loginAudit));

        return {
          user: toPublicUser(user),
          session,
        };
      });
    },
    async login(email, password) {
      const user = await findUserByEmail(email);
      if (!user || !(await verifyPassword(user, password))) {
        await services.audit.record({
          actor: email.toLowerCase(),
          action: "auth.login_failed",
          resource_type: "session",
          resource_id: "-",
          result: "deny",
        });
        throw Err.auth("INVALID_CREDENTIALS", "invalid email or password");
      }
      if (user.status !== "active") {
        // Status-aware rejection: suspended and disabled are distinct states.
        await services.audit.record({
          actor: user.email,
          action: "auth.login_failed",
          resource_type: "session",
          resource_id: "-",
          result: "deny",
          metadata: { reason: `account is ${user.status}` },
        });
        throw Err.auth(
          user.status === "disabled" ? "ACCOUNT_DISABLED" : "ACCOUNT_SUSPENDED",
          `account is ${user.status} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â authentication refused`,
        );
      }
      const session = await services.sessions.issue(user.id);
      await services.audit.record({ actor: user.email, action: "auth.login", resource_type: "session", resource_id: session.token.slice(0, 8) + "ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦", result: "allow" });
      return { user: toPublicUser(user), session };
    },

    async logout(token) {
      const session = await services.engine.get<Session>("sessions", token);
      await services.sessions.revoke(token);
      if (session) {
        const user = await services.engine.get<User>("users", session.user_id);
        await services.audit.record({ actor: user?.email ?? "unknown", action: "auth.logout", resource_type: "session", resource_id: token.slice(0, 8) + "ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦", result: "info" });
      }
    },

    async validate(token) {
      const session = await services.sessions.validate(token);
      const user = await services.engine.get<User>("users", session.user_id);
      if (!user) throw Err.auth("INVALID_SESSION", "session user no longer exists");
      if (user.status !== "active") {
        throw Err.auth(
          user.status === "disabled" ? "ACCOUNT_DISABLED" : "ACCOUNT_SUSPENDED",
          `account is ${user.status} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â authentication refused`,
        );
      }
      return { user: toPublicUser(user), session };
    },
  };
}


