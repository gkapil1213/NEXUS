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
  const url = new URL(raw);
  url.pathname = "/nexus_phase310_test";
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== "55432" || url.pathname !== "/nexus_phase310_test") throw new Error("REFUSING_NON_TEST_DATABASE_CONNECTION");
  return url.toString();
}

async function main(): Promise<void> {
  const pg = new PgClient();
  const prefix = "PH310_TEST_" + randomUUID().replace(/-/g, "");
  const now = Date.now();
  try {
    await pg.connect(testDatabaseUrl());
    const db = new PgAsyncEngine(pg);
    const store = new DeploymentActivationStore(db);
    console.log("PASS: Connected to isolated nexus_phase310_test database.");
    async function insertIntent(key: string, suffix: string): Promise<void> {
      await pg.query("INSERT INTO release_deployment_intents (intent_key, release_id, execution_id, artifact_id, artifact_digest, commit_sha, environment, image_repository, image_tag, image_digest, container_name, container_port, status, created_at, updated_at, deployment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)", [key, prefix + "_REL_" + suffix, prefix + "_EXEC_" + suffix, prefix + "_ART_" + suffix, "sha256:" + "a".repeat(64), "a".repeat(40), "phase310-test", "nexus/phase310-test", "phase310-test", "sha256:" + "c".repeat(64), prefix.toLowerCase() + "_" + suffix.toLowerCase(), 18080, "KNOWN_GOOD", now, now, prefix + "_DEPLOY_" + suffix]);
    }
    const intent1 = prefix + "_INTENT_1";
    const activation1 = prefix + "_ACTIVATION_1";
    const event1 = prefix + "_EVENT_1";
    const idem1 = prefix + "_IDEMPOTENCY_1";
    await insertIntent(intent1, "ONE");
    const first = await store.create({ activationId: activation1, eventId: event1, intentKey: intent1, idempotencyKey: idem1, actor: "phase310-runtime-test", now });
    check(first.created && first.activation.activation_id === activation1 && first.activation.status === "ACTIVATION_REQUESTED" && first.activation.attempt_number === 1, "successful creation returned unexpected activation");
    console.log("PASS: KNOWN_GOOD parent creates ACTIVATION_REQUESTED record and event.");
    const retry = await store.create({ activationId: prefix + "_RETRY_UNUSED", eventId: prefix + "_RETRY_EVENT_UNUSED", intentKey: intent1, idempotencyKey: idem1, actor: "phase310-runtime-test", now: now + 1 });
    check(!retry.created && retry.activation.activation_id === activation1, "idempotent retry did not return original activation");
    console.log("PASS: Idempotent retry returns original activation without creating another.");
    await pg.query("UPDATE release_deployment_intents SET image_digest = $1 WHERE intent_key = $2", ["sha256:" + "b".repeat(64), intent1]);
    let conflictRejected = false;
    try { await store.create({ activationId: prefix + "_CONFLICT_UNUSED", eventId: prefix + "_CONFLICT_EVENT_UNUSED", intentKey: intent1, idempotencyKey: idem1, actor: "phase310-runtime-test", now: now + 2 }); } catch (error) { conflictRejected = String(error).includes("ACTIVATION_IDEMPOTENCY_IDENTITY_CONFLICT"); }
    check(conflictRejected, "changed authoritative parent identity was not rejected for the existing idempotency key");
    console.log("PASS: Changed parent identity is rejected for the same idempotency key.");
    const intent2 = prefix + "_INTENT_2";
    const activation2 = prefix + "_ACTIVATION_2";
    await insertIntent(intent2, "TWO");
    let duplicateEventRejected = false;
    try { await store.create({ activationId: activation2, eventId: event1, intentKey: intent2, idempotencyKey: prefix + "_IDEMPOTENCY_2", actor: "phase310-runtime-test", now: now + 3 }); } catch (error) { duplicateEventRejected = (error as any)?.code === "23505"; }
    check(duplicateEventRejected, "duplicate event ID did not produce the expected PostgreSQL unique-constraint failure");
    const rolledBack = await pg.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM deployment_activations WHERE activation_id = $1", [activation2]);
    check(Number(rolledBack.rows[0]?.count) === 0, "activation row remained after event persistence failure; transaction rollback failed");
    console.log("PASS: Event insert failure rolls back the activation insert.");
    const eventCount = await pg.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM deployment_activation_events WHERE activation_id = $1", [activation1]);
    check(Number(eventCount.rows[0]?.count) === 1, "unexpected event count for successful activation");
    console.log("PASS: Successful activation has exactly one creation event.");
    console.log("TEST_PREFIX: " + prefix);
    console.log("TEST_RECORDS_PRESERVED: parent intents and successful activation/event rows remain as isolated test evidence.");
    console.log("PHASE310_RUNTIME_TESTS: 6 PASS, 0 FAIL");
  } finally { await pg.close(); }
}
main().catch((error) => { console.error("FAIL:", error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
