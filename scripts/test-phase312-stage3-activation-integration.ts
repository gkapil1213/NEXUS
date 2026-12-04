import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PgClient } from "../src/core/pg-client";
import { PgAsyncEngine } from "../src/core/pg-async-engine";
import { DeploymentActivationStore } from "../src/core/deployment-activation-store";
import { DeploymentActivationService } from "../src/core/deployment-activation-service";
import type { CloudActivationAdapter } from "../src/core/cloud-activation-adapters";
import type { ProviderIdentityAssessment } from "../src/core/cloud-activation-contracts";

let passed = 0;

function check(ok: boolean, message: string): void {
  if (!ok) throw new Error("ASSERTION_FAILED: " + message);
  passed++;
  console.log("PASS: " + message);
}

function testUrl(): string {
  const line = readFileSync(resolve(process.cwd(), ".env"), "utf8")
    .split(/\r?\n/)
    .find((x) => /^\s*DATABASE_URL\s*=/.test(x));

  const raw =
    process.env.NEXUS_PHASE310_TEST_DATABASE_URL ??
    (line
      ? line.replace(/^\s*DATABASE_URL\s*=\s*/, "").trim().replace(/^"|"$/g, "")
      : "");

  if (!raw) throw new Error("DATABASE_URL_NOT_FOUND");

  const url = new URL(raw);
  url.pathname = "/nexus_phase310_test";

  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.port !== "55432" ||
    url.pathname !== "/nexus_phase310_test"
  ) {
    throw new Error("REFUSING_NON_TEST_DATABASE_CONNECTION");
  }

  return url.toString();
}

function fakeAdapter(
  assessment: ProviderIdentityAssessment | (() => Promise<ProviderIdentityAssessment>),
): CloudActivationAdapter {
  const inspectIdentity = async () =>
    typeof assessment === "function" ? assessment() : assessment;

  // Only inspectIdentity is used by this integration path.
  // Every other adapter operation deliberately throws if unexpectedly called.
  return {
    provider: "aws",
    inspectIdentity,
    inspectCapabilities: async () => {
      throw new Error("UNEXPECTED_CAPABILITY_INSPECTION");
    },
    inspectRouting: async () => {
      throw new Error("UNEXPECTED_ROUTING_INSPECTION");
    },
    verifyTarget: async () => {
      throw new Error("UNEXPECTED_TARGET_VERIFICATION");
    },
    inspectHealth: async () => {
      throw new Error("UNEXPECTED_PROVIDER_HEALTH_INSPECTION");
    },
    assessPreflight: async () => {
      throw new Error("UNEXPECTED_PREFLIGHT");
    },
  } as unknown as CloudActivationAdapter;
}

