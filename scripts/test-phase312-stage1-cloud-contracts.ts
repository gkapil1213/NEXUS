
import {
  assessActivationTargetBinding,
  assessCloudActivationPreflight,
  assessExactRestorationReadiness,
  cloneJsonValue,
  createProviderNeutralRoutingSnapshot,
  createProviderOperationResult,
  type PreflightChecks,
  type ProviderRoutingCapabilities,
} from "../src/core/cloud-activation-contracts";

import type { RouterTargetBinding } from "../src/core/traffic-router";

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log("  PASS: " + label);
  } else {
    failed++;
    console.log("  FAIL: " + label + (detail ? " -- " + detail : ""));
  }
}

function section(name: string): void {
  console.log("\n--- " + name + " ---");
}

function expectThrow(
  label: string,
  fn: () => unknown,
  expected: string,
): void {
  let threw = false;
  let message = "";

  try {
    fn();
  } catch (error) {
    threw = true;
    message = String((error as Error)?.message ?? error);
  }

  check(label, threw && message.includes(expected), `got: ${message}`);
}

function makeTarget(): RouterTargetBinding {
  return {
    environment: "production",
    provider: "load-balancer",
    providerTargetId: "arn:aws:elasticloadbalancing:region:account:targetgroup/app/123",
    endpoint: null,
    releaseId: "release-1",
    deploymentId: "deployment-1",
    commitSha: "abc123",
    imageRepository: "nexus",
    imageTag: "release-1",
    imageId: null,
    imageDigest: "sha256:123",
    containerId: null,
    containerName: null,
    containerPort: null,
    observedAt: 1000,
  };
}

function makeChecks(status: "PASS" | "BLOCKED" | "FAIL" = "PASS"): PreflightChecks {
  const names = [
    "IDENTITY",
    "DISCOVERY",
    "TARGET_RESOLUTION",
    "ROUTING_INSPECTION",
    "HEALTH_CHECK",
    "SNAPSHOT_CAPTURE",
    "EXACT_RESTORATION",
  ] as const;

  const checks = {} as PreflightChecks;

  for (const name of names) {
    checks[name] = {
      status,
      reason: status === "PASS" ? null : "TEST_BLOCKER",
    };
  }

  return checks;
}

function makeCapabilities(): ProviderRoutingCapabilities {
  return {
    identity: true,
    discovery: true,
    targetResolution: true,
    routingInspection: true,
    routingMutation: true,
    healthCheck: true,
    snapshotCapture: true,
    exactRestoration: true,
    rollbackExecution: true,
  };
}

