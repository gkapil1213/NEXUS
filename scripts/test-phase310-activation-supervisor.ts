import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PgClient } from "../src/core/pg-client";
import { PgAsyncEngine } from "../src/core/pg-async-engine";
import { DeploymentActivationStore } from "../src/core/deployment-activation-store";
import { DeploymentActivationService } from "../src/core/deployment-activation-service";
import { ReleaseRecoverySupervisor } from "../src/core/release-recovery-supervisor";

let passed = 0;
function check(ok: boolean, message: string): void { if (!ok) throw new Error("ASSERTION_FAILED: " + message); passed++; console.log("PASS: " + message); }
function testUrl(): string { const line = readFileSync(resolve(process.cwd(), ".env"), "utf8").split(/\r?\n/).find(x => /^\s*DATABASE_URL\s*=/.test(x)); const raw = process.env.NEXUS_PHASE310_TEST_DATABASE_URL ?? (line ? line.replace(/^\s*DATABASE_URL\s*=\s*/, "").trim().replace(/^"|"$/g, "") : ""); if (!raw) throw new Error("DATABASE_URL_NOT_FOUND"); const u = new URL(raw); u.pathname = "/nexus_phase310_test"; if (!["postgres:", "postgresql:"].includes(u.protocol) || !["localhost", "127.0.0.1"].includes(u.hostname) || u.port !== "55432" || u.pathname !== "/nexus_phase310_test") throw new Error("REFUSING_NON_TEST_DATABASE_CONNECTION"); return u.toString(); }
async function main(): Promise<void> {
 const pg = new PgClient(); const prefix = "PH310_SUPERVISOR_" + randomUUID().replace(/-/g, ""); const env = "phase310-supervisor-" + prefix.toLowerCase(); const base = Date.now() + 120000;
 try {
  await pg.connect(testUrl()); const store = new DeploymentActivationStore(new PgAsyncEngine(pg)); console.log("PASS: Connected to isolated nexus_phase310_test.");
  const intentKey = prefix + "_INTENT"; await pg.query("INSERT INTO release_deployment_intents (intent_key,release_id,execution_id,artifact_id,artifact_digest,commit_sha,environment,image_repository,image_tag,image_digest,container_name,container_port,status,created_at,updated_at,deployment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)", [intentKey,prefix+"_REL",prefix+"_EXEC",prefix+"_ART","sha256:"+"a".repeat(64),"a".repeat(40),env,"nexus/phase310-test","phase310-test","sha256:"+"c".repeat(64),prefix.toLowerCase(),18080,"KNOWN_GOOD",base,base,prefix+"_DEPLOY"]);
  async function makeActive(suffix: string): Promise<string> { const id = prefix + "_ACT_" + suffix; const owner = prefix + "_OWNER_" + suffix; await store.create({activationId:id,eventId:prefix+"_CREATE_"+suffix,intentKey,idempotencyKey:prefix+"_IDEM_"+suffix,actor:"phase310-supervisor-test",now:base}); const lease = await store.acquireLease(id,owner,60000,prefix+"_LEASE_"+suffix,base+1000); if (lease.status !== "ACQUIRED") throw new Error("SETUP_LEASE_FAILED:"+lease.status); const moves = [["ACTIVATION_REQUESTED","ACTIVATING"],["ACTIVATING","TRAFFIC_CUTOVER"],["TRAFFIC_CUTOVER","POST_ACTIVATION_HEALTH_CHECK"]] as const; let version = 0; for (const [from,to] of moves) { const r = await store.transition({activationId:id,eventId:prefix+"_MOVE_"+suffix+"_"+version,expectedVersion:version,expectedStatus:from,nextStatus:to,ownerId:owner,fencingToken:lease.fencingToken,actor:"phase310-supervisor-test",now:base+2000+version*1000}); if (!r.updated) throw new Error("SETUP_TRANSITION_FAILED:"+from); version++; } const active = await store.transition({activationId:id,eventId:prefix+"_ACTIVE_"+suffix,expectedVersion:3,expectedStatus:"POST_ACTIVATION_HEALTH_CHECK",nextStatus:"ACTIVE",ownerId:owner,fencingToken:lease.fencingToken,actor:"phase310-supervisor-test",now:base+6000,healthVerdict:"HEALTHY",healthObservedAt:base+5900}); if (!active.updated) throw new Error("SETUP_ACTIVE_FAILED"); await store.releaseLease(id,owner,lease.fencingToken,prefix+"_RELEASE_"+suffix,base+7000); return id; }
  const ids = [await makeActive("01"),await makeActive("02"),await makeActive("03")]; check(ids.length === 3, "Three isolated ACTIVE activation records created.");
  const initial = await Promise.all(ids.map(id => store.get(id))); check(initial.every(x => x?.status === "ACTIVE" && x.version === 4), "All test activations begin ACTIVE at version 4.");
  const router: any = {kind:"noop"}; const service: any = new DeploymentActivationService(undefined,router,undefined,store); const order: string[] = []; const requestedLimits: number[] = [];
  const originalList = service.listHealthCandidatesAfterCursor.bind(service); service.listHealthCandidatesAfterCursor = async (cursor: string | null, limit: number, environmentFilter?: string) => { requestedLimits.push(limit); return originalList(cursor,limit,environmentFilter); };
  const originalObserve = service.observeActivationHealth.bind(service); service.observeActivationHealth = async (id: string, worker: string) => { order.push("health:"+id); return originalObserve(id,worker); };
  const executor: any = {runOnce: async () => { order.push("executor"); return {scanned:0,acted:0,skipped:0,blocked:0,leaseHeld:0,actions:[],blockedReasons:[]}; }};
  const sinks: any = {events:{emit:async () => undefined},audit:{record:async () => undefined}};
  const supervisor = new ReleaseRecoverySupervisor({executor,svc:sinks,workerId:prefix+"_WORKER",intervalMs:60000,activation:service,maxActiveObservationsPerTick:2,activeHealthEnvironmentFilter:env});
  await supervisor.runNow(); const first = supervisor.status().activeHealthPhase;
  check(first !== null && first.scanned === 2 && first.capReached === true, "Supervisor processes no more than the configured batch cap.");
  check(requestedLimits[0] === 3, "Supervisor requests cap plus one row to detect remaining work.");
  check(first?.checkpointPersisted === true && first.checkpointGeneration === null, "First independent activation checkpoint is persisted from generation zero.");
  check(first?.cursorAfter === ids[1] && first.wrapped === false, "First checkpoint cursor stops at the second activation without wrapping.");
  check(order.length === 3 && order[0] === "health:"+ids[0] && order[1] === "health:"+ids[1] && order[2] === "executor", "Health observations execute before the recovery executor.");
  const afterFirst = await Promise.all(ids.map(id => store.get(id))); check(afterFirst.every(x => x?.status === "ACTIVE" && x.version === 4), "UNKNOWN health observations do not change activation status or version.");
  const cp1 = await service.getHealthCheckpoint("deployment-activation-health/"+env); check(cp1?.cursor === ids[1] && cp1.generation === 1, "Durable checkpoint stores the second activation and generation one.");
  order.length = 0; await supervisor.runNow(); const second = supervisor.status().activeHealthPhase;
  check(second !== null && second.scanned === 1 && second.wrapped === true && second.cursorAfter === null, "Remaining activation is processed and the cursor wraps after exhaustion.");
  check(second?.checkpointPersisted === true && second.checkpointGeneration === 1, "Second checkpoint advances from generation one.");
  const cp2 = await service.getHealthCheckpoint("deployment-activation-health/"+env); check(cp2?.cursor === null && cp2.generation === 2, "Wrapped checkpoint is durably stored at generation two.");
  const conflictService: any = new DeploymentActivationService(undefined,router,undefined,store); const conflictScope = "deployment-activation-health/"+env+"_conflict"; const originalSet = conflictService.setHealthCheckpoint.bind(conflictService); let conflictInjected = false; conflictService.setHealthCheckpoint = async (scope: string, generation: number, cursor: string | null) => { if (!conflictInjected) { conflictInjected = true; const external = await originalSet(scope,generation,"EXTERNAL_"+prefix); if (!external) throw new Error("FAILED_TO_INJECT_CHECKPOINT_RACE"); return false; } return originalSet(scope,generation,cursor); };
  const conflictSupervisor = new ReleaseRecoverySupervisor({executor,svc:sinks,workerId:prefix+"_CONFLICT_WORKER",intervalMs:60000,activation:conflictService,maxActiveObservationsPerTick:1,activeHealthEnvironmentFilter:env+"_conflict"});
  await conflictSupervisor.runNow(); const conflictReport = conflictSupervisor.status().activeHealthPhase;
  check(conflictReport?.checkpointConflict === true && conflictReport.checkpointPersisted === false, "Concurrent checkpoint writer is classified as a CAS conflict.");
  check(conflictReport?.checkpointError === null, "Checkpoint conflict is not misreported as a persistence exception.");
  const conflictCheckpoint = await conflictService.getHealthCheckpoint(conflictScope); check(conflictCheckpoint?.cursor === "EXTERNAL_"+prefix && conflictCheckpoint.generation === 1, "Supervisor reloads the external checkpoint instead of overwriting it.");
  const finalRows = await Promise.all(ids.map(id => store.get(id))); check(finalRows.every(x => x?.status === "ACTIVE" && x.version === 4), "All activation records remain ACTIVE after normal scans and checkpoint conflict.");
  const parent = await pg.query<{status:string}>("SELECT status FROM release_deployment_intents WHERE intent_key=$1",[intentKey]); check(parent.rows[0]?.status === "KNOWN_GOOD", "Parent deployment intent remains KNOWN_GOOD.");
  console.log("TEST_PREFIX: "+prefix); console.log("TEST_ACTIVATIONS: "+ids.join(",")); console.log("PHASE310_SUPERVISOR_TESTS: "+passed+" PASS, 0 FAIL");
 } finally { await pg.close(); }
}
main().catch(error => { console.error("FAIL:",error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
