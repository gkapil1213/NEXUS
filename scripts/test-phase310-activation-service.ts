import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PgClient } from "../src/core/pg-client";
import { PgAsyncEngine } from "../src/core/pg-async-engine";
import { DeploymentActivationStore } from "../src/core/deployment-activation-store";
import { DeploymentActivationService } from "../src/core/deployment-activation-service";

let passed=0;
function check(ok:boolean,message:string):void { if(!ok) throw new Error("ASSERTION_FAILED: "+message); passed++; console.log("PASS: "+message); }
function testUrl():string { const line=readFileSync(resolve(process.cwd(),".env"),"utf8").split(/\r?\n/).find(x=>/^\s*DATABASE_URL\s*=/.test(x)); const raw=process.env.NEXUS_PHASE310_TEST_DATABASE_URL ?? (line?line.replace(/^\s*DATABASE_URL\s*=\s*/,"").trim().replace(/^"|"$/g,""):""); if(!raw) throw new Error("DATABASE_URL_NOT_FOUND"); const u=new URL(raw); u.pathname="/nexus_phase310_test"; if(!["postgres:","postgresql:"].includes(u.protocol)||!["localhost","127.0.0.1"].includes(u.hostname)||u.port!=="55432"||u.pathname!=="/nexus_phase310_test") throw new Error("REFUSING_NON_TEST_DATABASE_CONNECTION"); return u.toString(); }
async function main():Promise<void> {
 const pg=new PgClient(); const prefix="PH310_SERVICE_"+randomUUID().replace(/-/g,""); const base=Date.now()+120000;
 try {
  await pg.connect(testUrl()); const store=new DeploymentActivationStore(new PgAsyncEngine(pg)); console.log("PASS: Connected to isolated nexus_phase310_test.");
  const intentKey=prefix+"_INTENT"; await pg.query("INSERT INTO release_deployment_intents (intent_key,release_id,execution_id,artifact_id,artifact_digest,commit_sha,environment,image_repository,image_tag,image_digest,container_name,container_port,status,created_at,updated_at,deployment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)",[intentKey,prefix+"_REL",prefix+"_EXEC",prefix+"_ART","sha256:"+"a".repeat(64),"a".repeat(40),"phase310-test","nexus/phase310-test","phase310-test","sha256:"+"c".repeat(64),prefix.toLowerCase(),18080,"KNOWN_GOOD",base,base,prefix+"_DEPLOY"]);
  const activationId=prefix+"_ACT"; await store.create({activationId,eventId:prefix+"_CREATE",intentKey,idempotencyKey:prefix+"_IDEM",actor:"phase310-service-test",now:base});
  const setupOwner=prefix+"_SETUP"; const setup=await store.acquireLease(activationId,setupOwner,60000,prefix+"_SETUP_LEASE",base+1000); check(setup.status==="ACQUIRED","Setup lease acquired.");
  const path=[["ACTIVATION_REQUESTED","ACTIVATING"],["ACTIVATING","TRAFFIC_CUTOVER"],["TRAFFIC_CUTOVER","POST_ACTIVATION_HEALTH_CHECK"]] as const; let version=0;
  for(const [from,to] of path){const r=await store.transition({activationId,eventId:prefix+"_MOVE_"+version,expectedVersion:version,expectedStatus:from,nextStatus:to,ownerId:setupOwner,fencingToken:setup.fencingToken,actor:"phase310-service-test",now:base+2000+version*1000}); if(!r.updated) throw new Error("SETUP_TRANSITION_FAILED:"+from); version++;}
  const active=await store.transition({activationId,eventId:prefix+"_ACTIVE",expectedVersion:3,expectedStatus:"POST_ACTIVATION_HEALTH_CHECK",nextStatus:"ACTIVE",ownerId:setupOwner,fencingToken:setup.fencingToken,actor:"phase310-service-test",now:base+6000,healthVerdict:"HEALTHY",healthObservedAt:base+5900}); check(active.updated,"Activation setup reached ACTIVE."); await store.releaseLease(activationId,setupOwner,setup.fencingToken,prefix+"_SETUP_RELEASE",base+7000);
  let routerHealthCalls=0; const router:any={kind:"noop",health:async()=>{routerHealthCalls++;throw new Error("ROUTER_HEALTH_MUST_NOT_BE_CALLED");}}; const service=new DeploymentActivationService(undefined,router,undefined,store);
  const requestRouterCalls={cutover:0,revert:0,resolveActive:0,resolveTarget:0,validateTarget:0,health:0,reconcile:0};
  const requestRouter:any={kind:"noop",cutover:async()=>{requestRouterCalls.cutover++;throw new Error("REQUEST_MUST_NOT_CUTOVER");},revert:async()=>{requestRouterCalls.revert++;throw new Error("REQUEST_MUST_NOT_REVERT");},resolveActive:async()=>{requestRouterCalls.resolveActive++;throw new Error("REQUEST_MUST_NOT_RESOLVE_ACTIVE");},resolveTarget:async()=>{requestRouterCalls.resolveTarget++;throw new Error("REQUEST_MUST_NOT_RESOLVE_TARGET");},validateTarget:async()=>{requestRouterCalls.validateTarget++;throw new Error("REQUEST_MUST_NOT_VALIDATE_TARGET");},health:async()=>{requestRouterCalls.health++;throw new Error("REQUEST_MUST_NOT_CHECK_HEALTH");},reconcile:async()=>{requestRouterCalls.reconcile++;throw new Error("REQUEST_MUST_NOT_RECONCILE");}};
  const requestService=new DeploymentActivationService(undefined,requestRouter,undefined,store);
  const addRequestIntent=async(key:string,status:string,stamp:number)=>pg.query("INSERT INTO release_deployment_intents (intent_key,release_id,execution_id,artifact_id,artifact_digest,commit_sha,environment,image_repository,image_tag,image_digest,container_name,container_port,status,created_at,updated_at,deployment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)",[key,key+"_REL",key+"_EXEC",key+"_ART","sha256:"+"b".repeat(64),"b".repeat(40),"phase310-test","nexus/phase310-test","phase310-test","sha256:"+"d".repeat(64),key.toLowerCase(),18081,status,stamp,stamp,key+"_DEPLOY"]);
  const requestIntentKey=prefix+"_REQUEST_INTENT"; await addRequestIntent(requestIntentKey,"KNOWN_GOOD",base+8000);
  const requestInput={intentKey:requestIntentKey,idempotencyKey:prefix+"_REQUEST_IDEM",actor:"phase310-service-test",now:base+9000};
  const requested=await requestService.requestActivation(requestInput);
  check(requested.status==="REQUESTED"&&requested.activation?.status==="ACTIVATION_REQUESTED"&&requested.activation.version===0,"Independent activation request creates a version-zero ACTIVATION_REQUESTED record.");
  const requestedEvents=await store.listEvents(requested.activation!.activation_id);
  check(requestedEvents.length===1&&requestedEvents[0].event_type==="ACTIVATION_CREATED","New request persists exactly one ACTIVATION_CREATED event.");
  check(requested.activation?.lease_owner===null&&requested.activation?.lease_expires_at===null,"Request creation does not acquire an activation lease.");
  const replay=await requestService.requestActivation({...requestInput,now:base+9100});
  check(replay.status==="EXISTING"&&replay.activation?.activation_id===requested.activation?.activation_id,"Same idempotency key returns the existing activation.");
  const replayEvents=await store.listEvents(requested.activation!.activation_id); const replayRows=await store.listByIntent(requestIntentKey);
  check(replayEvents.length===1&&replayRows.length===1,"Idempotent replay creates no duplicate activation or event.");
  const second=await requestService.requestActivation({...requestInput,idempotencyKey:prefix+"_REQUEST_IDEM_2",now:base+9200});
  const requestRows=await store.listByIntent(requestIntentKey);
  check(second.status==="REQUESTED"&&second.activation?.activation_id!==requested.activation?.activation_id&&requestRows.length===2,"A distinct idempotency key creates a separate activation attempt.");
  const missingRequest=await requestService.requestActivation({intentKey:prefix+"_MISSING_INTENT",idempotencyKey:prefix+"_MISSING_IDEM",actor:"phase310-service-test",now:base+9300});
  check(missingRequest.status==="BLOCKED"&&missingRequest.reason==="DEPLOYMENT_INTENT_NOT_FOUND"&&missingRequest.activation===null,"Missing parent intent fails closed.");
  const failedIntentKey=prefix+"_FAILED_INTENT"; await addRequestIntent(failedIntentKey,"FAILED",base+9400);
  const failedRequest=await requestService.requestActivation({intentKey:failedIntentKey,idempotencyKey:prefix+"_FAILED_IDEM",actor:"phase310-service-test",now:base+9500});
  check(failedRequest.status==="BLOCKED"&&failedRequest.reason==="DEPLOYMENT_NOT_KNOWN_GOOD: FAILED"&&failedRequest.activation===null,"Non-KNOWN_GOOD parent intent fails closed.");
  const missingStoreService=new DeploymentActivationService(undefined,requestRouter);
  const missingStoreRequest=await missingStoreService.requestActivation(requestInput);
  check(missingStoreRequest.status==="BLOCKED"&&missingStoreRequest.reason==="ACTIVATION_STORE_UNAVAILABLE","Missing activation store blocks request creation.");
  check(Object.values(requestRouterCalls).every(count=>count===0),"Request creation invokes no traffic-router operation.");
  const before=await store.get(activationId); const result=await service.observeActivationHealth(activationId,prefix+"_OBSERVER"); const after=await store.get(activationId); const events=await store.listEvents(activationId);
  check(result.status==="OBSERVED"&&result.verdict==="UNKNOWN"&&result.reason==="TARGET_BINDING_NOT_VERIFIED","Service records UNKNOWN when target binding cannot be verified.");
  check(routerHealthCalls===0,"Router health method was never called.");
  check(before?.status===after?.status&&before?.version===after?.version&&after?.status==="ACTIVE","Health observation does not mutate activation status or version.");
  check(after?.lease_owner===null&&after?.lease_expires_at===null,"Service finally block releases its observation lease.");
  const healthEvent=events.find((e:any)=>e.event_type==="HEALTH_OBSERVED"); const evidence=JSON.parse(String(healthEvent?.evidence)); check(!!healthEvent&&evidence.verdict==="UNKNOWN"&&evidence.detail.routerHealthCallMade===false,"UNKNOWN observation and no-router-call evidence persisted.");
  check(events[events.length-1]?.event_type==="ACTIVATION_LEASE_RELEASED","Lease release is independently recorded in the event log.");
  const missing=new DeploymentActivationService(undefined,router); const missingResult=await missing.observeActivationHealth(activationId,prefix+"_NO_STORE"); check(missingResult.status==="BLOCKED"&&missingResult.reason==="ACTIVATION_STORE_UNAVAILABLE","Missing activation store fails closed.");
  const original=store.recordHealthObservation.bind(store); let takeoverToken=0; (store as any).recordHealthObservation=async(input:any)=>{await pg.query("UPDATE deployment_activations SET lease_expires_at=$1 WHERE activation_id=$2",[Date.now()-1,activationId]); const takeover=await store.acquireLease(activationId,prefix+"_INTRUDER",30000,prefix+"_TAKEOVER_EVENT",Date.now()); if(takeover.status!=="ACQUIRED") throw new Error("TEST_TAKEOVER_FAILED"); takeoverToken=takeover.fencingToken; return original(input);};
  const stale=await service.observeActivationHealth(activationId,prefix+"_STALE_OBSERVER"); (store as any).recordHealthObservation=original; const afterStale=await store.get(activationId);
  check(stale.status==="BLOCKED"&&stale.reason==="HEALTH_OBSERVATION_FENCED_OR_STALE","Stale observer is rejected after a competing lease takeover.");
  check(afterStale?.status==="ACTIVE"&&afterStale.version===4&&afterStale.lease_owner===prefix+"_INTRUDER","Stale observer cannot mutate activation or release the new owner lease.");
  const intruderReleased=await store.releaseLease(activationId,prefix+"_INTRUDER",takeoverToken,prefix+"_INTRUDER_RELEASE",Date.now()); check(intruderReleased,"Test cleanup releases the competing lease with its current fencing token.");
  const guardIntentReads={count:0};
  const guardIntents:any={getAuthoritative:async()=>{guardIntentReads.count++;throw new Error("LEGACY_INTENT_READ_MUST_NOT_OCCUR");}};
  const guardService=new DeploymentActivationService(guardIntents,requestRouter,undefined,store);
  const guardBefore=await store.get(activationId); const guardEventsBefore=await store.listEvents(activationId);
  const guardParentBefore=await pg.query<{status:string}>("SELECT status FROM release_deployment_intents WHERE intent_key=$1",[intentKey]);
  const legacyActivation=await guardService.activate(intentKey,prefix+"_LEGACY_ACTIVATE");
  check(legacyActivation.status==="BLOCKED"&&legacyActivation.reason==="INDEPENDENT_ACTIVATION_PATH_REQUIRED"&&legacyActivation.cutover.attempted===false,"Legacy activate is blocked before cutover.");
  const legacyRollback=await guardService.rollback(intentKey,prefix+"_LEGACY_ROLLBACK");
  check(legacyRollback.status==="BLOCKED"&&legacyRollback.reason==="INDEPENDENT_ROLLBACK_PATH_REQUIRED"&&legacyRollback.cutover.attempted===false,"Legacy rollback is blocked before revert.");
  const legacyHealth=await guardService.observeActiveHealth(intentKey,prefix+"_LEGACY_HEALTH");
  check(legacyHealth.status==="BLOCKED"&&legacyHealth.reason==="LEGACY_INTENT_HEALTH_PATH_DISABLED","Legacy intent health observation is blocked.");
  const guardAfter=await store.get(activationId); const guardEventsAfter=await store.listEvents(activationId);
  const guardParentAfter=await pg.query<{status:string}>("SELECT status FROM release_deployment_intents WHERE intent_key=$1",[intentKey]);
  check(guardIntentReads.count===0,"Legacy guards execute before reading the release intent.");
  check(Object.values(requestRouterCalls).every(count=>count===0),"Legacy guards invoke zero traffic-router operations.");
  check(guardBefore?.status===guardAfter?.status&&guardBefore?.version===guardAfter?.version&&guardBefore?.status==="ACTIVE","Legacy guards leave the independent activation record unchanged.");
  check(guardEventsBefore.length===guardEventsAfter.length,"Legacy guards append no activation events.");
  check(guardParentBefore.rows[0]?.status===guardParentAfter.rows[0]?.status&&guardParentAfter.rows[0]?.status==="KNOWN_GOOD","Legacy guards leave the parent deployment intent unchanged.");
  const parent=await pg.query<{status:string}>("SELECT status FROM release_deployment_intents WHERE intent_key=$1",[intentKey]); check(parent.rows[0]?.status==="KNOWN_GOOD","Parent deployment outcome remains KNOWN_GOOD.");
  console.log("TEST_PREFIX: "+prefix); console.log("PHASE310_SERVICE_TESTS: "+passed+" PASS, 0 FAIL");
 } finally {await pg.close();}
}
main().catch(e=>{console.error("FAIL:",e instanceof Error?e.message:String(e));process.exitCode=1;});