async function main(): Promise<void> {
  const pg = new PgClient();
  const storePrefix = "PH312_STAGE31_" + randomUUID().replace(/-/g, "");
  const base = Date.now() - 10000;

  try {
    await pg.connect(testUrl());
    const store = new DeploymentActivationStore(new PgAsyncEngine(pg));
    console.log("PASS: Connected to isolated nexus_phase310_test.");

    async function createActiveActivation(label: string): Promise<string> {
      const key = storePrefix + "_" + label;
      const stamp = base + 1000;

      await pg.query(
        `INSERT INTO release_deployment_intents
        (intent_key,release_id,execution_id,artifact_id,artifact_digest,
         commit_sha,environment,image_repository,image_tag,image_digest,
         container_name,container_port,status,created_at,updated_at,deployment_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          key + "_INTENT",
          key + "_REL",
          key + "_EXEC",
          key + "_ART",
          "sha256:" + "a".repeat(64),
          "a".repeat(40),
          "phase312-stage31-test",
          "nexus/phase312-test",
          "phase312-test",
          "sha256:" + "c".repeat(64),
          key.toLowerCase(),
          18080,
          "KNOWN_GOOD",
          stamp,
          stamp,
          key + "_DEPLOY",
        ],
      );

      const activationId = key + "_ACT";
      await store.create({
        activationId,
        eventId: randomUUID(),
        intentKey: key + "_INTENT",
        idempotencyKey: key + "_IDEMPOTENCY",
        actor: "phase312-stage31-integration-test",
        now: stamp + 100,
      });

      const owner = key + "_SETUP";
      const lease = await store.acquireLease(
        activationId,
        owner,
        600000,
        randomUUID(),
        stamp + 200,
      );

      if (lease.status !== "ACQUIRED") {
        throw new Error("SETUP_LEASE_FAILED:" + label);
      }

      const transitions = [
        ["ACTIVATION_REQUESTED", "ACTIVATING"],
        ["ACTIVATING", "TRAFFIC_CUTOVER"],
        ["TRAFFIC_CUTOVER", "POST_ACTIVATION_HEALTH_CHECK"],
      ] as const;

      let version = 0;

      for (const [from, to] of transitions) {
        const moved = await store.transition({
          activationId,
          eventId: randomUUID(),
          expectedVersion: version,
          expectedStatus: from,
          nextStatus: to,
          ownerId: owner,
          fencingToken: lease.fencingToken,
          actor: "phase312-stage31-integration-test",
          now: stamp + 1000 + version,
        });

        if (!moved.updated) {
          throw new Error("SETUP_TRANSITION_FAILED:" + label + ":" + from);
        }
        version++;
      }

      const active = await store.transition({
        activationId,
        eventId: randomUUID(),
        expectedVersion: 3,
        expectedStatus: "POST_ACTIVATION_HEALTH_CHECK",
        nextStatus: "ACTIVE",
        ownerId: owner,
        fencingToken: lease.fencingToken,
        actor: "phase312-stage31-integration-test",
        now: stamp + 2000,
        healthVerdict: "HEALTHY",
        healthObservedAt: stamp + 1900,
      });

      if (!active.updated) {
        throw new Error("SETUP_ACTIVE_TRANSITION_FAILED:" + label);
      }

      const released = await store.releaseLease(
        activationId,
        owner,
        lease.fencingToken,
        randomUUID(),
        stamp + 3000,
      );

      if (!released) throw new Error("SETUP_LEASE_RELEASE_FAILED:" + label);

      const record = await store.get(activationId);
      if (!record || record.status !== "ACTIVE" || record.version !== 4) {
        throw new Error("SETUP_ACTIVATION_NOT_ACTIVE:" + label);
      }

      return activationId;
    }

    const routerCalls = {
      health: 0,
      cutover: 0,
      revert: 0,
      resolveActive: 0,
      resolveTarget: 0,
      validateTarget: 0,
      reconcile: 0,
    };

    const router: any = {
      kind: "noop",
      health: async () => {
        routerCalls.health++;
        throw new Error("ROUTER_HEALTH_MUST_NOT_BE_CALLED");
      },
      cutover: async () => {
        routerCalls.cutover++;
        throw new Error("ROUTER_CUTOVER_MUST_NOT_BE_CALLED");
      },
      revert: async () => {
        routerCalls.revert++;
        throw new Error("ROUTER_REVERT_MUST_NOT_BE_CALLED");
      },
      resolveActive: async () => {
        routerCalls.resolveActive++;
        throw new Error("ROUTER_RESOLVE_ACTIVE_MUST_NOT_BE_CALLED");
      },
      resolveTarget: async () => {
        routerCalls.resolveTarget++;
        throw new Error("ROUTER_RESOLVE_TARGET_MUST_NOT_BE_CALLED");
      },
      validateTarget: async () => {
        routerCalls.validateTarget++;
        throw new Error("ROUTER_VALIDATE_TARGET_MUST_NOT_BE_CALLED");
      },
      reconcile: async () => {
        routerCalls.reconcile++;
        throw new Error("ROUTER_RECONCILE_MUST_NOT_BE_CALLED");
      },
    };

    // CASE 1: Successful identity observation is audited, not treated as health.
    {
      const activationId = await createActiveActivation("PASS");
      const identity: ProviderIdentityAssessment = {
        provider: "aws",
        status: "PASS",
        identity: {
          provider: "aws",
          account_id: "111122223333",
          arn: "arn:aws:iam::111122223333:user/nexus-integration-test",
          user_id: "AIDAINTEGRATIONTEST",
          region: "ap-south-1",
        },
        reason: null,
        observedAt: Date.now(),
      };

      const service = new DeploymentActivationService(
        undefined,
        router,
        undefined,
        store,
        fakeAdapter(identity),
      );

      const before = await store.get(activationId);
      const result = await service.observeActivationHealth(
        activationId,
        storePrefix + "_PASS_OBSERVER",
      );
      const after = await store.get(activationId);
      const events = await store.listEvents(activationId);

      check(
        result.status === "OBSERVED" &&
          result.verdict === "UNKNOWN" &&
          result.reason === "TARGET_BINDING_NOT_VERIFIED",
        "PASS identity does not falsely establish target health.",
      );

      const providerEvent = events.find(
        (event) => event.event_type === "PROVIDER_IDENTITY_OBSERVED",
      );
      const providerEvidence = JSON.parse(String(providerEvent?.evidence));

      check(
        !!providerEvent &&
          providerEvent.provider === "aws" &&
          providerEvidence.detail.operation === "inspect-identity" &&
          providerEvidence.detail.status === "PASS" &&
          providerEvidence.detail.identity.account_id === "111122223333",
        "PASS AWS identity evidence is persisted in the provider audit event.",
      );

      const healthEvent = events.find(
        (event) => event.event_type === "HEALTH_OBSERVED",
      );
      const healthEvidence = JSON.parse(String(healthEvent?.evidence));

      check(
        !!healthEvent &&
          healthEvidence.verdict === "UNKNOWN" &&
          healthEvidence.providerStatus === "TARGET_BINDING_NOT_VERIFIED" &&
          healthEvidence.detail.routerHealthCallMade === false &&
          healthEvidence.detail.identityObservationStatus === "PASS",
        "Health audit records UNKNOWN and confirms router health was not called.",
      );

      check(
        before?.status === "ACTIVE" &&
          after?.status === "ACTIVE" &&
          before?.version === after?.version &&
          after?.version === 4,
        "Identity and health observations do not mutate activation status or version.",
      );

      check(
        after?.lease_owner === null &&
          events[events.length - 1]?.event_type === "ACTIVATION_LEASE_RELEASED",
        "Observation lease is released and the release event is audited.",
      );

      const parent = await pg.query<{ status: string }>(
        "SELECT status FROM release_deployment_intents WHERE intent_key=$1",
        [storePrefix + "_PASS_INTENT"],
      );
      check(
        parent.rows[0]?.status === "KNOWN_GOOD",
        "PASS observation leaves the parent deployment intent KNOWN_GOOD.",
      );
    }

    // CASE 2: BLOCKED identity is persisted and cannot promote activation.
    {
      const activationId = await createActiveActivation("BLOCKED");
      const blocked: ProviderIdentityAssessment = {
        provider: "aws",
        status: "BLOCKED",
        identity: null,
        reason: "AWS_REGION_NOT_CONFIGURED",
        observedAt: Date.now(),
      };

      const service = new DeploymentActivationService(
        undefined,
        router,
        undefined,
        store,
        fakeAdapter(blocked),
      );

      const before = await store.get(activationId);
      const result = await service.observeActivationHealth(
        activationId,
        storePrefix + "_BLOCKED_OBSERVER",
      );
      const after = await store.get(activationId);
      const events = await store.listEvents(activationId);
      const providerEvent = events.find(
        (event) => event.event_type === "PROVIDER_IDENTITY_OBSERVED",
      );
      const evidence = JSON.parse(String(providerEvent?.evidence));

      check(
        result.status === "OBSERVED" && result.verdict === "UNKNOWN",
        "BLOCKED identity still produces only an UNKNOWN health observation.",
      );
      check(
        evidence.detail.status === "BLOCKED" &&
          evidence.detail.reason === "AWS_REGION_NOT_CONFIGURED",
        "BLOCKED identity and reason are persisted exactly.",
      );
      check(
        before?.status === "ACTIVE" &&
          after?.status === "ACTIVE" &&
          before?.version === after?.version &&
          after?.version === 4,
        "BLOCKED identity cannot change activation status or version.",
      );
    }

    // CASE 3: Adapter exceptions are represented as BLOCKED audit evidence.
    {
      const activationId = await createActiveActivation("EXCEPTION");
      const throwingAdapter = fakeAdapter(async () => {
        throw new Error("TEST_ADAPTER_EXCEPTION");
      });

      const service = new DeploymentActivationService(
        undefined,
        router,
        undefined,
        store,
        throwingAdapter,
      );

      const result = await service.observeActivationHealth(
        activationId,
        storePrefix + "_EXCEPTION_OBSERVER",
      );
      const events = await store.listEvents(activationId);
      const providerEvent = events.find(
        (event) => event.event_type === "PROVIDER_IDENTITY_OBSERVED",
      );
      const evidence = JSON.parse(String(providerEvent?.evidence));

      check(
        result.status === "OBSERVED" && result.verdict === "UNKNOWN",
        "Adapter exception does not become a successful health verdict.",
      );
      check(
        evidence.detail.status === "BLOCKED" &&
          evidence.detail.reason === "CLOUD_IDENTITY_INSPECTION_EXCEPTION",
        "Adapter exception is recorded as BLOCKED identity evidence.",
      );
    }

    // CASE 4: A competing lease takeover fences the stale provider observation.
    {
      const activationId = await createActiveActivation("STALE");
      const identity: ProviderIdentityAssessment = {
        provider: "aws",
        status: "PASS",
        identity: {
          provider: "aws",
          account_id: "111122223333",
          arn: "arn:aws:iam::111122223333:user/stale-test",
          user_id: "AIDASTALETEST",
          region: "ap-south-1",
        },
        reason: null,
        observedAt: Date.now(),
      };

      const service = new DeploymentActivationService(
        undefined,
        router,
        undefined,
        store,
        fakeAdapter(identity),
      );

      const original = store.recordProviderObservation.bind(store);
      let takeoverToken = 0;
      const intruder = storePrefix + "_INTRUDER";

      (store as any).recordProviderObservation = async (input: any) => {
        await pg.query(
          "UPDATE deployment_activations SET lease_expires_at=$1 WHERE activation_id=$2",
          [Date.now() - 1, activationId],
        );

        const takeover = await store.acquireLease(
          activationId,
          intruder,
          30000,
          randomUUID(),
          Date.now(),
        );

        if (takeover.status !== "ACQUIRED") {
          throw new Error("TEST_PROVIDER_TAKEOVER_FAILED");
        }

        takeoverToken = takeover.fencingToken;
        return original(input);
      };

      let staleResult;
      try {
        staleResult = await service.observeActivationHealth(
          activationId,
          storePrefix + "_STALE_OBSERVER",
        );
      } finally {
        (store as any).recordProviderObservation = original;
      }

      const after = await store.get(activationId);
      const events = await store.listEvents(activationId);

      check(
        staleResult?.status === "BLOCKED" &&
          staleResult.reason === "PROVIDER_IDENTITY_OBSERVATION_FENCED_OR_STALE",
        "Stale provider observation is rejected after lease takeover.",
      );
      check(
        after?.status === "ACTIVE" &&
          after.version === 4 &&
          after.lease_owner === intruder &&
          after.fencing_token === takeoverToken,
        "Stale observer cannot mutate activation or release the intruder's lease.",
      );
      check(
        !events.some((event) => event.event_type === "PROVIDER_IDENTITY_OBSERVED") &&
          !events.some((event) => event.event_type === "HEALTH_OBSERVED"),
        "Fenced provider observation appends neither provider nor health event.",
      );

      const released = await store.releaseLease(
        activationId,
        intruder,
        takeoverToken,
        randomUUID(),
        Date.now(),
      );
      check(released, "Test cleanup releases only the current intruder lease.");
    }

    check(
      Object.values(routerCalls).every((count) => count === 0),
      "No traffic-router operation was invoked in any integration case.",
    );

    console.log("TEST_PREFIX: " + storePrefix);
    console.log("PHASE312_STAGE31_INTEGRATION: " + passed + " PASS, 0 FAIL");
  } finally {
    await pg.close();
  }
}

main().catch((error) => {
  console.error("FAIL:", error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
