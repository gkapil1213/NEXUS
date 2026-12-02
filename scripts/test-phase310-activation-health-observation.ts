import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PgClient } from "../src/core/pg-client";
import { PgAsyncEngine } from "../src/core/pg-async-engine";
import { DeploymentActivationStore } from "../src/core/deployment-activation-store";

let passed = 0;
function check(ok: boolean, message: string): void { if (!ok) throw new Error("ASSERTION_FAILED: " + message); passed++; console.log("PASS: " + message); }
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
  const prefix = "PH310_HEALTH_" + randomUUID().replace(/-/g, "");
  const base = Date.now() + 120000;
  try {
    await pg.connect(testDatabaseUrl());
    const store = new DeploymentActivationStore(new PgAsyncEngine(pg));
    console.log("PASS: Connected to isolated nexus_phase310_test database.");
    const intentKey = prefix + "_INTENT";
    await pg.query("INSERT INTO release_deployment_intents (intent_key, release_id, execution_id, artifact_id, artifact_digest, commit_sha, environment, image_repository, image_tag, image_digest, container_name, container_port, status, created_at, updated_at, deployment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)", [intentKey,prefix+"_REL",prefix+"_EXEC",prefix+"_ART","sha256:"+"a".repeat(64),"a".repeat(40),"phase310-test","nexus/phase310-test","phase310-test","sha256:"+"c".repeat(64),prefix.toLowerCase(),18080,"KNOWN_GOOD",base,base,prefix+"_DEPLOY"]);
    const activationId = prefix + "_ACT";
    const createEventId = prefix + "_CREATE";
    const created = await store.create({ activationId, eventId:createEventId, intentKey, idempotencyKey:prefix+"_IDEM", actor:"phase310-health-test", now:base });
    check(created.activation.status === "ACTIVATION_REQUESTED" && created.activation.version === 0, "Test activation created at version zero.");
    const owner = prefix + "_OWNER";
    const lease = await store.acquireLease(activationId, owner, 60000, prefix+"_LEASE", base+1000);
    check(lease.status === "ACQUIRED" && lease.fencingToken > 0, "Health-test lease acquired with fencing token.");
    const token = lease.fencingToken;
    let version = 0;
    for (const [from,to] of [["ACTIVATION_REQUESTED","ACTIVATING"],["ACTIVATING","TRAFFIC_CUTOVER"],["TRAFFIC_CUTOVER","POST_ACTIVATION_HEALTH_CHECK"]] as const) {
      const moved = await store.transition({ activationId, eventId:prefix+"_MOVE_"+version, expectedVersion:version, expectedStatus:from, nextStatus:to, ownerId:owner, fencingToken:token, actor:"phase310-health-test", now:base+2000+version*1000 });
      if (!moved.updated) throw new Error("TEST_SETUP_TRANSITION_FAILED:"+from);
      version++;
    }
    const active = await store.transition({ activationId, eventId:prefix+"_ACTIVE", expectedVersion:3, expectedStatus:"POST_ACTIVATION_HEALTH_CHECK", nextStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-health-test", now:base+6000, healthVerdict:"HEALTHY", healthObservedAt:base+5900 });
    check(active.updated && active.activation?.status === "ACTIVE" && active.activation.version === 4, "Activation reaches ACTIVE before health observation tests.");
    const before = await store.listEvents(activationId);
    const beforeActivation = await store.get(activationId);
    const valid = await store.recordHealthObservation({ activationId, eventId:prefix+"_OBS_VALID", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-health-test", verdict:"HEALTHY", observedAt:base+6900, now:base+7000, provider:"phase310-test-router", providerStatus:"HEALTHY", evidence:{ target:"test-target", probe:"runtime-test" } });
    const afterActivation = await store.get(activationId);
    const after = await store.listEvents(activationId);
    check(valid.recorded && afterActivation?.status === "ACTIVE" && afterActivation.version === 4 && after.length === before.length+1, "Valid observation appends one event without changing activation status or version.");
    const observed = after[after.length-1] as any;
    const parsedEvidence = JSON.parse(String(observed.evidence));
    check(observed.event_type === "HEALTH_OBSERVED" && parsedEvidence.verdict === "HEALTHY" && parsedEvidence.observedAt === base+6900, "Health observation event persists verdict and observation timestamp.");
    const stale = await store.recordHealthObservation({ activationId, eventId:prefix+"_OBS_STALE", expectedVersion:3, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-health-test", verdict:"HEALTHY", observedAt:base+7900, now:base+8000 });
    check(!stale.recorded && (await store.listEvents(activationId)).length === after.length, "Stale activation version cannot append a health event.");
    const wrongFence = await store.recordHealthObservation({ activationId, eventId:prefix+"_OBS_FENCE", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token+1, actor:"phase310-health-test", verdict:"HEALTHY", observedAt:base+8900, now:base+9000 });
    check(!wrongFence.recorded && (await store.listEvents(activationId)).length === after.length, "Incorrect fencing token cannot append a health event.");
    const wrongOwner = await store.recordHealthObservation({ activationId, eventId:prefix+"_OBS_OWNER", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:prefix+"_OTHER_OWNER", fencingToken:token, actor:"phase310-health-test", verdict:"HEALTHY", observedAt:base+9900, now:base+10000 });
    check(!wrongOwner.recorded && (await store.listEvents(activationId)).length === after.length, "Incorrect lease owner cannot append a health event.");
    const expired = await store.recordHealthObservation({ activationId, eventId:prefix+"_OBS_EXPIRED", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-health-test", verdict:"HEALTHY", observedAt:base+62000, now:base+62000 });
    check(!expired.recorded && (await store.listEvents(activationId)).length === after.length, "Expired lease cannot append a health event.");
    let duplicateRejected = false;
    try { await store.recordHealthObservation({ activationId, eventId:createEventId, expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-health-test", verdict:"HEALTHY", observedAt:base+10900, now:base+11000 }); } catch (error) { duplicateRejected = true; }
    const afterDuplicate = await store.listEvents(activationId);
    check(duplicateRejected && afterDuplicate.length === after.length, "Duplicate event ID rolls back the observation transaction without a partial event.");
    const providerBefore = await store.listEvents(activationId);
    const providerEvidence = { accountId:"000000000000", region:"ap-south-1", clusterArn:"arn:aws:ecs:ap-south-1:000000000000:cluster/phase310-test", serviceArn:"arn:aws:ecs:ap-south-1:000000000000:service/phase310-test/phase310-test", deploymentId:"ecs-svc/phase310-test", taskDefinitionArn:"arn:aws:ecs:ap-south-1:000000000000:task-definition/phase310-test:1", targetGroupArn:"arn:aws:elasticloadbalancing:ap-south-1:000000000000:targetgroup/phase310-test/0000000000000000", tasks:[{ taskArn:"arn:aws:ecs:ap-south-1:000000000000:task/phase310-test/00000000000000000000000000000000", imageDigest:"sha256:"+"d".repeat(64), containerName:"phase310-test", containerPort:18080, targetId:"10.0.0.10:18080", healthStatus:"HEALTHY" }] };
    const providerValid = await store.recordProviderObservation({ activationId, eventId:prefix+"_PROVIDER_VALID", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-provider-test", provider:"aws", observedAt:base+11900, now:base+12000, evidence:providerEvidence });
    const providerAfter = await store.listEvents(activationId);
    const providerEvent = providerAfter[providerAfter.length-1];
    const providerPayload = JSON.parse(String(providerEvent.evidence));
    check(providerValid.recorded && providerAfter.length === providerBefore.length+1 && providerValid.activation?.status === "ACTIVE" && providerValid.activation.version === 4, "Valid provider observation appends one event without changing activation status or version.");
    check(providerEvent.event_type === "PROVIDER_IDENTITY_OBSERVED" && providerEvent.provider === "aws" && providerPayload.schemaVersion === 1 && providerPayload.observedAt === base+11900 && providerPayload.detail.tasks[0].healthStatus === "HEALTHY", "Provider identity evidence persists its versioned envelope and safe ECS observation fixture.");
    let invalidEvidenceRejected = false;
    try { await store.recordProviderObservation({ activationId, eventId:prefix+"_PROVIDER_INVALID_JSON", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-provider-test", provider:"aws", observedAt:base+12900, now:base+13000, evidence:{ invalid:undefined } as any }); } catch { invalidEvidenceRejected = true; }
    check(invalidEvidenceRejected && (await store.listEvents(activationId)).length === providerAfter.length, "Non-JSON provider evidence is rejected without appending an event.");
    const providerStale = await store.recordProviderObservation({ activationId, eventId:prefix+"_PROVIDER_STALE", expectedVersion:3, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-provider-test", provider:"aws", observedAt:base+13900, now:base+14000, evidence:providerEvidence });
    check(!providerStale.recorded && (await store.listEvents(activationId)).length === providerAfter.length, "Stale activation version cannot append provider evidence.");
    const providerFence = await store.recordProviderObservation({ activationId, eventId:prefix+"_PROVIDER_FENCE", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token+1, actor:"phase310-provider-test", provider:"aws", observedAt:base+14900, now:base+15000, evidence:providerEvidence });
    check(!providerFence.recorded && (await store.listEvents(activationId)).length === providerAfter.length, "Incorrect fencing token cannot append provider evidence.");
    const providerOwner = await store.recordProviderObservation({ activationId, eventId:prefix+"_PROVIDER_OWNER", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:prefix+"_OTHER_OWNER", fencingToken:token, actor:"phase310-provider-test", provider:"aws", observedAt:base+15900, now:base+16000, evidence:providerEvidence });
    check(!providerOwner.recorded && (await store.listEvents(activationId)).length === providerAfter.length, "Incorrect lease owner cannot append provider evidence.");
    const providerExpired = await store.recordProviderObservation({ activationId, eventId:prefix+"_PROVIDER_EXPIRED", expectedVersion:4, expectedStatus:"ACTIVE", ownerId:owner, fencingToken:token, actor:"phase310-provider-test", provider:"aws", observedAt:base+62000, now:base+62000, evidence:providerEvidence });
    check(!providerExpired.recorded && (await store.listEvents(activationId)).length === providerAfter.length, "Expired lease cannot append provider evidence.");
    const finalActivation = await store.get(activationId);
    const parent = await pg.query<{status:string}>("SELECT status FROM release_deployment_intents WHERE intent_key = $1",[intentKey]);
    check(finalActivation?.status === "ACTIVE" && finalActivation.version === 4 && parent.rows[0]?.status === "KNOWN_GOOD", "Health observations leave activation version, status and parent deployment outcome unchanged.");
    console.log("TEST_PREFIX: " + prefix);
    console.log("TEST_ACTIVATION: " + activationId);
    console.log("TEST_RECORDS_PRESERVED: isolated parent, activation and append-only event evidence retained.");
    console.log("PHASE310_HEALTH_OBSERVATION_TESTS: " + passed + " PASS, 0 FAIL");
  } finally { await pg.close(); }
}
main().catch((error) => { console.error("FAIL:", error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
