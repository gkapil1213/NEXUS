// Phase 312 Stage 2: read-only cloud activation adapters.
// No deployment, routing mutation, cutover, rollback, or persistence.

import type {
  CloudIdentity,
  CloudOperationResult,
  CloudProviderName,
} from "./cloud-types";

import {
  AWSTrafficRouter,
  readAwsTrafficRouterConfig,
} from "./aws-traffic-router";

import type {
  AwsCliRunner,
  AwsCommandResult,
  AwsTrafficRouterConfig,
} from "./aws-traffic-router";

import type {
  RouterTargetBinding,
} from "./traffic-router";

import type {
  ActivationTargetBinding,
  CloudActivationPreflightAssessment,
  JsonValue,
  ProviderActivationOperationResult,
  ProviderCapabilityAssessment,
  ProviderIdentityAssessment,
  ProviderNeutralRoutingSnapshot,
  RequestedActivationTarget,
} from "./cloud-activation-contracts";

import {
  assessCloudActivationPreflight,
  createProviderNeutralRoutingSnapshot,
  createProviderOperationResult,
} from "./cloud-activation-contracts";

export interface CloudActivationAdapter {
  readonly provider: CloudProviderName;

  inspectIdentity(): Promise<ProviderIdentityAssessment>;

  inspectCapabilities(): Promise<ProviderCapabilityAssessment>;

  inspectRouting(
    environment: string,
  ): Promise<{
    result: ProviderActivationOperationResult<JsonValue | null>;
    snapshot: ProviderNeutralRoutingSnapshot | null;
  }>;

  verifyTarget(
    requested: RequestedActivationTarget,
  ): Promise<{
    result: ProviderActivationOperationResult<ActivationTargetBinding | null>;
    binding: ActivationTargetBinding | null;
  }>;

  inspectHealth(
    targetId: string,
  ): Promise<ProviderActivationOperationResult<{
    verdict: "HEALTHY" | "UNHEALTHY" | "UNKNOWN" | "BLOCKED";
    targetId: string | null;
    reason: string | null;
    probedAt: number;
  }>>;

  assessPreflight(
    checks: CloudActivationPreflightAssessment["checks"],
    assessedAt?: number,
  ): Promise<CloudActivationPreflightAssessment>;
}

export interface AwsCloudActivationAdapterOptions {
  config?: AwsTrafficRouterConfig;
  cli: AwsCliRunner;
  identityTimeoutMs?: number;
}

function operation<T>(
  provider: CloudProviderName,
  status: "PASS" | "FAIL" | "BLOCKED",
  operationName: string,
  evidence: T | undefined,
  reason: string | null,
  observedAt = Date.now(),
): ProviderActivationOperationResult<T> {
  const base: CloudOperationResult<T> = {
    provider,
    status,
    operation: operationName,
    ...(evidence === undefined ? {} : { evidence }),
    reason,
  };

  return createProviderOperationResult(base, observedAt);
}

function emptyCapabilities(
  provider: CloudProviderName,
  reason: string,
  probedAt: number,
): ProviderCapabilityAssessment {
  return {
    provider,
    readiness: "BLOCKED",
    reason,
    probedAt,
    capabilities: {
      identity: false,
      discovery: false,
      targetResolution: false,
      routingInspection: false,
      routingMutation: false,
      healthCheck: false,
      snapshotCapture: false,
      exactRestoration: false,
      rollbackExecution: false,
    },
  };
}

function blockedChecks(
  reason: string,
): CloudActivationPreflightAssessment["checks"] {
  const names = [
    "IDENTITY",
    "DISCOVERY",
    "TARGET_RESOLUTION",
    "ROUTING_INSPECTION",
    "HEALTH_CHECK",
    "SNAPSHOT_CAPTURE",
    "EXACT_RESTORATION",
  ] as const;

  return Object.fromEntries(
    names.map((name) => [
      name,
      {
        status: "BLOCKED" as const,
        reason,
      },
    ]),
  ) as CloudActivationPreflightAssessment["checks"];
}

function makeRouterTarget(
  environment: string,
  targetId: string,
  observedAt: number,
): RouterTargetBinding {
  return {
    environment,
    provider: "load-balancer",
    providerTargetId: targetId,
    endpoint: null,
    releaseId: null,
    deploymentId: null,
    commitSha: null,
    imageRepository: null,
    imageTag: null,
    imageId: null,
    imageDigest: null,
    containerId: null,
    containerName: null,
    containerPort: null,
    observedAt,
  };
}

