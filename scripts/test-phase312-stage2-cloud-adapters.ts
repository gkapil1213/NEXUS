import assert from "node:assert/strict";

import {
  AwsCloudActivationAdapter,
  createCloudActivationAdapter,
} from "../src/core/cloud-activation-adapters";

import type {
  AwsCliRunner,
  AwsCommandResult,
  AwsTrafficRouterConfig,
} from "../src/core/aws-traffic-router";

import type {
  CloudActivationPreflightAssessment,
  PreflightCheckName,
  PreflightChecks,
} from "../src/core/cloud-activation-contracts";

const LOAD_BALANCER_ARN =
  "arn:aws:elasticloadbalancing:ap-south-1:111122223333:loadbalancer/app/nexus/abc123";

const LISTENER_ARN =
  "arn:aws:elasticloadbalancing:ap-south-1:111122223333:listener/app/nexus/abc123/def456";

const TARGET_GROUP_ARN =
  "arn:aws:elasticloadbalancing:ap-south-1:111122223333:targetgroup/nexus-blue/abc123";

const config: AwsTrafficRouterConfig = {
  region: "ap-south-1",
  loadBalancerArn: LOAD_BALANCER_ARN,
  listenerArn: LISTENER_ARN,
  ruleArn: null,
  targetGroupArn: TARGET_GROUP_ARN,
  targetPort: 3000,
};

function success(stdout: string): AwsCommandResult {
  return {
    ok: true,
    exitCode: 0,
    stdout,
    stderr: "",
    reason: null,
  };
}

function failure(reason: string): AwsCommandResult {
  return {
    ok: false,
    exitCode: 1,
    stdout: "",
    stderr: reason,
    reason,
  };
}

class FakeAwsCliRunner implements AwsCliRunner {
  readonly calls: string[][] = [];

  identityResponse = success(JSON.stringify({
    Account: "111122223333",
    Arn: "arn:aws:iam::111122223333:user/nexus-test",
    UserId: "AIDATESTUSER",
  }));

  malformedIdentity = false;
  failTargetGroupLookup = false;
  failHealthLookup = false;

  async run(args: string[]): Promise<AwsCommandResult> {
    this.calls.push([...args]);

    const command = args.join(" ");

    if (command === "sts get-caller-identity") {
      return this.malformedIdentity
        ? success("{malformed")
        : this.identityResponse;
    }

    if (command.startsWith("elbv2 describe-load-balancers")) {
      return success(JSON.stringify({
        LoadBalancers: [
          { LoadBalancerArn: LOAD_BALANCER_ARN },
        ],
      }));
    }

    if (command.startsWith("elbv2 describe-listeners")) {
      return success(JSON.stringify({
        Listeners: [
          {
            ListenerArn: LISTENER_ARN,
            DefaultActions: [
              {
                Type: "forward",
                TargetGroupArn: TARGET_GROUP_ARN,
              },
            ],
          },
        ],
      }));
    }

    if (command.startsWith("elbv2 describe-target-groups")) {
      if (this.failTargetGroupLookup) {
        return failure("ACCESS_DENIED");
      }

      return success(JSON.stringify({
        TargetGroups: [
          { TargetGroupArn: TARGET_GROUP_ARN },
        ],
      }));
    }

    if (command.startsWith("elbv2 describe-target-health")) {
      if (this.failHealthLookup) {
        return failure("HEALTH_LOOKUP_FAILED");
      }

      return success(JSON.stringify({
        TargetHealthDescriptions: [
          {
            TargetHealth: {
              State: "healthy",
            },
          },
        ],
      }));
    }

    return failure(`UNEXPECTED_COMMAND:${command}`);
  }
}

const checks: PreflightChecks = {
  IDENTITY: { status: "PASS", reason: null },
  DISCOVERY: { status: "PASS", reason: null },
  TARGET_RESOLUTION: { status: "PASS", reason: null },
  ROUTING_INSPECTION: { status: "PASS", reason: null },
  HEALTH_CHECK: { status: "PASS", reason: null },
  SNAPSHOT_CAPTURE: { status: "PASS", reason: null },
  EXACT_RESTORATION: { status: "PASS", reason: null },
};

const checkNames: PreflightCheckName[] = [
  "IDENTITY",
  "DISCOVERY",
  "TARGET_RESOLUTION",
  "ROUTING_INSPECTION",
  "HEALTH_CHECK",
  "SNAPSHOT_CAPTURE",
  "EXACT_RESTORATION",
];

