import fs from "node:fs";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";

import { SQLiteEngine } from "../src/core/sqlite-engine";
import { ExecutionStore } from "../src/core/execution-store";
import { PgClient } from "../src/core/pg-client";
import { PgAsyncEngine } from "../src/core/pg-async-engine";
import {
  ReleaseDeploymentIntentService,
  type ReleaseIntentInput,
} from "../src/core/release-deployment-intent";

function readEnvFile(): Record<string, string> {
  const file = fs.readFileSync(".env", "utf8");
  const values: Record<string, string> = {};

  for (const rawLine of file.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const normalized = line.startsWith("export ")
      ? line.slice(7).trim()
      : line;

    const separator = normalized.indexOf("=");
    if (separator < 1) continue;

    const key = normalized.slice(0, separator).trim();
    let value = normalized.slice(separator + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    values[key] = value;
  }

  return values;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function makeInput(runId: string, environment: string, suffix: string): ReleaseIntentInput {
  return {
    intentKind: "DEPLOY",
    releaseId: `rec01-release-${runId}-${suffix}`,
    executionId: `rec01-execution-${runId}-${suffix}`,
    attemptId: `rec01-attempt-${runId}-${suffix}`,
    artifactId: `rec01-artifact-${runId}-${suffix}`,
    artifactDigest: `sha256:artifact-${runId}-${suffix}`,
    commitSha: `rec01-commit-${runId}-${suffix}`,
    environment,
    projectId: `rec01-project-${runId}`,
    imageRepository: "rec01-test/recovery-integration",
    imageTag: runId,
    imageId: null,
    imageDigest: `sha256:image-${runId}-${suffix}`,
    containerName: `rec01-container-${suffix}`,
    containerPort: 8080,
  };
}

async function main(): Promise<void> {
  const env = readEnvFile();

  assert(
    env.NEXUS_PERSISTENCE_MODE === "shared",
    "Expected NEXUS_PERSISTENCE_MODE=shared in .env",
  );

  const configuredUrl = env.DATABASE_URL;
  assert(configuredUrl, "DATABASE_URL is missing from .env");

  const sourceUrl = new URL(configuredUrl);

  assert(
    sourceUrl.protocol === "postgres:" || sourceUrl.protocol === "postgresql:",
    "DATABASE_URL must use PostgreSQL",
  );
  assert(
    sourceUrl.hostname === "localhost" || sourceUrl.hostname === "127.0.0.1",
    "Safety stop: DATABASE_URL host is not localhost",
  );
  assert(sourceUrl.port === "55432", "Safety stop: unexpected PostgreSQL port");
  assert(sourceUrl.pathname === "/nexus", "Safety stop: expected source database /nexus");

  const testUrl = new URL(sourceUrl.toString());
  testUrl.pathname = "/nexus_rec01_test";

  const runId = `${Date.now()}-${randomUUID()}`;
  const environment = `rec01-isolated-${runId}`;
  const trackedKeys = new Set<string>();

  let pg: PgClient | undefined;
  let sqlite: SQLiteEngine | undefined;
  let passed = 0;
  let failed = 0;
  let primaryError: unknown;

  const recordPass = (label: string): void => {
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  const check = (condition: unknown, message: string): void => {
    assert(condition, message);
  };

  try {
    // In-memory SQLite is only the required synchronous engine.
    // Shared-mode authoritative methods must use the PostgreSQL async engine.
    const memoryDb = new Database(":memory:");
    sqlite = SQLiteEngine.fromDatabase(memoryDb);

    pg = new PgClient();
    await pg.connect(testUrl.toString());

    const identity = await pg.query(
      "SELECT current_database() AS db, current_user AS role",
    );

    check(
      identity.rows[0]?.db === "nexus_rec01_test",
      "Connected database identity did not match nexus_rec01_test",
    );

    console.log("Connected to the isolated PostgreSQL test database.");
    console.log("Database credentials and connection URL are not displayed.");

    const pgEngine = new PgAsyncEngine(pg);
    const store = new ExecutionStore(sqlite, pgEngine);
    const service = new ReleaseDeploymentIntentService(store, "shared");

    const firstInput = makeInput(runId, environment, "first");
    const firstKey = service.computeKey(firstInput);
    trackedKeys.add(firstKey);

    // 1. Insert through the authoritative shared-mode service.
    const first = await service.getOrCreateAuthoritative(firstInput);

    check(first.created === true, "First intent creation should report created=true");
    check(first.intent.intentKey === firstKey, "Created intent key mismatch");
    check(
      first.intent.status === "DEPLOYMENT_INTENT_CREATED",
      "Unexpected initial intent status",
    );
    recordPass("shared-mode authoritative insert reaches PostgreSQL");

    // 2. Read the same record through the authoritative service.
    const readBack = await service.getAuthoritative(firstKey);

    check(readBack, "Inserted intent could not be read back");
    check(readBack.intentKey === firstKey, "Read-back intent key mismatch");
    check(readBack.releaseId === firstInput.releaseId, "Read-back release ID mismatch");
    recordPass("authoritative read returns the PostgreSQL record");

    // 3. Exact retry must not create another record.
    const retry = await service.getOrCreateAuthoritative(firstInput);

    check(retry.created === false, "Exact retry should report created=false");
    check(retry.intent.intentKey === firstKey, "Retry returned a different intent key");
    recordPass("idempotent retry reuses the existing PostgreSQL intent");

    // 4. Reuse the same key with a changed immutable field.
    // This directly tests the store's conflict result, which the current
    // service return type does not explicitly expose.
    const conflictResult = await store.createReleaseIntentIdempotentAsync({
      ...first.intent,
      artifactId: `${first.intent.artifactId}-conflicting-value`,
    } as any);

    check(conflictResult.created === false, "Conflicting retry unexpectedly inserted a row");
    check(conflictResult.conflict === true, "Immutable-field conflict was not reported");

    const afterConflict = await service.getAuthoritative(firstKey);
    check(
      afterConflict?.artifactId === firstInput.artifactId,
      "Conflicting retry changed the original artifact ID",
    );
    recordPass("immutable-field conflict is reported without overwriting the original row");

    // 5. Persist recovery-decision metadata through the normal PG transition.
    const decisionAt = Date.now();
    const transitioned = await service.transitionAuthoritative(
      firstKey,
      "DEPLOYING",
      {
        lastRecoveryDecision: "REC01_POSTGRES_INTEGRATION_TEST",
        lastRecoveryDecisionAt: decisionAt,
      },
    );

    check(transitioned, "Status transition returned no intent");

    const afterTransition = await service.getAuthoritative(firstKey);
    check(afterTransition?.status === "DEPLOYING", "DEPLOYING status was not persisted");
    check(
      afterTransition?.lastRecoveryDecision === "REC01_POSTGRES_INTEGRATION_TEST",
      "Recovery decision metadata was not persisted",
    );
    check(
      afterTransition?.lastRecoveryDecisionAt === decisionAt,
      "Recovery decision timestamp was not persisted",
    );
    recordPass("PostgreSQL transition persists recovery decision and timestamp");

    // 6. Verify recoverable and status-specific reads.
    const recoverable = await service.listRecoverableAuthoritative();
    check(
      recoverable.some((item) => item.intentKey === firstKey),
      "DEPLOYING intent missing from recoverable list",
    );

    const deploying = await service.listByStatusAuthoritative("DEPLOYING");
    check(
      deploying.some((item) => item.intentKey === firstKey),
      "DEPLOYING intent missing from status-specific list",
    );
    recordPass("recoverable and status-specific reads return the PostgreSQL intent");

    // 7. Create a second active intent in the same isolated environment.
    const secondInput = makeInput(runId, environment, "second");
    const secondKey = service.computeKey(secondInput);
    trackedKeys.add(secondKey);

    const second = await service.getOrCreateAuthoritative(secondInput);
    check(second.created === true, "Second intent should be newly created");

    const hasOtherActive = await service.hasActiveIntentForEnvironmentAuthoritative(
      environment,
      firstKey,
    );
    check(
      hasOtherActive === true,
      "Environment query did not detect the second active intent",
    );

    const excludingBoth = await service.hasActiveIntentForEnvironmentAuthoritative(
      environment,
      secondKey,
    );
    check(
      excludingBoth === true,
      "Environment query should still detect the first active intent",
    );
    recordPass("environment query detects another active intent and respects exclusion");

    // 8. Once the second intent becomes terminal, it should no longer block.
    await service.transitionAuthoritative(secondKey, "FAILED", {
      failureReason: "REC01 isolated test terminal state",
    });

    const afterTerminal = await service.hasActiveIntentForEnvironmentAuthoritative(
      environment,
      firstKey,
    );
    check(
      afterTerminal === false,
      "Terminal second intent still appears active in environment query",
    );
    recordPass("environment query excludes terminal intents");

    // 9. Verify cancellation request and acknowledgment persistence.
    const requested = await service.requestCancellationAuthoritative(firstKey);
    check(requested === true, "Cancellation request was not recorded");

    const acknowledged = await service.acknowledgeCancellationAuthoritative(firstKey);
    check(acknowledged === true, "Cancellation acknowledgment was not recorded");

    const afterCancellation = await service.getAuthoritative(firstKey);
    check(
      typeof afterCancellation?.cancelRequestedAt === "number",
      "Cancellation request timestamp missing",
    );
    check(
      typeof afterCancellation?.cancelAcknowledgedAt === "number",
      "Cancellation acknowledgment timestamp missing",
    );
    recordPass("cancellation request and acknowledgment persist in PostgreSQL");

    console.log("");
    console.log("REC-01 PostgreSQL integration checks completed.");
  } catch (error) {
    failed += 1;
    primaryError = error;
    console.error("FAIL:", error instanceof Error ? error.message : error);
  } finally {
    // Delete only keys computed and tracked by this test run.
    if (pg && trackedKeys.size > 0) {
      try {
        const keys = [...trackedKeys];

        await pg.query(
          "DELETE FROM release_deployment_intents WHERE intent_key = ANY($1::text[])",
          [keys],
        );

        const remaining = await pg.query(
          "SELECT COUNT(*)::int AS count FROM release_deployment_intents WHERE intent_key = ANY($1::text[])",
          [keys],
        );

        check(
          Number(remaining.rows[0]?.count ?? -1) === 0,
          "Test-owned intent rows remain after cleanup",
        );

        recordPass("cleanup removed only this run's tracked intent records");
      } catch (cleanupError) {
        failed += 1;
        console.error(
          "CLEANUP FAILURE:",
          cleanupError instanceof Error ? cleanupError.message : cleanupError,
        );
      }
    }

    try {
      if (pg) await pg.close();
    } catch (closeError) {
      failed += 1;
      console.error("PostgreSQL close failure:", closeError);
    }

    try {
      sqlite?.close();
    } catch (closeError) {
      failed += 1;
      console.error("SQLite close failure:", closeError);
    }
  }

  console.log("");
  console.log("========== REC-01 POSTGRESQL TEST SUMMARY ==========");
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);

  if (primaryError || failed > 0) {
    process.exitCode = 1;
    console.log("RESULT: FAIL");
  } else {
    console.log("RESULT: PASS");
  }

  console.log("Database retained: nexus_rec01_test");
  console.log("Table and indexes retained.");
  console.log("No schema bootstrap or database drop was performed.");
}

main().catch((error) => {
  console.error("FATAL:", error);
  process.exitCode = 1;
});
