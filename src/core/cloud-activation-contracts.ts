
import type {
  CloudIdentity,
  CloudOperationResult,
  CloudProviderName,
} from "./cloud-types";

import type {
  RouterHealthResult,
  RouterReconcileResult,
  RouterTargetBinding,
  TrafficRouterKind,
} from "./traffic-router";

/**
 * Phase 312 Stage 1
 *
 * Provider-neutral contracts for independent cloud activation and recovery.
 *
 * This module defines contracts and assessments only.
 * It does not invoke provider APIs, perform routing mutations, execute
 * deployments, or persist activation state.
 */

export type CloudActivationVerdict =
  | "PASS"
  | "FAIL"
  | "BLOCKED"
  | "PARTIAL"
  | "NOT_EXECUTED";

export type CloudReadiness =
  | "READY"
  | "BLOCKED"
  | "DEGRADED"
  | "UNKNOWN";

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ProviderIdentityAssessment {
  provider: CloudProviderName;
  status: "PASS" | "FAIL" | "BLOCKED";
  identity: CloudIdentity | null;
  reason: string | null;
  observedAt: number;
}

/**
 * Reuses the existing CloudOperationResult rather than introducing
 * a competing provider-operation result representation.
 */
export interface ProviderActivationOperationResult<T = unknown>
  extends CloudOperationResult<T> {
  observedAt: number;
  requestId?: string | null;
}

/**
 * Requested identity and independently verified identity are separate.
 *
 * A requested target is not proof that a provider resource exists.
 * A verified target must come from an actual provider observation.
 */
export interface RequestedActivationTarget {
  environment: string;
  targetId: string;
  releaseId: string | null;
  deploymentId: string | null;
  commitSha: string | null;
  imageDigest: string | null;
}

export type TargetVerificationStatus =
  | "VERIFIED"
  | "UNVERIFIED"
  | "REJECTED"
  | "BLOCKED";

export interface ActivationTargetBinding {
  provider: CloudProviderName;

  requested: RequestedActivationTarget;

  /**
   * RouterTargetBinding.provider remains TrafficRouterKind.
   * It is deliberately not CloudProviderName.
   */
  verifiedTarget: RouterTargetBinding | null;

  verification: TargetVerificationStatus;
  reason: string | null;
  observedAt: number;
}

/**
 * Provider-neutral snapshot envelope.
 *
 * providerState contains provider-specific, JSON-safe evidence.
 * For AWS this may contain the existing AWS routing snapshot shape.
 * It does not replace or modify AwsRoutingSnapshot or aws_routing_snapshot.
 */
export interface ProviderNeutralRoutingSnapshot {
  provider: CloudProviderName;
  routerKind: TrafficRouterKind;
  schemaVersion: 1;
  capturedAt: number;

  activeTarget: RouterTargetBinding | null;

  providerState: JsonValue;

  /**
   * Exact restoration is an evidence-based assessment.
   * Provider support for rollback alone is insufficient.
   */
  restoration: {
    completeness: "COMPLETE" | "INCOMPLETE" | "UNKNOWN";
    requiredFields: string[];
    missingFields: string[];
    verified: boolean;
  };
}

export interface ProviderRoutingCapabilities {
  identity: boolean;
  discovery: boolean;
  targetResolution: boolean;
  routingInspection: boolean;
  routingMutation: boolean;
  healthCheck: boolean;
  snapshotCapture: boolean;
  exactRestoration: boolean;
  rollbackExecution: boolean;
}

export interface ProviderCapabilityAssessment {
  provider: CloudProviderName;
  capabilities: ProviderRoutingCapabilities;
  readiness: CloudReadiness;
  reason: string | null;
  probedAt: number;
}

export type PreflightCheckName =
  | "IDENTITY"
  | "DISCOVERY"
  | "TARGET_RESOLUTION"
  | "ROUTING_INSPECTION"
  | "HEALTH_CHECK"
  | "SNAPSHOT_CAPTURE"
  | "EXACT_RESTORATION";

export interface PreflightCheckResult {
  status: CloudActivationVerdict;
  reason: string | null;
  evidence?: JsonValue;
}

export type PreflightChecks = Record<
  PreflightCheckName,
  PreflightCheckResult
>;

export interface CloudActivationPreflightInput {
  provider: CloudProviderName;
  capabilities: ProviderCapabilityAssessment;
  checks: PreflightChecks;
  assessedAt: number;
}

