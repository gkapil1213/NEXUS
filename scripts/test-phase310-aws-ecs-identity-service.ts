import type { ReleaseDeploymentIntent } from "../src/core/execution-store";
import type { AwsEcsResolution, AwsEcsResolverInput } from "../src/core/aws-ecs-identity-resolver";
import { AwsEcsIdentityService } from "../src/core/aws-ecs-identity-service";

let passed = 0;
let failed = 0;

function check(condition: unknown, label: string): void {
  if (condition) {
    passed++;
    console.log(`PASS: ${label}`);
  } else {
    failed++;
    console.error(`FAIL: ${label}`);
  }
}

const validIntent: ReleaseDeploymentIntent = {
  intentKey: "intent-phase310-aws-ecs-001",
  releaseId: "release-310",
  executionId: "execution-310",
  attemptId: "attempt-310",
  artifactId: "artifact-310",
  artifactDigest: "sha256:" + "a".repeat(64),
  commitSha: "b".repeat(40),
  environment: "production",
  projectId: "nexus",
  imageRepository: "nexus/application",
  imageTag: "release-310",
  imageId: null,
  imageDigest: "sha256:" + "c".repeat(64),
  containerName: "nexus",
  containerPort: 3000,
  provider: "aws",
  providerStatus: "SUCCEEDED",
  providerDeploymentId: "ecs-deployment-310",
  intentKind: "DEPLOY",
  status: "KNOWN_GOOD",
  deploymentId: "nexus-deployment-310",
  failureReason: null,
  recoveryReason: null,
  leasedBy: null,
  leaseExpiresAt: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const validEnvironment: Record<string, string | undefined> = {
  NEXUS_AWS_REGION: "ap-south-1",
  NEXUS_AWS_ECS_CLUSTER_ARN: "arn:aws:ecs:ap-south-1:123456789012:cluster/nexus",
  NEXUS_AWS_ECS_SERVICE_ARN: "arn:aws:ecs:ap-south-1:123456789012:service/nexus/nexus",
  NEXUS_AWS_LOAD_BALANCER_ARN: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:loadbalancer/app/nexus/1234567890abcdef",
  NEXUS_AWS_LISTENER_ARN: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener/app/nexus/1234567890abcdef/abcdef0123456789",
  NEXUS_AWS_RULE_ARN: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener-rule/app/nexus/1234567890abcdef/abcdef0123456789/abcdef0123456789",
  NEXUS_AWS_TARGET_GROUP_ARN: "arn:aws:elasticloadbalancing:ap-south-1:123456789012:targetgroup/nexus/1234567890abcdef",
  NEXUS_AWS_TARGET_PORT: "3000",
  NEXUS_AWS_TARGET_TYPE: "ip",
  NEXUS_AWS_EXPECTED_ACCOUNT_ID: "123456789012",
};

const verifiedResult: AwsEcsResolution = {
  status: "VERIFIED",
  reason: "FIXTURE_VERIFIED",
  observedAt: 1_700_000_000_000,
  providerDeploymentId: "ecs-deployment-310",
  evidence: { fixture: true },
};

function makeService(options: {
  intent?: ReleaseDeploymentIntent | undefined;
  lookupError?: boolean;
  resolverError?: boolean;
  environment?: Record<string, string | undefined>;
  environmentError?: boolean;
} = {}) {
  let lookupCalls = 0;
  let resolverCalls = 0;
  let capturedInput: AwsEcsResolverInput | undefined;

  const service = new AwsEcsIdentityService(
    {
      getAuthoritative: async (_key: string) => {
        lookupCalls++;
        if (options.lookupError) throw new Error("fixture lookup failure");
        return options.intent;
      },
    },
    {
      resolve: async (input: AwsEcsResolverInput) => {
        resolverCalls++;
        capturedInput = input;
        if (options.resolverError) throw new Error("fixture resolver failure");
        return verifiedResult;
      },
    },
    () => {
      if (options.environmentError) throw new Error("fixture environment failure");
      return options.environment ?? validEnvironment;
    },
  );

  return {
    service,
    get lookupCalls() { return lookupCalls; },
    get resolverCalls() { return resolverCalls; },
    get capturedInput() { return capturedInput; },
  };
}

async function main(): Promise<void> {
  {
    const f = makeService({ intent: validIntent });
    const result = await f.service.resolve("  ");
    check(result.status === "BLOCKED" && result.reason === "INVALID_INTENT_KEY", "blank intent key is blocked");
    check(f.lookupCalls === 0 && f.resolverCalls === 0, "blank key performs no lookup or resolver call");
  }

  {
    const f = makeService();
    const result = await f.service.resolve("missing-intent");
    check(result.status === "BLOCKED" && result.reason === "RELEASE_INTENT_NOT_FOUND", "missing authoritative intent is blocked");
    check(f.resolverCalls === 0, "missing intent never invokes resolver");
  }

  {
    const f = makeService({ intent: validIntent, lookupError: true });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AUTHORITATIVE_INTENT_LOOKUP_FAILED", "authoritative lookup exception is blocked");
    check(f.resolverCalls === 0, "lookup exception never invokes resolver");
  }

  {
    const f = makeService({ intent: validIntent, environment: {} });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_CONFIGURATION_MISSING", "missing AWS configuration is blocked");
    check(f.resolverCalls === 0, "missing configuration never invokes resolver");
  }

  {
    const f = makeService({ intent: validIntent, environmentError: true });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_CONFIGURATION_UNAVAILABLE", "environment read exception is blocked");
    check(f.resolverCalls === 0, "environment exception never invokes resolver");
  }

  {
    const f = makeService({
      intent: validIntent,
      environment: { ...validEnvironment, NEXUS_AWS_TARGET_TYPE: "instance" },
    });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_TARGET_TYPE_UNSUPPORTED", "instance target type is explicitly blocked");
    check(f.resolverCalls === 0, "unsupported target type never invokes resolver");
  }

  {
    const f = makeService({
      intent: validIntent,
      environment: { ...validEnvironment, NEXUS_AWS_TARGET_PORT: "70000" },
    });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_CONFIGURATION_MISSING", "out-of-range target port is rejected as incomplete configuration");
    check(f.resolverCalls === 0, "invalid target port never invokes resolver");
  }

  {
    const f = makeService({
      intent: { ...validIntent, status: "DEPLOYING" },
    });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_INPUT_INVALID", "non-KNOWN_GOOD intent is blocked");
    check(f.resolverCalls === 0, "non-KNOWN_GOOD intent never invokes resolver");
  }

  {
    const f = makeService({
      intent: { ...validIntent, intentKind: "ROLLBACK" },
    });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_INPUT_INVALID", "rollback intent is not accepted as a deployment candidate");
    check(f.resolverCalls === 0, "rollback intent never invokes resolver");
  }

  {
    const f = makeService({
      intent: { ...validIntent, imageDigest: "latest" },
    });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_INPUT_INVALID", "tag-only image identity is rejected");
    check(f.resolverCalls === 0, "invalid image digest never invokes resolver");
  }

  {
    const f = makeService({ intent: validIntent });
    const result = await f.service.resolve(`  ${validIntent.intentKey}  `);
    check(result.status === "VERIFIED" && result.providerDeploymentId === "ecs-deployment-310", "valid known-good intent delegates and returns resolver result");
    check(f.lookupCalls === 1 && f.resolverCalls === 1, "valid request performs exactly one lookup and resolver call");
    check(f.capturedInput?.identity.intentKey === validIntent.intentKey, "resolver receives authoritative intent identity");
    check(f.capturedInput?.identity.nexusDeploymentId === "nexus-deployment-310", "resolver receives persisted Nexus deployment ID");
    check(f.capturedInput?.identity.provider === "aws", "resolver receives persisted AWS provider identity");
    check(f.capturedInput?.config.expectedTargetType === "ip", "resolver receives explicit IP target configuration");
  }

  {
    const f = makeService({ intent: validIntent, resolverError: true });
    const result = await f.service.resolve(validIntent.intentKey);
    check(result.status === "BLOCKED" && result.reason === "AWS_ECS_RESOLVER_EXCEPTION", "resolver exception is converted to blocked result");
    check(f.resolverCalls === 1, "resolver exception is observed after one resolver invocation");
  }

  console.log(`\nPHASE310 AWS ECS IDENTITY SERVICE: PASS=${passed} FAIL=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error("UNEXPECTED TEST FAILURE:", error);
  process.exitCode = 1;
});