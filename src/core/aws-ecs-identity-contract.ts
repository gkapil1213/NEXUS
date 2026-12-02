// Phase 310: AWS ECS workload identity contract.
// This module defines the boundary between durable NEXUS release intent
// and independently observed AWS workload identity. It performs no AWS calls.

import type { ReleaseDeploymentIntent } from "./execution-store";

export type AwsEcsTargetType = "ip" | "instance";

export interface AwsEcsResolverConfig {
  region: string;
  expectedAccountId?: string | null;
  clusterArn: string;
  serviceArn: string;
  loadBalancerArn: string;
  listenerArn: string;
  ruleArn: string;
  targetGroupArn: string;
  targetPort: number;
  expectedTargetType: AwsEcsTargetType;
}

export interface AwsEcsReleaseIdentity {
  intentKey: string;
  intentKind: "DEPLOY" | "ROLLBACK";
  intentStatus: string;
  projectId: string;
  environment: string;
  releaseId: string;
  executionId: string;
  attemptId: string;
  artifactId: string;
  artifactDigest: string;
  commitSha: string;
  imageRepository: string;
  imageTag: string;
  imageId: string | null;
  imageDigest: string;
  containerName: string;
  containerPort: number;
  nexusDeploymentId: string | null;
  provider: string | null;
  providerDeploymentId: string | null;
}

export type AwsEcsIdentityIssueCode =
  | "INTENT_NOT_KNOWN_GOOD"
  | "ROLLBACK_INTENT_NOT_CANDIDATE"
  | "INTENT_FIELD_MISSING"
  | "INVALID_CONTAINER_PORT"
  | "INVALID_IMAGE_DIGEST"
  | "AWS_CONFIG_FIELD_MISSING"
  | "INVALID_TARGET_PORT"
  | "INVALID_TARGET_TYPE";

export interface AwsEcsIdentityIssue {
  code: AwsEcsIdentityIssueCode;
  field: string;
  message: string;
}

export type AwsEcsIdentityProjection =
  | { valid: true; identity: AwsEcsReleaseIdentity; issues: [] }
  | { valid: false; identity: null; issues: AwsEcsIdentityIssue[] };

