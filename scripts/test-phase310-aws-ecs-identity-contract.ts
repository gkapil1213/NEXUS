import type { ReleaseDeploymentIntent } from "../src/core/execution-store";
import {
  projectAwsEcsReleaseIdentity,
  validateAwsEcsResolverConfig,
  createAwsEcsResolverInput,
} from "../src/core/aws-ecs-identity-contract";

let passed = 0;

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error("ASSERTION_FAILED: " + message);
  passed++;
  console.log("PASS: " + message);
}

const validIntent = {
  intentKey: "PH310_ECS_IDENTITY_INTENT",
  releaseId: "release-310",
  executionId: "execution-310",
  attemptId: "attempt-310",
  artifactId: "artifact-310",
  artifactDigest: "sha256:" + "a".repeat(64),
  commitSha: "b".repeat(40),
  environment: "production",
  projectId: "project-310",
  imageRepository: "nexus/service",
  imageTag: "release-310",
  imageId: "sha256:" + "c".repeat(64),
  imageDigest: "sha256:" + "d".repeat(64),
  containerName: "nexus-service",
  containerPort: 8080,
  intentKind: "DEPLOY",
  status: "KNOWN_GOOD",
  deploymentId: "nexus-deployment-310",
  provider: "canonical-deployment-orchestrator",
  providerStatus: "KNOWN_GOOD",
  providerDeploymentId: "nexus-deployment-310",
  failureReason: null,
  recoveryReason: null,
  leasedBy: null,
  leaseExpiresAt: null,
  createdAt: 1000,
  updatedAt: 2000,
} as ReleaseDeploymentIntent;

const validConfig = {
  region: "ap-south-1",
  expectedAccountId: "123456789012",
  clusterArn: "arn:aws:ecs:ap-south-1:123456789012:cluster/nexus",
  serviceArn: "arn:aws:ecs:ap-south-1:123456789012:service/nexus/service",
  loadBalancerArn: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:loadbalancer/app/nexus/abc",
  listenerArn: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener/app/nexus/abc/def",
  ruleArn: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener-rule/app/nexus/abc/def/ghi",
  targetGroupArn: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:targetgroup/nexus/abc",
  targetPort: 8080,
  expectedTargetType: "ip",
};

function main(): void {
  const canonical = projectAwsEcsReleaseIdentity(validIntent);
  check(canonical.valid, "Complete KNOWN_GOOD deploy intent projects successfully.");
  if (!canonical.valid) throw new Error("Unexpected invalid canonical projection");
  check(canonical.identity.nexusDeploymentId === "nexus-deployment-310", "NEXUS deployment correlation remains available.");
  check(canonical.identity.provider === "canonical-deployment-orchestrator", "Canonical provider identity remains explicit.");
  check(canonical.identity.providerDeploymentId === null, "Canonical internal deployment ID is never projected as AWS provider ID.");

  const docker = projectAwsEcsReleaseIdentity({
    ...validIntent,
    provider: "docker",
    providerDeploymentId: "docker-container-123",
  } as ReleaseDeploymentIntent);
  check(docker.valid && docker.identity.providerDeploymentId === null, "Docker provider deployment ID is excluded from AWS identity.");

  const aws = projectAwsEcsReleaseIdentity({
    ...validIntent,
    provider: "aws",
    providerDeploymentId: "ecs-deployment-123",
  } as ReleaseDeploymentIntent);
  check(aws.valid && aws.identity.providerDeploymentId === "ecs-deployment-123", "AWS provider deployment ID is retained for AWS provider intents.");

  const awsWithoutId = projectAwsEcsReleaseIdentity({
    ...validIntent,
    provider: "aws",
    providerDeploymentId: null,
  } as ReleaseDeploymentIntent);
  check(awsWithoutId.valid && awsWithoutId.identity.providerDeploymentId === null, "Missing AWS provider deployment ID remains null.");

  const failedIntent = projectAwsEcsReleaseIdentity({
    ...validIntent,
    status: "FAILED",
  } as ReleaseDeploymentIntent);
  check(!failedIntent.valid && failedIntent.issues.some(x => x.code === "INTENT_NOT_KNOWN_GOOD"), "Non-KNOWN_GOOD intent is rejected.");

  const rollbackIntent = projectAwsEcsReleaseIdentity({
    ...validIntent,
    intentKind: "ROLLBACK",
  } as ReleaseDeploymentIntent);
  check(!rollbackIntent.valid && rollbackIntent.issues.some(x => x.code === "ROLLBACK_INTENT_NOT_CANDIDATE"), "Rollback intent is rejected as a new ECS candidate.");

  const invalidDigest = projectAwsEcsReleaseIdentity({
    ...validIntent,
    imageDigest: "latest",
  } as ReleaseDeploymentIntent);
  check(!invalidDigest.valid && invalidDigest.issues.some(x => x.code === "INVALID_IMAGE_DIGEST"), "Mutable image tag cannot substitute for SHA-256 image digest.");

  const invalidPort = projectAwsEcsReleaseIdentity({
    ...validIntent,
    containerPort: 70000,
  } as ReleaseDeploymentIntent);
  check(!invalidPort.valid && invalidPort.issues.some(x => x.code === "INVALID_CONTAINER_PORT"), "Out-of-range container port is rejected.");

  check(validateAwsEcsResolverConfig(validConfig).length === 0, "Complete explicit AWS resolver configuration is accepted.");

  const missingRegion = validateAwsEcsResolverConfig({
    ...validConfig,
    region: " ",
  });
  check(missingRegion.some(x => x.code === "AWS_CONFIG_FIELD_MISSING" && x.field === "region"), "Missing AWS region is rejected.");

  const invalidTargetPort = validateAwsEcsResolverConfig({
    ...validConfig,
    targetPort: 0,
  });
  check(invalidTargetPort.some(x => x.code === "INVALID_TARGET_PORT"), "Invalid target-group port is rejected.");

  const invalidTargetType = validateAwsEcsResolverConfig({
    ...validConfig,
    expectedTargetType: "lambda",
  } as any);
  check(invalidTargetType.some(x => x.code === "INVALID_TARGET_TYPE"), "Unsupported target type is rejected.");

  const resolverInput = createAwsEcsResolverInput(validIntent, validConfig, 123456789);
  check(resolverInput.valid, "Valid release identity and AWS config create resolver input.");
  if (!resolverInput.valid) throw new Error("Unexpected invalid resolver input");
  check(resolverInput.input.schemaVersion === 1 && resolverInput.input.requestedAt === 123456789, "Resolver input schema version and requested timestamp are preserved.");
  check(resolverInput.input.identity.providerDeploymentId === null, "Resolver input preserves the canonical-provider identity boundary.");

  const invalidTimestamp = createAwsEcsResolverInput(validIntent, validConfig, -1);
  check(!invalidTimestamp.valid && invalidTimestamp.issues.some(x => x.field === "requestedAt"), "Negative resolver timestamp is rejected.");

  console.log(`PHASE310_AWS_ECS_IDENTITY_CONTRACT_TESTS: ${passed} PASS, 0 FAIL`);
}

main();