function parseAwsIdentity(
  stdout: string,
  region: string | null,
): CloudIdentity | null {
  let value: unknown;

  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }

  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    return null;
  }

  const record = value as Record<string, unknown>;

  if (
    typeof record.Account !== "string" ||
    record.Account.trim().length === 0 ||
    typeof record.Arn !== "string" ||
    record.Arn.trim().length === 0 ||
    typeof record.UserId !== "string" ||
    record.UserId.trim().length === 0
  ) {
    return null;
  }

  return {
    provider: "aws",
    account_id: record.Account,
    arn: record.Arn,
    user_id: record.UserId,
    region: region ?? undefined,
  };
}

function isJsonObject(
  value: unknown,
): value is Record<string, JsonValue> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

export class AwsCloudActivationAdapter implements CloudActivationAdapter {
  readonly provider = "aws" as const;

  private readonly config: AwsTrafficRouterConfig;
  private readonly cli: AwsCliRunner;
  private readonly router: AWSTrafficRouter;
  private readonly identityTimeoutMs: number;

  constructor(options: AwsCloudActivationAdapterOptions) {
    this.config = options.config ?? readAwsTrafficRouterConfig();
    this.cli = options.cli;
    this.identityTimeoutMs = options.identityTimeoutMs ?? 5000;

    if (
      !Number.isSafeInteger(this.identityTimeoutMs) ||
      this.identityTimeoutMs < 100 ||
      this.identityTimeoutMs > 10000
    ) {
      throw new Error("AWS_IDENTITY_TIMEOUT_OUT_OF_RANGE");
    }

    // All router AWS calls must pass through the read-only boundary.
    const guardedCli: AwsCliRunner = {
      run: (args, timeoutMs) => this.runReadOnly(args, timeoutMs),
    };

    this.router = new AWSTrafficRouter(this.config, guardedCli);
  }