function assertNoMutationCommands(runner: FakeAwsCliRunner): void {
  const forbidden = [
    "modify-rule",
    "modify-listener",
    "create-rule",
    "delete-rule",
    "register-targets",
    "deregister-targets",
    "create-load-balancer",
    "delete-load-balancer",
    "create-target-group",
    "delete-target-group",
  ];

  for (const call of runner.calls) {
    for (const argument of call) {
      assert.equal(
        forbidden.includes(argument),
        false,
        `Mutation command was invoked: ${call.join(" ")}`,
      );
    }
  }
}

async function main(): Promise<void> {
  let assertions = 0;

  function check(condition: unknown, message: string): void {
    assert.ok(condition, message);
    assertions += 1;
  }

  // 1. AWS identity is derived from the actual STS response.
  const runner = new FakeAwsCliRunner();
  const adapter = new AwsCloudActivationAdapter({
    config,
    cli: runner,
  });

  const identity = await adapter.inspectIdentity();

  check(identity.status === "PASS", "AWS identity should pass");
  check(identity.identity?.account_id === "111122223333", "AWS account must match STS");
  check(identity.identity?.region === "ap-south-1", "AWS region must be reported");
  check(identity.identity?.arn?.includes("nexus-test"), "AWS ARN must come from STS");

  // 2. Malformed identity response must fail closed.
  const malformedRunner = new FakeAwsCliRunner();
  malformedRunner.malformedIdentity = true;

  const malformedAdapter = new AwsCloudActivationAdapter({
    config,
    cli: malformedRunner,
  });

  const malformedIdentity = await malformedAdapter.inspectIdentity();

  check(malformedIdentity.status === "FAIL", "Malformed STS identity must fail");
  check(malformedIdentity.identity === null, "Malformed STS identity must not be fabricated");

  // 3. AWS routing discovery must preserve observed weighted state.
  const routing = await adapter.inspectRouting("production");

  check(routing.result.status === "PASS", "AWS routing discovery should pass");
  check(routing.snapshot !== null, "AWS provider-neutral snapshot should exist");
  check(
    routing.snapshot?.activeTarget?.providerTargetId === TARGET_GROUP_ARN,
    "Snapshot active target must match observed target group",
  );
  check(
    routing.snapshot?.providerState &&
      typeof routing.snapshot.providerState === "object",
    "Snapshot must contain provider state",
  );
  check(
    routing.snapshot?.restoration.verified === false,
    "Discovery must not claim restoration verification",
  );

  // 4. Exact restoration must remain blocked without independent verification.
  const capabilities = await adapter.inspectCapabilities();

  check(
    capabilities.capabilities.exactRestoration === false,
    "Exact restoration must remain unsupported in Stage 2",
  );
  check(
    capabilities.capabilities.routingMutation === false,
    "Stage 2 adapter must not expose routing mutation capability",
  );
  check(
    capabilities.capabilities.rollbackExecution === false,
    "Stage 2 adapter must not expose rollback execution capability",
  );

  // 5. Existing router can verify resource existence and health, but not
  // environment/release ownership. The binding must remain UNVERIFIED.
  const target = await adapter.verifyTarget({
    environment: "production",
    targetId: TARGET_GROUP_ARN,
    releaseId: "release-312-test",
    deploymentId: "deployment-312-test",
    commitSha: null,
    imageDigest: null,
  });

  check(target.result.status === "PASS", "AWS resource and health inspection should pass");
  check(target.binding !== null, "Target assessment should be returned");
  check(
    target.binding?.verification === "UNVERIFIED",
    "Target must remain UNVERIFIED without environment/release ownership evidence",
  );
  check(
    target.binding?.verifiedTarget?.providerTargetId === TARGET_GROUP_ARN,
    "Observed target identifier must match requested target",
  );

  // 6. Health result is based on the injected provider response.
  const health = await adapter.inspectHealth(TARGET_GROUP_ARN);

  check(health.status === "PASS", "Healthy target group should pass");
  check(
    health.evidence?.verdict === "HEALTHY",
    "Health evidence must report the provider-observed verdict",
  );

  // 7. Failed provider lookup must not be reported as success.
  const failedRunner = new FakeAwsCliRunner();
  failedRunner.failTargetGroupLookup = true;

  const failedAdapter = new AwsCloudActivationAdapter({
    config,
    cli: failedRunner,
  });

  const failedTarget = await failedAdapter.verifyTarget({
    environment: "production",
    targetId: TARGET_GROUP_ARN,
    releaseId: null,
    deploymentId: null,
    commitSha: null,
    imageDigest: null,
  });

  check(
    failedTarget.result.status === "BLOCKED",
    "Failed target-group lookup must be blocked",
  );
  check(
    failedTarget.binding?.verification === "REJECTED",
    "Failed target-group lookup must not produce a verified target",
  );

  // 8. Azure and GCP must remain honestly blocked.
  const azure = createCloudActivationAdapter("azure");
  const gcp = createCloudActivationAdapter("gcp");

  const azureIdentity = await azure.inspectIdentity();
  const gcpIdentity = await gcp.inspectIdentity();

  check(azureIdentity.status === "BLOCKED", "Azure identity must be blocked");
  check(gcpIdentity.status === "BLOCKED", "GCP identity must be blocked");

  const azureRouting = await azure.inspectRouting("production");
  const gcpRouting = await gcp.inspectRouting("production");

  check(azureRouting.result.status === "BLOCKED", "Azure routing must be blocked");
  check(gcpRouting.result.status === "BLOCKED", "GCP routing must be blocked");
  check(azureRouting.snapshot === null, "Azure must not fabricate a snapshot");
  check(gcpRouting.snapshot === null, "GCP must not fabricate a snapshot");

  // 9. Preflight must not pass merely because supplied checks claim PASS:
  // the adapter does not claim exact-restoration capability.
  const preflight = await adapter.assessPreflight(checks, Date.now());

  check(
    preflight.verdict === "BLOCKED",
    "AWS preflight must remain blocked without exact restoration capability",
  );
  check(
    preflight.mutationExecution === "NOT_EXECUTED",
    "Preflight must explicitly report no mutation execution",
  );

  // 10. Azure/GCP preflight must remain blocked.
  const azurePreflight = await azure.assessPreflight(checks);
  const gcpPreflight = await gcp.assessPreflight(checks);

  check(azurePreflight.verdict === "BLOCKED", "Azure preflight must be blocked");
  check(gcpPreflight.verdict === "BLOCKED", "GCP preflight must be blocked");

  // PHASE312_DIRECT_MUTATION_GUARD_TEST
  // Directly exercise the private guard through a test-only structural cast.
  const guardTestRunner = new FakeAwsCliRunner();

  const guardTestAdapter = new AwsCloudActivationAdapter({
    config,
    cli: guardTestRunner,
  });

  const guardUnderTest = guardTestAdapter as unknown as {
    runReadOnly(
      args: string[],
      timeoutMs?: number,
    ): Promise<AwsCommandResult>;
  };

  const blockedMutation = await guardUnderTest.runReadOnly([
    "elbv2",
    "modify-rule",
    "--rule-arn",
    "test-rule-arn",
  ]);

  check(
    blockedMutation.ok === false,
    "Direct mutation attempt must be rejected",
  );

  check(
    blockedMutation.reason === "PHASE312_NON_READ_ONLY_COMMAND_BLOCKED",
    "Mutation rejection must return the explicit security reason",
  );

  check(
    guardTestRunner.calls.length === 0,
    "Rejected mutation must never reach the underlying AWS CLI runner",
  );
  // 11. The adapter must never issue a mutation command.
  assertNoMutationCommands(runner);
  assertNoMutationCommands(malformedRunner);
  assertNoMutationCommands(failedRunner);

  assertions += 3;

  // 12. Missing AWS runner must fail closed at construction.
  let missingRunnerRejected = false;

  try {
    createCloudActivationAdapter("aws");
  } catch {
    missingRunnerRejected = true;
  }

  check(
    missingRunnerRejected,
    "AWS adapter factory must require an injected CLI runner",
  );

  // 13. All preflight check names must be represented in the test fixture.
  check(
    checkNames.every((name) => checks[name].status === "PASS"),
    "Preflight fixture must cover all required checks",
  );

  console.log("Phase 312 Stage 2 cloud adapters: PASS");
  console.log(`Assertions: ${assertions}; failures: 0`);
}

main().catch((error: unknown) => {
  console.error("Phase 312 Stage 2 cloud adapters: FAIL");
  console.error(error);
  process.exitCode = 1;
});