export interface AwsEcsResolverInput {
  schemaVersion: 1;
  identity: AwsEcsReleaseIdentity;
  config: AwsEcsResolverConfig;
  requestedAt: number;
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function issue(
  code: AwsEcsIdentityIssueCode,
  field: string,
  message: string,
): AwsEcsIdentityIssue {
  return { code, field, message };
}

/**
 * Projects only persisted release-intent identity fields.
 * Does not infer AWS service, cluster, task, or routing identity.
 */
export function projectAwsEcsReleaseIdentity(
  intent: ReleaseDeploymentIntent,
): AwsEcsIdentityProjection {
  const issues: AwsEcsIdentityIssue[] = [];

  if (intent.status !== "KNOWN_GOOD") {
    issues.push(issue(
      "INTENT_NOT_KNOWN_GOOD",
      "status",
      "AWS candidate resolution requires a KNOWN_GOOD release intent.",
    ));
  }

  const intentKind = intent.intentKind ?? "DEPLOY";
  if (intentKind !== "DEPLOY") {
    issues.push(issue(
      "ROLLBACK_INTENT_NOT_CANDIDATE",
      "intentKind",
      "A rollback intent cannot be used as a new ECS deployment candidate.",
    ));
  }

  const required: Array<[keyof ReleaseDeploymentIntent, unknown]> = [
    ["intentKey", intent.intentKey],
    ["projectId", intent.projectId],
    ["environment", intent.environment],
    ["releaseId", intent.releaseId],
    ["executionId", intent.executionId],
    ["attemptId", intent.attemptId],
    ["artifactId", intent.artifactId],
    ["artifactDigest", intent.artifactDigest],
    ["commitSha", intent.commitSha],
    ["imageRepository", intent.imageRepository],
    ["imageTag", intent.imageTag],
    ["imageDigest", intent.imageDigest],
    ["containerName", intent.containerName],
  ];

  for (const [field, value] of required) {
    if (!nonBlank(value)) {
      issues.push(issue(
        "INTENT_FIELD_MISSING",
        String(field),
        `Required persisted release-intent field '${String(field)}' is missing.`,
      ));
    }
  }

  if (
    !Number.isSafeInteger(intent.containerPort) ||
    intent.containerPort < 1 ||
    intent.containerPort > 65535
  ) {
    issues.push(issue(
      "INVALID_CONTAINER_PORT",
      "containerPort",
      "Container port must be an integer from 1 through 65535.",
    ));
  }

  if (
    nonBlank(intent.imageDigest) &&
    !/^sha256:[a-fA-F0-9]{64}$/.test(intent.imageDigest)
  ) {
    issues.push(issue(
      "INVALID_IMAGE_DIGEST",
      "imageDigest",
      "Candidate image identity requires a SHA-256 digest; a tag is not sufficient.",
    ));
  }

  if (issues.length > 0) {
    return { valid: false, identity: null, issues };
  }

  return {
    valid: true,
    identity: {
      intentKey: intent.intentKey,
      intentKind,
      intentStatus: intent.status,
      projectId: intent.projectId!,
      environment: intent.environment,
      releaseId: intent.releaseId,
      executionId: intent.executionId,
      attemptId: intent.attemptId!,
      artifactId: intent.artifactId,
      artifactDigest: intent.artifactDigest,
      commitSha: intent.commitSha,
      imageRepository: intent.imageRepository,
      imageTag: intent.imageTag,
      imageId: intent.imageId ?? null,
      imageDigest: intent.imageDigest,
      containerName: intent.containerName,
      containerPort: intent.containerPort,
      nexusDeploymentId: intent.deploymentId ?? null,
      provider: intent.provider ?? null,
      providerDeploymentId: intent.provider === "aws" ? (intent.providerDeploymentId ?? null) : null,
    },
    issues: [],
  };
}

/**
 * Validates explicit AWS routing scope. Account identity is observed from STS;
 * expectedAccountId is an optional guard, never a replacement for STS evidence.
 */
export function validateAwsEcsResolverConfig(
  config: AwsEcsResolverConfig,
): AwsEcsIdentityIssue[] {
  const issues: AwsEcsIdentityIssue[] = [];
  const required: Array<[keyof AwsEcsResolverConfig, unknown]> = [
    ["region", config.region],
    ["clusterArn", config.clusterArn],
    ["serviceArn", config.serviceArn],
    ["loadBalancerArn", config.loadBalancerArn],
    ["listenerArn", config.listenerArn],
    ["ruleArn", config.ruleArn],
    ["targetGroupArn", config.targetGroupArn],
  ];

  for (const [field, value] of required) {
    if (!nonBlank(value)) {
      issues.push(issue(
        "AWS_CONFIG_FIELD_MISSING",
        String(field),
        `Explicit AWS resolver configuration '${String(field)}' is required.`,
      ));
    }
  }

  if (
    config.expectedAccountId != null &&
    !nonBlank(config.expectedAccountId)
  ) {
    issues.push(issue(
      "AWS_CONFIG_FIELD_MISSING",
      "expectedAccountId",
      "Expected AWS account ID must be null or a non-empty string.",
    ));
  }

  if (
    !Number.isSafeInteger(config.targetPort) ||
    config.targetPort < 1 ||
    config.targetPort > 65535
  ) {
    issues.push(issue(
      "INVALID_TARGET_PORT",
      "targetPort",
      "AWS target port must be an integer from 1 through 65535.",
    ));
  }

  if (config.expectedTargetType !== "ip" && config.expectedTargetType !== "instance") {
    issues.push(issue(
      "INVALID_TARGET_TYPE",
      "expectedTargetType",
      "Target type must be explicitly configured as 'ip' or 'instance'.",
    ));
  }

  return issues;
}

export function createAwsEcsResolverInput(
  intent: ReleaseDeploymentIntent,
  config: AwsEcsResolverConfig,
  requestedAt: number = Date.now(),
):
  | { valid: true; input: AwsEcsResolverInput; issues: [] }
  | { valid: false; input: null; issues: AwsEcsIdentityIssue[] } {
  const projection = projectAwsEcsReleaseIdentity(intent);
  const issues = [
    ...projection.issues,
    ...validateAwsEcsResolverConfig(config),
  ];

  if (!Number.isSafeInteger(requestedAt) || requestedAt < 0) {
    issues.push(issue(
      "AWS_CONFIG_FIELD_MISSING",
      "requestedAt",
      "Resolver request timestamp must be a non-negative safe integer.",
    ));
  }

  if (!projection.valid || issues.length > 0) {
    return { valid: false, input: null, issues };
  }

  return {
    valid: true,
    input: {
      schemaVersion: 1,
      identity: projection.identity,
      config: { ...config },
      requestedAt,
    },
    issues: [],
  };
}