async function main(): Promise<void> {
  section("Provider identity and operation result");

  const operation = createProviderOperationResult(
    {
      status: "PASS",
      operation: "identity",
      provider: "aws",
      evidence: { account: "test-account" },
    },
    1000,
    "request-1",
  );

  check("operation result preserves PASS", operation.status === "PASS");
  check("operation result preserves provider", operation.provider === "aws");
  check("operation result adds observation time", operation.observedAt === 1000);
  check("operation result adds request ID", operation.requestId === "request-1");

  expectThrow(
    "negative operation timestamp rejected",
    () => createProviderOperationResult(
      { status: "BLOCKED", operation: "identity", provider: "aws" },
      -1,
    ),
    "observedAt",
  );

  section("Requested and verified target separation");

  const requested = {
    environment: "production",
    targetId: "target-1",
    releaseId: "release-1",
    deploymentId: "deployment-1",
    commitSha: "abc123",
    imageDigest: "sha256:123",
  };

  const validBinding = {
    provider: "aws" as const,
    requested,
    verifiedTarget: {
      ...makeTarget(),
      providerTargetId: "target-1",
    },
    verification: "VERIFIED" as const,
    reason: null,
    observedAt: 1000,
  };

  check(
    "matching verified target accepted",
    assessActivationTargetBinding(validBinding).valid,
  );

  check(
    "unverified requested target rejected",
    !assessActivationTargetBinding({
      ...validBinding,
      verification: "UNVERIFIED",
      verifiedTarget: null,
    }).valid,
  );

  check(
    "requested/verified target mismatch rejected",
    assessActivationTargetBinding({
      ...validBinding,
      verifiedTarget: {
        ...validBinding.verifiedTarget,
        providerTargetId: "different-target",
      },
    }).reason === "TARGET_IDENTITY_MISMATCH",
  );

  check(
    "environment mismatch rejected",
    assessActivationTargetBinding({
      ...validBinding,
      verifiedTarget: {
        ...validBinding.verifiedTarget,
        environment: "staging",
      },
    }).reason === "TARGET_ENVIRONMENT_MISMATCH",
  );

  section("Provider-neutral snapshot");

  const providerState = {
    loadBalancerArn: "lb-1",
    listenerArn: "listener-1",
    ruleArn: "rule-1",
    forwardMode: "rule",
    targetGroupArn: "tg-1",
    weightedTargets: [
      { arn: "tg-1", weight: 80 },
      { arn: "tg-2", weight: 20 },
    ],
    stickiness: {
      enabled: true,
      durationSeconds: 120,
    },
  };

  const activeTargetInput = makeTarget();

  const snapshot = createProviderNeutralRoutingSnapshot({
    provider: "aws",
    routerKind: "load-balancer",
    capturedAt: 1000,
    activeTarget: activeTargetInput,
    providerState,
    restoration: {
      completeness: "COMPLETE",
      requiredFields: [
        "loadBalancerArn",
        "listenerArn",
        "forwardMode",
        "weightedTargets",
        "stickiness",
      ],
      missingFields: [],
      verified: true,
    },
  });

  check("snapshot schema version is 1", snapshot.schemaVersion === 1);
  check("snapshot provider remains AWS", snapshot.provider === "aws");
  check("snapshot router kind remains load-balancer", snapshot.routerKind === "load-balancer");
  check("snapshot captures weighted targets", Array.isArray(
    (snapshot.providerState as Record<string, unknown>).weightedTargets,
  ));
  check("snapshot preserves target binding", snapshot.activeTarget?.providerTargetId === makeTarget().providerTargetId);

  activeTargetInput.environment = "staging";
  check(
    "snapshot isolates active target from caller mutation",
    snapshot.activeTarget?.environment === "production",
  );

  (providerState.weightedTargets[0] as { weight: number }).weight = 1;

  const clonedTargets = (snapshot.providerState as {
    weightedTargets: Array<{ weight: number }>;
  }).weightedTargets;

  check("snapshot isolates provider state from caller mutation", clonedTargets[0].weight === 80);

  expectThrow(
    "invalid snapshot timestamp rejected",
    () => createProviderNeutralRoutingSnapshot({
      provider: "aws",
      routerKind: "load-balancer",
      capturedAt: -1,
      activeTarget: null,
      providerState: {},
      restoration: {
        completeness: "UNKNOWN",
        requiredFields: [],
        missingFields: [],
        verified: false,
      },
    }),
    "capturedAt",
  );

  expectThrow(
    "router-kind mismatch rejected",
    () => createProviderNeutralRoutingSnapshot({
      provider: "aws",
      routerKind: "load-balancer",
      capturedAt: 1000,
      activeTarget: {
        ...makeTarget(),
        provider: "service-mesh",
      },
      providerState: {},
      restoration: {
        completeness: "UNKNOWN",
        requiredFields: [],
        missingFields: [],
        verified: false,
      },
    }),
    "router kind",
  );

  section("Snapshot payload isolation");

  const original = { nested: { value: 1 }, list: [1, 2, 3] };
  const cloned = cloneJsonValue(original) as typeof original;

  original.nested.value = 99;
  original.list[0] = 99;

  check("nested object cloned", cloned.nested.value === 1);
  check("array cloned", cloned.list[0] === 1);

  const circular: Record<string, unknown> = {};
  circular.self = circular;

  expectThrow(
    "cyclic payload rejected",
    () => cloneJsonValue(circular),
    "cycle",
  );

  expectThrow(
    "undefined payload rejected",
    () => cloneJsonValue({ value: undefined }),
    "unsupported value",
  );

  expectThrow(
    "non-finite number rejected",
    () => cloneJsonValue({ value: Number.NaN }),
    "non-finite",
  );

  expectThrow(
    "Date object rejected",
    () => cloneJsonValue({ value: new Date() }),
    "non-plain",
  );

  expectThrow(
    "symbol property rejected",
    () => {
      const value = { a: 1 };
      Object.defineProperty(value, Symbol("hidden"), { value: 2 });
      return cloneJsonValue(value);
    },
    "symbol",
  );

  expectThrow(
    "getter property rejected without invoking getter",
    () => {
      let invoked = false;
      const value = Object.defineProperty({}, "danger", {
        enumerable: true,
        get() {
          invoked = true;
          return "unexpected";
        },
      });

      cloneJsonValue(value);

      if (invoked) throw new Error("getter was invoked");
    },
    "accessor",
  );

  section("Exact restoration readiness");

  check(
    "complete verified snapshot permits restoration readiness",
    assessExactRestorationReadiness(snapshot).ready,
  );
  const missingRequiredFieldSnapshot = createProviderNeutralRoutingSnapshot({
    provider: "aws",
    routerKind: "load-balancer",
    capturedAt: 1000,
    activeTarget: null,
    providerState: { targetGroupArn: "tg-1" },
    restoration: {
      completeness: "COMPLETE",
      requiredFields: ["weightedTargets", "stickiness"],
      missingFields: [],
      verified: true,
    },
  });

  check(
    "constructor detects absent required provider-state fields",
    missingRequiredFieldSnapshot.restoration.missingFields.includes("weightedTargets") &&
      missingRequiredFieldSnapshot.restoration.missingFields.includes("stickiness"),
  );
  check(
    "constructor downgrades falsely complete snapshot",
    missingRequiredFieldSnapshot.restoration.completeness === "INCOMPLETE",
  );
  check(
    "constructor removes verified flag when required fields are absent",
    !missingRequiredFieldSnapshot.restoration.verified,
  );
  check(
    "constructor blocks exact restoration for absent required fields",
    !assessExactRestorationReadiness(missingRequiredFieldSnapshot).ready,
  );

  const nullRequiredFieldSnapshot = createProviderNeutralRoutingSnapshot({
    provider: "aws",
    routerKind: "load-balancer",
    capturedAt: 1000,
    activeTarget: null,
    providerState: {
      weightedTargets: [{ arn: "tg-1", weight: 100 }],
      stickiness: null,
    },
    restoration: {
      completeness: "COMPLETE",
      requiredFields: ["weightedTargets", "stickiness"],
      missingFields: [],
      verified: true,
    },
  });

  check(
    "constructor preserves explicitly captured null provider-state field",
    !nullRequiredFieldSnapshot.restoration.missingFields.includes("stickiness"),
  );
  check(
    "constructor accepts complete verified snapshot with explicit null state",
    nullRequiredFieldSnapshot.restoration.completeness === "COMPLETE" &&
      nullRequiredFieldSnapshot.restoration.verified,
  );
  check(
    "assessor accepts explicitly captured null provider-state field",
    assessExactRestorationReadiness(nullRequiredFieldSnapshot).ready,
  );

  const emptyRequirementsSnapshot = createProviderNeutralRoutingSnapshot({
    provider: "aws",
    routerKind: "load-balancer",
    capturedAt: 1000,
    activeTarget: null,
    providerState: {},
    restoration: {
      completeness: "COMPLETE",
      requiredFields: [],
      missingFields: [],
      verified: true,
    },
  });

  check(
    "constructor blocks empty restoration requirements",
    emptyRequirementsSnapshot.restoration.missingFields.includes("required_fields"),
  );
  check(
    "constructor downgrades empty restoration requirements",
    emptyRequirementsSnapshot.restoration.completeness === "INCOMPLETE" &&
      !emptyRequirementsSnapshot.restoration.verified,
  );
  check(
    "constructor blocks exact restoration with empty requirements",
    !assessExactRestorationReadiness(emptyRequirementsSnapshot).ready,
  );

  const forgedSnapshot = {
    ...snapshot,
    providerState: {},
    restoration: {
      completeness: "COMPLETE" as const,
      requiredFields: ["weightedTargets", "stickiness"],
      missingFields: [],
      verified: true,
    },
  };

  const forgedAssessment = assessExactRestorationReadiness(forgedSnapshot);

  check(
    "assessor independently detects absent required fields",
    forgedAssessment.missingFields.includes("weightedTargets") &&
      forgedAssessment.missingFields.includes("stickiness"),
  );
  check(
    "assessor blocks manually forged complete snapshot",
    forgedAssessment.verdict === "BLOCKED" && !forgedAssessment.ready,
  );

  const forgedEmptyRequirementsAssessment = assessExactRestorationReadiness({
    ...snapshot,
    providerState: {},
    restoration: {
      completeness: "COMPLETE",
      requiredFields: [],
      missingFields: [],
      verified: true,
    },
  });

  check(
    "assessor independently blocks forged empty restoration requirements",
    !forgedEmptyRequirementsAssessment.ready &&
      forgedEmptyRequirementsAssessment.missingFields.includes("required_fields"),
  );

  const unverifiedAssessment = assessExactRestorationReadiness({
    ...forgedSnapshot,
    restoration: { ...forgedSnapshot.restoration, verified: false },
  });

  check(
    "assessor explicitly reports unverified snapshot blocker",
    !unverifiedAssessment.ready &&
      unverifiedAssessment.missingFields.includes("verified_snapshot"),
  );

  const incomplete = createProviderNeutralRoutingSnapshot({
    provider: "aws",
    routerKind: "load-balancer",
    capturedAt: 1000,
    activeTarget: null,
    providerState: { targetGroupArn: "tg-1" },
    restoration: {
      completeness: "INCOMPLETE",
      requiredFields: ["weightedTargets", "stickiness"],
      missingFields: ["weightedTargets", "stickiness"],
      verified: false,
    },
  });

  const incompleteAssessment = assessExactRestorationReadiness(incomplete);

  check("incomplete snapshot blocks restoration", !incompleteAssessment.ready);
  check("missing weighted targets reported", incompleteAssessment.missingFields.includes("weightedTargets"));
  check("unverified snapshot reported", incompleteAssessment.missingFields.includes("verified_snapshot"));

  check(
    "missing snapshot blocks restoration",
    !assessExactRestorationReadiness(null).ready,
  );

  section("Provider capability and preflight");

  const capabilities = {
    provider: "aws" as const,
    capabilities: makeCapabilities(),
    readiness: "READY" as const,
    reason: null,
    probedAt: 1000,
  };

  const readyPreflight = assessCloudActivationPreflight({
    provider: "aws",
    capabilities,
    checks: makeChecks(),
    assessedAt: 1000,
  });

  check("all passing checks produce PASS", readyPreflight.verdict === "PASS");
  check("passing preflight produces READY", readyPreflight.readiness === "READY");
  check("preflight explicitly does not execute mutations", readyPreflight.mutationExecution === "NOT_EXECUTED");

  const blockedPreflight = assessCloudActivationPreflight({
    provider: "aws",
    capabilities,
    checks: {
      ...makeChecks(),
      EXACT_RESTORATION: {
        status: "BLOCKED",
        reason: "SNAPSHOT_INCOMPLETE",
      },
    },
    assessedAt: 1000,
  });

  check("blocked restoration blocks preflight", blockedPreflight.verdict === "BLOCKED");
  check("blocker is retained", blockedPreflight.blockers.some((item) => item.includes("SNAPSHOT_INCOMPLETE")));

  const unsupportedCapabilities = {
    ...capabilities,
    capabilities: {
      ...makeCapabilities(),
      exactRestoration: false,
    },
  };

  const unsupportedPreflight = assessCloudActivationPreflight({
    provider: "aws",
    capabilities: unsupportedCapabilities,
    checks: makeChecks(),
    assessedAt: 1000,
  });

  check("unsupported exact restoration blocks preflight", unsupportedPreflight.verdict === "BLOCKED");
  check("unsupported capability is explicit", unsupportedPreflight.blockers.includes("UNSUPPORTED_CAPABILITY:exactRestoration"));

  const failedPreflight = assessCloudActivationPreflight({
    provider: "aws",
    capabilities,
    checks: {
      ...makeChecks(),
      IDENTITY: {
        status: "FAIL",
        reason: "AUTHENTICATION_FAILED",
      },
    },
    assessedAt: 1000,
  });

  check("failed identity produces FAIL", failedPreflight.verdict === "FAIL");

  expectThrow(
    "provider mismatch rejected",
    () => assessCloudActivationPreflight({
      provider: "gcp",
      capabilities,
      checks: makeChecks(),
      assessedAt: 1000,
    }),
    "does not match",
  );

  console.log(`\nPhase 312 Stage 1 cloud contracts: ${failed === 0 ? "PASS" : "FAIL"}`);
  console.log(`Assertions: ${passed + failed}; passed: ${passed}; failures: ${failed}`);

  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Unexpected:", error);
  process.exitCode = 1;
});