  private async runReadOnly(
    args: string[],
    timeoutMs?: number,
  ): Promise<AwsCommandResult> {
    // Strict allowlist: only read-only AWS commands required by this adapter.
    const allowedCommands = new Set([
      "sts get-caller-identity",
      "elbv2 describe-load-balancers",
      "elbv2 describe-listeners",
      "elbv2 describe-rules",
      "elbv2 describe-target-groups",
      "elbv2 describe-target-health",
    ]);

    const command = `${args[0] ?? ""} ${args[1] ?? ""}`.trim();

    if (!allowedCommands.has(command)) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "PHASE312_NON_READ_ONLY_COMMAND_BLOCKED",
        reason: "PHASE312_NON_READ_ONLY_COMMAND_BLOCKED",
      };
    }

    return this.cli.run(args, timeoutMs);
  }
  async inspectIdentity(): Promise<ProviderIdentityAssessment> {
    const observedAt = Date.now();

    if (!this.config.region) {
      return {
        provider: "aws",
        status: "BLOCKED",
        identity: null,
        reason: "AWS_REGION_NOT_CONFIGURED",
        observedAt,
      };
    }

    try {
      const response = await this.runReadOnly(
        ["sts", "get-caller-identity"],
        this.identityTimeoutMs,
      );

      if (!response.ok) {
        return {
          provider: "aws",
          status: "BLOCKED",
          identity: null,
          reason: response.reason ?? "AWS_IDENTITY_LOOKUP_FAILED",
          observedAt,
        };
      }

      const identity = parseAwsIdentity(
        response.stdout,
        this.config.region,
      );

      if (!identity) {
        return {
          provider: "aws",
          status: "FAIL",
          identity: null,
          reason: "AWS_IDENTITY_RESPONSE_INVALID",
          observedAt,
        };
      }

      return {
        provider: "aws",
        status: "PASS",
        identity,
        reason: null,
        observedAt,
      };
    } catch {
      return {
        provider: "aws",
        status: "BLOCKED",
        identity: null,
        reason: "AWS_IDENTITY_LOOKUP_EXCEPTION",
        observedAt,
      };
    }
  }

  async inspectCapabilities(): Promise<ProviderCapabilityAssessment> {
    const probedAt = Date.now();

    return {
      provider: "aws",
      readiness: "UNKNOWN",
      reason: "LIVE_READINESS_REQUIRES_READ_ONLY_PREFLIGHT",
      probedAt,
      capabilities: {
        identity: true,
        discovery: true,
        targetResolution: false,
        routingInspection: true,
        routingMutation: false,
        healthCheck: true,
        snapshotCapture: true,
        exactRestoration: false,
        rollbackExecution: false,
      },
    };
  }

  async inspectRouting(
    environment: string,
  ): Promise<{
    result: ProviderActivationOperationResult<JsonValue | null>;
    snapshot: ProviderNeutralRoutingSnapshot | null;
  }> {
    const observedAt = Date.now();

    if (!environment.trim()) {
      return {
        result: operation(
          "aws",
          "BLOCKED",
          "inspect-routing",
          null,
          "ENVIRONMENT_REQUIRED",
          observedAt,
        ),
        snapshot: null,
      };
    }

    try {
      const discovery = await this.router.discoverRouting();

      if (!discovery.ok) {
        return {
          result: operation(
            "aws",
            "BLOCKED",
            "inspect-routing",
            null,
            discovery.reason,
            observedAt,
          ),
          snapshot: null,
        };
      }

      const awsSnapshot = discovery.snapshot;

      const activeTarget = makeRouterTarget(
        environment,
        awsSnapshot.targetGroupArn,
        awsSnapshot.capturedAt,
      );

      const providerState: JsonValue = {
        loadBalancerArn: awsSnapshot.loadBalancerArn,
        listenerArn: awsSnapshot.listenerArn,
        ruleArn: awsSnapshot.ruleArn,
        forwardMode: awsSnapshot.forwardMode,
        targetGroupArn: awsSnapshot.targetGroupArn,
        weightedTargets: (
          awsSnapshot.weightedTargets ?? [
            {
              arn: awsSnapshot.targetGroupArn,
              weight: 1,
            },
          ]
        ).map((target) => ({
          arn: target.arn,
          weight: target.weight,
        })),
        stickiness: awsSnapshot.stickiness === null
          ? null
          : {
              enabled: awsSnapshot.stickiness?.enabled ?? false,
              type: awsSnapshot.stickiness?.type ?? null,
              durationSeconds:
                awsSnapshot.stickiness?.durationSeconds ?? null,
            },
        schemaVersion: awsSnapshot.schemaVersion ?? 1,
      };

      if (!isJsonObject(providerState)) {
        return {
          result: operation(
            "aws",
            "FAIL",
            "inspect-routing",
            null,
            "AWS_SNAPSHOT_NOT_JSON_OBJECT",
            observedAt,
          ),
          snapshot: null,
        };
      }

      const requiredFields = [
        "loadBalancerArn",
        "listenerArn",
        "ruleArn",
        "forwardMode",
        "targetGroupArn",
        "weightedTargets",
        "stickiness",
        "schemaVersion",
      ];

      const snapshot = createProviderNeutralRoutingSnapshot({
        provider: "aws",
        routerKind: "load-balancer",
        capturedAt: awsSnapshot.capturedAt,
        activeTarget,
        providerState,
        restoration: {
          completeness: "COMPLETE",
          requiredFields,
          missingFields: [],
          verified: false,
        },
      });

      return {
        result: operation(
          "aws",
          "PASS",
          "inspect-routing",
          providerState,
          null,
          observedAt,
        ),
        snapshot,
      };
    } catch {
      return {
        result: operation(
          "aws",
          "FAIL",
          "inspect-routing",
          null,
          "AWS_ROUTING_INSPECTION_EXCEPTION",
          observedAt,
        ),
        snapshot: null,
      };
    }
  }

  async verifyTarget(
    requested: RequestedActivationTarget,
  ): Promise<{
    result: ProviderActivationOperationResult<ActivationTargetBinding | null>;
    binding: ActivationTargetBinding | null;
  }> {
    const observedAt = Date.now();

    if (
      !requested.environment.trim() ||
      !requested.targetId.trim()
    ) {
      return {
        result: operation(
          "aws",
          "BLOCKED",
          "verify-target",
          null,
          "REQUESTED_ENVIRONMENT_OR_TARGET_MISSING",
          observedAt,
        ),
        binding: null,
      };
    }

    const target = makeRouterTarget(
      requested.environment,
      requested.targetId,
      observedAt,
    );

    try {
      const validation = await this.router.validateTarget(target);

      const binding: ActivationTargetBinding = {
        provider: "aws",
        requested: { ...requested },
        verifiedTarget: validation.valid ? target : null,
        verification: validation.valid ? "UNVERIFIED" : "REJECTED",
        reason: validation.valid
          ? "TARGET_EXISTS_AND_IS_HEALTHY_BUT_ENVIRONMENT_RELEASE_BINDING_IS_NOT_PROVEN"
          : validation.reason ?? "AWS_TARGET_VALIDATION_FAILED",
        observedAt,
      };

      return {
        result: operation(
          "aws",
          validation.valid ? "PASS" : "BLOCKED",
          "verify-target",
          binding,
          binding.reason,
          observedAt,
        ),
        binding,
      };
    } catch {
      return {
        result: operation(
          "aws",
          "FAIL",
          "verify-target",
          null,
          "AWS_TARGET_VALIDATION_EXCEPTION",
          observedAt,
        ),
        binding: null,
      };
    }
  }

  async inspectHealth(
    targetId: string,
  ): Promise<ProviderActivationOperationResult<{
    verdict: "HEALTHY" | "UNHEALTHY" | "UNKNOWN" | "BLOCKED";
    targetId: string | null;
    reason: string | null;
    probedAt: number;
  }>> {
    const observedAt = Date.now();

    if (!targetId.trim()) {
      return operation(
        "aws",
        "BLOCKED",
        "inspect-health",
        {
          verdict: "BLOCKED",
          targetId: null,
          reason: "TARGET_ID_REQUIRED",
          probedAt: observedAt,
        },
        "TARGET_ID_REQUIRED",
        observedAt,
      );
    }

    try {
      const health = await this.router.health(targetId);

      const status = health.verdict === "BLOCKED"
        ? "BLOCKED"
        : health.verdict === "UNKNOWN"
          ? "BLOCKED"
          : health.verdict === "UNHEALTHY"
            ? "FAIL"
            : "PASS";

      return operation(
        "aws",
        status,
        "inspect-health",
        health,
        health.reason,
        observedAt,
      );
    } catch {
      return operation(
        "aws",
        "FAIL",
        "inspect-health",
        {
          verdict: "UNKNOWN",
          targetId,
          reason: "AWS_HEALTH_INSPECTION_EXCEPTION",
          probedAt: observedAt,
        },
        "AWS_HEALTH_INSPECTION_EXCEPTION",
        observedAt,
      );
    }
  }

  async assessPreflight(
    checks: CloudActivationPreflightAssessment["checks"],
    assessedAt = Date.now(),
  ): Promise<CloudActivationPreflightAssessment> {
    const capabilities = await this.inspectCapabilities();

    return assessCloudActivationPreflight({
      provider: "aws",
      capabilities,
      checks,
      assessedAt,
    });
  }
}