export interface CloudActivationPreflightAssessment {
  provider: CloudProviderName;
  verdict: "PASS" | "BLOCKED" | "FAIL";
  readiness: CloudReadiness;
  checks: PreflightChecks;
  blockers: string[];
  assessedAt: number;

  /**
   * Stage 1 is strictly non-mutating.
   */
  mutationExecution: "NOT_EXECUTED";
}

export interface ExactRestorationAssessment {
  verdict: "PASS" | "BLOCKED";
  ready: boolean;
  reason: string | null;
  missingFields: string[];
}

const PREFLIGHT_REQUIRED_CAPABILITIES: Array<
  keyof ProviderRoutingCapabilities
> = [
  "identity",
  "discovery",
  "targetResolution",
  "routingInspection",
  "healthCheck",
  "snapshotCapture",
  "exactRestoration",
];

const PREFLIGHT_CHECK_NAMES: PreflightCheckName[] = [
  "IDENTITY",
  "DISCOVERY",
  "TARGET_RESOLUTION",
  "ROUTING_INSPECTION",
  "HEALTH_CHECK",
  "SNAPSHOT_CAPTURE",
  "EXACT_RESTORATION",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertSafeTimestamp(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
}

/**
 * Creates an isolated JSON-safe copy.
 *
 * Rejects cycles, accessors, symbols, non-plain objects, undefined values,
 * non-finite numbers and unexpected array properties.
 */
export function cloneJsonValue(value: unknown): JsonValue {
  const ancestors = new Set<object>();

  function clone(input: unknown): JsonValue {
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean"
    ) {
      return input;
    }

    if (typeof input === "number") {
      if (!Number.isFinite(input)) {
        throw new Error("JSON value contains a non-finite number");
      }
      return input;
    }

    if (typeof input !== "object") {
      throw new Error("JSON value contains an unsupported value");
    }

    if (ancestors.has(input)) {
      throw new Error("JSON value contains a cycle");
    }

    ancestors.add(input);

    try {
      if (Array.isArray(input)) {
        const ownKeys = Reflect.ownKeys(input);

        for (const key of ownKeys) {
          if (key === "length") continue;

          if (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key)) {
            throw new Error("JSON array contains an invalid property");
          }

          const descriptor = Object.getOwnPropertyDescriptor(input, key);

          if (
            !descriptor ||
            !descriptor.enumerable ||
            !("value" in descriptor)
          ) {
            throw new Error("JSON array contains an accessor or hidden property");
          }
        }

        const result: JsonValue[] = [];

        for (let index = 0; index < input.length; index++) {
          if (!Object.prototype.hasOwnProperty.call(input, index)) {
            throw new Error("JSON array contains a sparse element");
          }

          const descriptor = Object.getOwnPropertyDescriptor(
            input,
            String(index),
          );

          if (!descriptor || !("value" in descriptor)) {
            throw new Error("JSON array contains an invalid element");
          }

          result.push(clone(descriptor.value));
        }

        return result;
      }

      if (!isRecord(input)) {
        throw new Error("JSON value contains a non-plain object");
      }

      const result: Record<string, JsonValue> = Object.create(null);

      for (const key of Reflect.ownKeys(input)) {
        if (typeof key !== "string") {
          throw new Error("JSON object contains a symbol key");
        }

        const descriptor = Object.getOwnPropertyDescriptor(input, key);

        if (
          !descriptor ||
          !descriptor.enumerable ||
          !("value" in descriptor)
        ) {
          throw new Error("JSON object contains an accessor or hidden property");
        }

        result[key] = clone(descriptor.value);
      }

      return result;
    } finally {
      ancestors.delete(input);
    }
  }

  return clone(value);
}

function clonePreflightChecks(checks: PreflightChecks): PreflightChecks {
  const result = {} as PreflightChecks;

  for (const name of PREFLIGHT_CHECK_NAMES) {
    const check = checks[name];

    if (!check || !["PASS", "FAIL", "BLOCKED", "PARTIAL", "NOT_EXECUTED"].includes(check.status)) {
      throw new Error(`Invalid preflight check: ${name}`);
    }

    result[name] = {
      status: check.status,
      reason: check.reason,
      ...(check.evidence === undefined
        ? {}
        : { evidence: cloneJsonValue(check.evidence) }),
    };
  }

  return result;
}

