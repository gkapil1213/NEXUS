import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PgClient } from "../src/core/pg-client";
import { PgAsyncEngine } from "../src/core/pg-async-engine";
import { DeploymentActivationStore, type ActivationTransitionInput } from "../src/core/deployment-activation-store";
import type { DeploymentActivationStatus } from "../src/core/deployment-activation-policy";
import type { RouterTargetBinding } from "../src/core/traffic-router";

function check(ok: boolean, message: string): void { if (!ok) throw new Error("ASSERTION_FAILED: " + message); passed++; console.log("PASS: " + message); }
let passed = 0;
function testDatabaseUrl(): string {
  const envLine = readFileSync(resolve(process.cwd(), ".env"), "utf8").split(/\r?\n/).find((x) => /^\s*DATABASE_URL\s*=/.test(x));
  const raw = process.env.NEXUS_PHASE310_TEST_DATABASE_URL ?? (envLine ? envLine.replace(/^\s*DATABASE_URL\s*=\s*/, "").trim().replace(/^"|"$/g, "") : "");
  if (!raw) throw new Error("DATABASE_URL_NOT_FOUND");
  const url = new URL(raw); url.pathname = "/nexus_phase310_test";
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== "55432" || url.pathname !== "/nexus_phase310_test") throw new Error("REFUSING_NON_TEST_DATABASE_CONNECTION");
  return url.toString();
}
async function main(): Promise<void> {
  const pg = new PgClient();
  const prefix = "PH310_TRANSITION_" + randomUUID().replace(/-/g, "");
  const base = Date.now() + 120000;
  try {
    await pg.connect(testDatabaseUrl());
    const store = new DeploymentActivationStore(new PgAsyncEngine(pg));
    console.log("PASS: Connected to isolated nexus_phase310_test database.");
    const intentKey = prefix + "_INTENT";
    await pg.query("INSERT INTO release_deployment_intents (intent_key, release_id, execution_id, artifact_id, artifact_digest, commit_sha, environment, image_repository, image_tag, image_digest, container_name, container_port, status, created_at, updated_at, deployment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)", [intentKey,prefix+"_REL",prefix+"_EXEC",prefix+"_ART","sha256:"+"a".repeat(64),"a".repeat(40),"phase310-test","nexus/phase310-test","phase310-test","sha256:"+"c".repeat(64),prefix.toLowerCase(),18080,"KNOWN_GOOD",base,base,prefix+"_DEPLOY"]);
    async function createActivation(suffix: string) {
      return (await store.create({ activationId: prefix + "_ACT_" + suffix, eventId: prefix + "_CREATE_" + suffix, intentKey, idempotencyKey: prefix + "_IDEM_" + suffix, actor: "phase310-transition-test", now: base })).activation;
    }
    async function acquire(id: string, owner: string, at: number): Promise<number> {
      const lease = await store.acquireLease(id, owner, 3600000, prefix + "_LEASE_" + owner, at);
      if (lease.status !== "ACQUIRED") throw new Error("LEASE_NOT_ACQUIRED:" + lease.status);
      return lease.fencingToken;
    }
    async function move(id: string, owner: string, token: number, version: number, from: DeploymentActivationStatus, to: DeploymentActivationStatus, at: number, extra: Partial<ActivationTransitionInput> = {}) {
      const result = await store.transition({ activationId: id, eventId: prefix + "_MOVE_" + randomUUID(), expectedVersion: version, expectedStatus: from, nextStatus: to, ownerId: owner, fencingToken: token, actor: "phase310-transition-test", now: at, ...extra });
      if (!result.updated || !result.activation) throw new Error("EXPECTED_TRANSITION_NOT_APPLIED:" + from + "->" + to);
      return result.activation;
    }
    async function expectHealthRejection(input: ActivationTransitionInput, label: string): Promise<void> {
      let rejected = false; try { await store.transition(input); } catch (error) { rejected = String(error).includes("FRESH_POSITIVE_HEALTH_EVIDENCE_REQUIRED"); }
      check(rejected, label);
    }
    async function expectBindingRejection(input: ActivationTransitionInput, label: string): Promise<void> {
      let rejected = false;
      try { await store.transition(input); } catch { rejected = true; }
      check(rejected, label);
    }
    const first = await createActivation("NORMAL");
    const id = first.activation_id;
    check(first.status === "ACTIVATION_REQUESTED" && first.version === 0, "New activation starts at ACTIVATION_REQUESTED version 0.");
    const owner = prefix + "_OWNER";
    const token = await acquire(id, owner, base + 1000);
    check(token > 0, "Activation lease acquired with positive fencing token.");
    const initialEvents = (await store.listEvents(id)).length;
    const stale = await store.transition({ activationId:id,eventId:prefix+"_STALE",expectedVersion:99,expectedStatus:"ACTIVATION_REQUESTED",nextStatus:"ACTIVATING",ownerId:owner,fencingToken:token,actor:"phase310-transition-test",now:base+2000 });
    check(!stale.updated && (await store.get(id))?.version === 0 && (await store.listEvents(id)).length === initialEvents, "Stale version is rejected without state or event mutation.");
    const wrongFence = await store.transition({ activationId:id,eventId:prefix+"_WRONG_FENCE",expectedVersion:0,expectedStatus:"ACTIVATION_REQUESTED",nextStatus:"ACTIVATING",ownerId:owner,fencingToken:token+1,actor:"phase310-transition-test",now:base+2000 });
    check(!wrongFence.updated && (await store.get(id))?.version === 0, "Incorrect fencing token is rejected.");
    let illegalRejected = false; try { await store.transition({ activationId:id,eventId:prefix+"_ILLEGAL",expectedVersion:0,expectedStatus:"ACTIVATION_REQUESTED",nextStatus:"ACTIVE",ownerId:owner,fencingToken:token,actor:"phase310-transition-test",now:base+2000,healthVerdict:"HEALTHY",healthObservedAt:base+1900 }); } catch (error) { illegalRejected = String(error).toLowerCase().includes("illegal"); }
    check(illegalRejected && (await store.get(id))?.version === 0, "Illegal state transition is rejected without mutation.");
    const candidateBinding: RouterTargetBinding = {
      environment: first.environment,
      provider: "reverse-proxy",
      providerTargetId: prefix + "_CANDIDATE",
      endpoint: null,
      releaseId: first.release_id,
      deploymentId: first.deployment_id,
      commitSha: first.commit_sha,
      imageRepository: first.image_repository,
      imageTag: first.image_tag,
      imageId: first.image_id,
      imageDigest: first.image_digest,
      containerId: null,
      containerName: first.container_name,
      containerPort: first.container_port,
      observedAt: base + 2500,
    };
    const previousBinding: RouterTargetBinding = {
      environment: first.environment,
      provider: "reverse-proxy",
      providerTargetId: prefix + "_PREVIOUS",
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
      observedAt: base + 2500,
    };
    const bindingEventsBefore = (await store.listEvents(id)).length;
    const bindingBase: ActivationTransitionInput = {
      activationId: id,
      eventId: prefix + "_BINDING",
      expectedVersion: 0,
      expectedStatus: "ACTIVATION_REQUESTED",
      nextStatus: "ACTIVATING",
      ownerId: owner,
      fencingToken: token,
      actor: "phase310-transition-test",
      now: base + 3000,
    };
    await expectBindingRejection({
      ...bindingBase,
      eventId: prefix + "_BINDING_MISMATCH",
      candidateTargetBinding: { ...candidateBinding, releaseId: "WRONG_RELEASE" },
    }, "Candidate binding with mismatched release identity is rejected.");
    await expectBindingRejection({
      ...bindingBase,
      eventId: prefix + "_BINDING_MALFORMED",
      candidateTargetBinding: { ...candidateBinding, providerTargetId: " " },
    }, "Malformed candidate target binding is rejected.");
    await expectBindingRejection({
      ...bindingBase,
      eventId: prefix + "_PREVIOUS_ENV_MISMATCH",
      previousTargetBinding: { ...previousBinding, environment: "wrong-environment" },
    }, "Previous target binding from another environment is rejected.");
    check(
      (await store.get(id))?.version === 0 &&
      (await store.listEvents(id)).length === bindingEventsBefore,
      "Rejected binding transitions leave activation version and append-only events unchanged.",
    );
    let bindingCurrent = await move(
      id,owner,token,0,"ACTIVATION_REQUESTED","ACTIVATING",base+3000,
      { candidateTargetBinding: candidateBinding, previousTargetBinding: previousBinding },
    );
    check(
      bindingCurrent.candidate_target_binding !== null &&
      JSON.parse(bindingCurrent.candidate_target_binding).providerTargetId === candidateBinding.providerTargetId &&
      bindingCurrent.previous_target_binding !== null &&
      JSON.parse(bindingCurrent.previous_target_binding).providerTargetId === previousBinding.providerTargetId,
      "Valid candidate and previous target bindings are persisted and readable.",
    );
    bindingCurrent = await move(
      id,owner,token,1,"ACTIVATING","TRAFFIC_CUTOVER",base+4000,
      { previousTargetBinding: null },
    );
    check(
      bindingCurrent.candidate_target_binding !== null &&
      JSON.parse(bindingCurrent.candidate_target_binding).providerTargetId === candidateBinding.providerTargetId &&
      bindingCurrent.previous_target_binding === null,
      "Undefined candidate binding preserves its stored value while explicit null clears previous binding.",
    );
    bindingCurrent = await move(
      id,owner,token,2,"TRAFFIC_CUTOVER","POST_ACTIVATION_HEALTH_CHECK",base+5000,
      { candidateTargetBinding: null },
    );
    check(
      bindingCurrent.candidate_target_binding === null,
      "Explicit null clears the persisted candidate target binding.",
    );
    check((await store.get(id))?.status === "POST_ACTIVATION_HEALTH_CHECK", "Normal activation reaches post-activation health check.");
    const healthBase: ActivationTransitionInput = { activationId:id,eventId:prefix+"_HEALTH_MISSING",expectedVersion:3,expectedStatus:"POST_ACTIVATION_HEALTH_CHECK",nextStatus:"ACTIVE",ownerId:owner,fencingToken:token,actor:"phase310-transition-test",now:base+6000 };
    await expectHealthRejection(healthBase, "ACTIVE transition without health evidence is rejected.");
    await expectHealthRejection({...healthBase,eventId:prefix+"_HEALTH_STALE",healthVerdict:"HEALTHY",healthObservedAt:base+6000-60001}, "Stale positive health evidence is rejected.");
    await expectHealthRejection({...healthBase,eventId:prefix+"_HEALTH_FUTURE",healthVerdict:"HEALTHY",healthObservedAt:base+6001}, "Future health evidence is rejected.");
    await expectHealthRejection({...healthBase,eventId:prefix+"_HEALTH_BAD",healthVerdict:"UNHEALTHY",healthObservedAt:base+5900}, "Unhealthy evidence is rejected for ACTIVE transition.");
    let current = await move(id,owner,token,3,"POST_ACTIVATION_HEALTH_CHECK","ACTIVE",base+6000,{healthVerdict:"HEALTHY",healthObservedAt:base+5900,provider:"phase310-test-router",providerStatus:"HEALTHY",providerDeploymentId:prefix+"_TARGET"});
    check(current.status === "ACTIVE" && current.activated_at !== null && current.version === 4, "Fresh positive health evidence permits ACTIVE and records activation time.");
    current = await move(id,owner,token,4,"ACTIVE","HEALTH_DEGRADED",base+7000,{failureReason:"test health degradation"});
    check(current.status === "HEALTH_DEGRADED", "ACTIVE can transition to HEALTH_DEGRADED.");
    current = await move(id,owner,token,5,"HEALTH_DEGRADED","ACTIVE",base+8000,{healthVerdict:"HEALTHY",healthObservedAt:base+7900,recoveryReason:"fresh positive recovery observation"});
    check(current.status === "ACTIVE" && current.activated_at !== null, "HEALTH_DEGRADED recovers to ACTIVE only with fresh positive evidence.");
    await move(id,owner,token,6,"ACTIVE","ROLLBACK_REQUESTED",base+9000);
    await move(id,owner,token,7,"ROLLBACK_REQUESTED","ROLLING_BACK",base+10000);
    await move(id,owner,token,8,"ROLLING_BACK","TRAFFIC_RESTORED",base+11000);
    await move(id,owner,token,9,"TRAFFIC_RESTORED","POST_ROLLBACK_HEALTH_CHECK",base+12000);
    current = await move(id,owner,token,10,"POST_ROLLBACK_HEALTH_CHECK","ROLLBACK_COMPLETED",base+13000);
    check(current.status === "ROLLBACK_COMPLETED" && current.completed_at !== null, "Rollback completes as ROLLBACK_COMPLETED with completion timestamp.");
    const finalEvents = await store.listEvents(id);
    check(finalEvents.length === 13 && finalEvents.every((event,index) => event.event_sequence === index+1), "Activation event log is complete and monotonically sequenced.");
    const parent = await pg.query<{status:string}>("SELECT status FROM release_deployment_intents WHERE intent_key = $1",[intentKey]);
    check(parent.rows[0]?.status === "KNOWN_GOOD", "Parent deployment intent remains KNOWN_GOOD after activation, degradation, recovery and rollback.");
    const blocked = await createActivation("BLOCKED");
    const blockedOwner = prefix + "_BLOCKED_OWNER";
    const blockedToken = await acquire(blocked.activation_id,blockedOwner,base+20000);
    const blockedResult = await move(blocked.activation_id,blockedOwner,blockedToken,0,"ACTIVATION_REQUESTED","BLOCKED",base+21000,{failureReason:"NO_TRAFFIC_ROUTER_CONFIGURED"});
    check(blockedResult.status === "BLOCKED" && blockedResult.completed_at !== null, "BLOCKED is persisted as a terminal activation outcome.");
    const terminalLease = await store.acquireLease(blocked.activation_id,prefix+"_LATE_OWNER",60000,prefix+"_LATE_LEASE",base+22000);
    check(terminalLease.status === "TERMINAL", "Terminal BLOCKED activation cannot acquire another lease.");
    const parentAfterBlocked = await pg.query<{status:string}>("SELECT status FROM release_deployment_intents WHERE intent_key = $1",[intentKey]);
    check(parentAfterBlocked.rows[0]?.status === "KNOWN_GOOD", "Parent deployment remains KNOWN_GOOD after a BLOCKED activation attempt.");
    console.log("TEST_PREFIX: " + prefix);
    console.log("TEST_ACTIVATION: " + id);
    console.log("TEST_RECORDS_PRESERVED: activation records, parent intent and append-only events retained in isolated test database.");
    console.log("PHASE310_TRANSITION_TESTS: " + passed + " PASS, 0 FAIL");
  } finally { await pg.close(); }
}
main().catch((error) => { console.error("FAIL:", error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