class UnsupportedCloudActivationAdapter implements CloudActivationAdapter {
  constructor(
    readonly provider: "azure" | "gcp",
  ) {}

  async inspectIdentity(): Promise<ProviderIdentityAssessment> {
    return {
      provider: this.provider,
      status: "BLOCKED",
      identity: null,
      reason: `${this.provider.toUpperCase()}_ADAPTER_NOT_IMPLEMENTED`,
      observedAt: Date.now(),
    };
  }

  async inspectCapabilities(): Promise<ProviderCapabilityAssessment> {
    return emptyCapabilities(
      this.provider,
      `${this.provider.toUpperCase()}_ADAPTER_NOT_IMPLEMENTED`,
      Date.now(),
    );
  }

  async inspectRouting(
    _environment: string,
  ): Promise<{
    result: ProviderActivationOperationResult<JsonValue | null>;
    snapshot: ProviderNeutralRoutingSnapshot | null;
  }> {
    const reason =
      `${this.provider.toUpperCase()}_ROUTING_INSPECTION_NOT_IMPLEMENTED`;

    return {
      result: operation(
        this.provider,
        "BLOCKED",
        "inspect-routing",
        null,
        reason,
      ),
      snapshot: null,
    };
  }

  async verifyTarget(
    _requested: RequestedActivationTarget,
  ): Promise<{
    result: ProviderActivationOperationResult<ActivationTargetBinding | null>;
    binding: ActivationTargetBinding | null;
  }> {
    const reason =
      `${this.provider.toUpperCase()}_TARGET_VERIFICATION_NOT_IMPLEMENTED`;

    return {
      result: operation(
        this.provider,
        "BLOCKED",
        "verify-target",
        null,
        reason,
      ),
      binding: null,
    };
  }

  async inspectHealth(
    _targetId: string,
  ): Promise<ProviderActivationOperationResult<{
    verdict: "HEALTHY" | "UNHEALTHY" | "UNKNOWN" | "BLOCKED";
    targetId: string | null;
    reason: string | null;
    probedAt: number;
  }>> {
    const reason =
      `${this.provider.toUpperCase()}_HEALTH_CHECK_NOT_IMPLEMENTED`;

    return operation(
      this.provider,
      "BLOCKED",
      "inspect-health",
      {
        verdict: "BLOCKED",
        targetId: null,
        reason,
        probedAt: Date.now(),
      },
      reason,
    );
  }

  async assessPreflight(
    _checks: CloudActivationPreflightAssessment["checks"],
    assessedAt = Date.now(),
  ): Promise<CloudActivationPreflightAssessment> {
    const capabilities = await this.inspectCapabilities();

    return assessCloudActivationPreflight({
      provider: this.provider,
      capabilities,
      checks: blockedChecks(
        `${this.provider.toUpperCase()}_ADAPTER_NOT_IMPLEMENTED`,
      ),
      assessedAt,
    });
  }
}

export function createCloudActivationAdapter(
  provider: "aws" | "azure" | "gcp",
  options?: AwsCloudActivationAdapterOptions,
): CloudActivationAdapter {
  if (provider === "aws") {
    if (!options?.cli) {
      throw new Error("AWS_CLI_RUNNER_REQUIRED");
    }

    return new AwsCloudActivationAdapter(options);
  }

  return new UnsupportedCloudActivationAdapter(provider);
}