/**
 * Builds a provider-neutral snapshot without changing the supplied data.
 */
export function createProviderNeutralRoutingSnapshot(input: {
  provider: CloudProviderName;
  routerKind: TrafficRouterKind;
  capturedAt: number;
  activeTarget: RouterTargetBinding | null;
  providerState: unknown;
  restoration: ProviderNeutralRoutingSnapshot["restoration"];
}): ProviderNeutralRoutingSnapshot {
  assertSafeTimestamp(input.capturedAt, "capturedAt");

  if (!input.restoration) {
    throw new Error("Snapshot restoration assessment is required");
  }

  if (
    !["COMPLETE", "INCOMPLETE", "UNKNOWN"].includes(
      input.restoration.completeness,
    )
  ) {
    throw new Error("Invalid snapshot restoration completeness");
  }

  if (typeof input.restoration.verified !== "boolean") {
    throw new Error("Snapshot restoration verified must be boolean");
  }

  if (
    !Array.isArray(input.restoration.requiredFields) ||
    !Array.isArray(input.restoration.missingFields) ||
    input.restoration.requiredFields.some(
      (field) => typeof field !== "string" || field.trim().length === 0,
    ) ||
    input.restoration.missingFields.some(
      (field) => typeof field !== "string" || field.trim().length === 0,
    )
  ) {
    throw new Error("Invalid snapshot restoration fields");
  }

  if (
    input.activeTarget !== null &&
    input.activeTarget.provider !== input.routerKind
  ) {
    throw new Error("Active target router kind does not match snapshot router kind");
  }

  const providerState = cloneJsonValue(input.providerState);
  const providerStateObject =
    typeof providerState === "object" &&
    providerState !== null &&
    !Array.isArray(providerState)
      ? providerState as Record<string, JsonValue>
      : null;

  const absentRequiredFields = input.restoration.requiredFields.filter(
    (field) =>
      !providerStateObject ||
      !Object.prototype.hasOwnProperty.call(providerStateObject, field),
  );

  const emptyRequiredFields =
    input.restoration.requiredFields.length === 0
      ? ["required_fields"]
      : [];

  const missingFields = [
    ...new Set([
      ...input.restoration.missingFields,
      ...absentRequiredFields,
      ...emptyRequiredFields,
    ]),
  ];

  const completeness =
    input.restoration.completeness === "COMPLETE" &&
    missingFields.length === 0
      ? "COMPLETE"
      : input.restoration.completeness === "UNKNOWN"
        ? "UNKNOWN"
        : "INCOMPLETE";

  const activeTarget =
    input.activeTarget === null
      ? null
      : { ...input.activeTarget };

  return {
    provider: input.provider,
    routerKind: input.routerKind,
    schemaVersion: 1,
    capturedAt: input.capturedAt,
    activeTarget,
    providerState,
    restoration: {
      completeness,
      requiredFields: [...input.restoration.requiredFields],
      missingFields,
      verified: input.restoration.verified && completeness === "COMPLETE",
    },
  };
}

/**
 * Exact restoration is ready only when the snapshot explicitly proves:
 * - complete required state,
 * - no missing fields,
 * - successful verification.
 *
 * An adapter's rollback capability does not satisfy these requirements.
 */
export function assessExactRestorationReadiness(
  snapshot: ProviderNeutralRoutingSnapshot | null,
): ExactRestorationAssessment {
  if (!snapshot) {
    return {
      verdict: "BLOCKED",
      ready: false,
      reason: "ROUTING_SNAPSHOT_NOT_AVAILABLE",
      missingFields: ["snapshot"],
    };
  }

  const providerStateObject =
    typeof snapshot.providerState === "object" &&
    snapshot.providerState !== null &&
    !Array.isArray(snapshot.providerState)
      ? snapshot.providerState as Record<string, JsonValue>
      : null;

  const absentRequiredFields = snapshot.restoration.requiredFields.filter(
    (field) =>
      !providerStateObject ||
      !Object.prototype.hasOwnProperty.call(providerStateObject, field),
  );

  const emptyRequiredFields =
    snapshot.restoration.requiredFields.length === 0
      ? ["required_fields"]
      : [];

  const missingFields = [
    ...new Set([
      ...snapshot.restoration.missingFields,
      ...absentRequiredFields,
      ...emptyRequiredFields,
    ]),
  ];

  if (snapshot.restoration.completeness !== "COMPLETE") {
    missingFields.push("complete_snapshot");
  }

  if (!snapshot.restoration.verified) {
    missingFields.push("verified_snapshot");
  }

  if (missingFields.length > 0) {
    return {
      verdict: "BLOCKED",
      ready: false,
      reason: "EXACT_RESTORATION_EVIDENCE_INCOMPLETE",
      missingFields: [...new Set(missingFields)],
    };
  }

  return {
    verdict: "PASS",
    ready: true,
    reason: null,
    missingFields: [],
  };
}

