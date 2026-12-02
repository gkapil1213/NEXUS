import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PgClient } from "../src/core/pg-client";
import { PgAsyncEngine } from "../src/core/pg-async-engine";
import { DeploymentActivationStore } from "../src/core/deployment-activation-store";
function check(ok: boolean, message: string): void { if (!ok) throw new Error("ASSERTION_FAILED: " + message); }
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
  const activationId = "PH310_TEST_3bb6cae366854c7f97a28bc0f49eef96_ACTIVATION_1";
  try {
    await pg.connect(testDatabaseUrl());
    const store = new DeploymentActivationStore(new PgAsyncEngine(pg));
    console.log("PASS: Connected to isolated nexus_phase310_test database.");
    const before = await pg.query<{status:string; fencing_token:string; lease_expires_at:string|null}>("SELECT status, fencing_token::text, lease_expires_at::text FROM deployment_activations WHERE activation_id = $1", [activationId]);
    const initial = before.rows[0]; if (!initial) throw new Error("TEST_ACTIVATION_NOT_FOUND");
    check(initial.status === "ACTIVATION_REQUESTED", "test activation is not in expected initial status");
    const eventCountBefore = await pg.query<{count:string}>("SELECT COUNT(*)::text AS count FROM deployment_activation_events WHERE activation_id = $1", [activationId]);
    const baseNow = Math.max(Date.now() + 86400000, Number(initial.lease_expires_at ?? 0) + 10000);
    const ownerA = "PH310_LEASE_OWNER_A"; const ownerB = "PH310_LEASE_OWNER_B"; const ownerC = "PH310_LEASE_OWNER_C";
    const first = await store.acquireLease(activationId, ownerA, 1000, "PH310_LEASE_ACQUIRE_A_" + randomUUID(), baseNow);
    if (first.status !== "ACQUIRED") throw new Error("EXPECTED_OWNER_A_ACQUIRED_GOT_" + first.status);
    const tokenA = first.fencingToken;
    console.log("PASS: First owner acquires lease and receives fencing token.");
    const sameOwner = await store.acquireLease(activationId, ownerA, 2000, "PH310_LEASE_RENEW_A_" + randomUUID(), baseNow + 100);
    if (sameOwner.status !== "ALREADY_OWNED") throw new Error("EXPECTED_ALREADY_OWNED_GOT_" + sameOwner.status);
    check(sameOwner.fencingToken === tokenA && sameOwner.leaseExpiresAt === baseNow + 2100, "same-owner renewal changed token or returned wrong expiry");
    console.log("PASS: Same owner renews lease without changing fencing token.");
    const competing = await store.acquireLease(activationId, ownerB, 1000, "PH310_LEASE_COMPETE_" + randomUUID(), baseNow + 200);
    check(competing.status === "OWNERSHIP_HELD", "competing owner was not rejected while lease active");
    console.log("PASS: Competing owner cannot take an unexpired lease.");
    check(await store.renewLease(activationId, ownerA, tokenA, 3000, baseNow + 300), "valid owner lease renewal failed");
    console.log("PASS: Current owner renews lease with matching fencing token.");
    check(!(await store.renewLease(activationId, ownerB, tokenA, 1000, baseNow + 400)), "wrong owner renewed lease");
    console.log("PASS: Wrong owner cannot renew lease.");
    const takeover = await store.acquireLease(activationId, ownerB, 3000, "PH310_LEASE_TAKEOVER_B_" + randomUUID(), baseNow + 4000);
    if (takeover.status !== "ACQUIRED") throw new Error("EXPECTED_OWNER_B_TAKEOVER_GOT_" + takeover.status);
    const tokenB = takeover.fencingToken;
    check(tokenB === tokenA + 1, "fencing token did not increase exactly once on expired-lease takeover");
    console.log("PASS: Expired lease takeover increments fencing token.");
    check(!(await store.renewLease(activationId, ownerA, tokenA, 1000, baseNow + 4100)), "stale owner renewed after takeover");
    check(!(await store.releaseLease(activationId, ownerA, tokenA, "PH310_LEASE_STALE_RELEASE_" + randomUUID(), baseNow + 4200)), "stale owner released newer lease");
    console.log("PASS: Stale owner cannot renew or release after fencing-token change.");
    check(!(await store.releaseLease(activationId, ownerB, tokenB, "PH310_LEASE_EXPIRED_RELEASE_" + randomUUID(), baseNow + 7000)), "expired owner release was not rejected");
    console.log("PASS: Expired owner cannot release its expired lease.");
    const finalTakeover = await store.acquireLease(activationId, ownerC, 3000, "PH310_LEASE_TAKEOVER_C_" + randomUUID(), baseNow + 7100);
    if (finalTakeover.status !== "ACQUIRED") throw new Error("EXPECTED_OWNER_C_TAKEOVER_GOT_" + finalTakeover.status);
    check(finalTakeover.fencingToken === tokenB + 1, "second takeover did not increment fencing token");
    check(await store.releaseLease(activationId, ownerC, finalTakeover.fencingToken, "PH310_LEASE_VALID_RELEASE_" + randomUUID(), baseNow + 7200), "current unexpired owner could not release lease");
    console.log("PASS: Current unexpired owner releases lease successfully.");
    const after = await pg.query<{lease_owner:string|null; lease_expires_at:string|null; fencing_token:string; status:string}>("SELECT lease_owner, lease_expires_at::text, fencing_token::text, status FROM deployment_activations WHERE activation_id = $1", [activationId]);
    const finalRow = after.rows[0]; if (!finalRow) throw new Error("TEST_ACTIVATION_DISAPPEARED");
    check(finalRow.lease_owner === null && finalRow.lease_expires_at === null, "lease fields were not cleared after valid release");
    check(Number(finalRow.fencing_token) === tokenB + 1, "final fencing token is incorrect");
    check(finalRow.status === "ACTIVATION_REQUESTED", "lease lifecycle unexpectedly changed activation status");
    const eventCountAfter = await pg.query<{count:string}>("SELECT COUNT(*)::text AS count FROM deployment_activation_events WHERE activation_id = $1", [activationId]);
    check(Number(eventCountAfter.rows[0]?.count) - Number(eventCountBefore.rows[0]?.count) === 4, "expected exactly four lease acquisition/release events");
    console.log("PASS: Final lease state, fencing token, activation status and event count verified.");
    console.log("TEST_ACTIVATION: " + activationId);
    console.log("TEST_RECORDS_PRESERVED: lease events remain as isolated PostgreSQL evidence.");
    console.log("PHASE310_LEASE_TESTS: 9 PASS, 0 FAIL");
  } finally { await pg.close(); }
}
main().catch((error) => { console.error("FAIL:", error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