/**
 * Aggregates read-only provider readiness.
 *
 * Mutation support is deliberately not treated as evidence that a
 * deployment or rollback has been executed.
 */
export function assessCloudActivationPreflight(
  input: CloudActivationPreflightInput,
): CloudActivationPreflightAssessment {
  assertSafeTimestamp(input.assessedAt, "assessedAt");

  if (input.capabilities.provider !== input.provider) {
    throw new Error("Preflight provider does not match capability provider");
  }

  const checks = clonePreflightChecks(input.checks);
  const blockers: string[] = [];

  for (const capability of PREFLIGHT_REQUIRED_CAPABILITIES) {
    if (!input.capabilities.capabilities[capability]) {
      blockers.push(`UNSUPPORTED_CAPABILITY:${capability}`);
    }
  }

  for (const name of PREFLIGHT_CHECK_NAMES) {
    const check = checks[name];

    if (check.status !== "PASS") {
      blockers.push(
        check.reason
          ? `${name}:${check.status}:${check.reason}`
          : `${name}:${check.status}`,
      );
    }
  }

  if (input.capabilities.readiness !== "READY") {
    blockers.push(
      `PROVIDER_READINESS:${input.capabilities.readiness}`,
    );
  }

  const hasFailure = PREFLIGHT_CHECK_NAMES.some(
    (name) => checks[name].status === "FAIL",
  );

  const verdict = blockers.length === 0
    ? "PASS"
    : hasFailure
      ? "FAIL"
      : "BLOCKED";

  return {
    provider: input.provider,
    verdict,
    readiness: verdict === "PASS" ? "READY" : "BLOCKED",
    checks,
    blockers,
    assessedAt: input.assessedAt,
    mutationExecution: "NOT_EXECUTED",
  };
}

/**
 * Keeps provider operation evidence structurally tied to the existing
 * CloudOperationResult contract.
 */
export function createProviderOperationResult<T>(
  result: CloudOperationResult<T>,
  observedAt: number,
  requestId?: string | null,
): ProviderActivationOperationResult<T> {
  assertSafeTimestamp(observedAt, "observedAt");

  return {
    ...result,
    observedAt,
    ...(requestId === undefined ? {} : { requestId }),
  };
}

/**
 * Small runtime guard for target bindings. The authoritative validation
 * remains the existing DeploymentActivationStore validation.
 */
export function assessActivationTargetBinding(
  binding: ActivationTargetBinding,
): { valid: boolean; reason: string | null } {
  if (!binding.requested.environment.trim()) {
    return { valid: false, reason: "REQUESTED_ENVIRONMENT_MISSING" };
  }

  if (!binding.requested.targetId.trim()) {
    return { valid: false, reason: "REQUESTED_TARGET_ID_MISSING" };
  }

  if (binding.verification !== "VERIFIED") {
    return {
      valid: false,
      reason: binding.reason ?? "TARGET_NOT_VERIFIED",
    };
  }

  if (!binding.verifiedTarget) {
    return { valid: false, reason: "VERIFIED_TARGET_EVIDENCE_MISSING" };
  }

  if (binding.verifiedTarget.environment !== binding.requested.environment) {
    return { valid: false, reason: "TARGET_ENVIRONMENT_MISMATCH" };
  }

  if (binding.verifiedTarget.providerTargetId !== binding.requested.targetId) {
    return { valid: false, reason: "TARGET_IDENTITY_MISMATCH" };
  }

  return { valid: true, reason: null };
}

/**
 * Health and reconciliation results remain the existing router contracts.
 * These aliases make their use explicit at the activation boundary.
 */
export type ActivationRouterHealthEvidence = RouterHealthResult;
export type ActivationRouterReconciliationEvidence = RouterReconcileResult;
export type ActivationRouterIdentity = TrafficRouterKind;
