import assert from "node:assert/strict";
import Database from "better-sqlite3";

import type { AsyncNexusEngine } from "../src/core/db";
import type { ReleaseIntentStatus } from "../src/core/execution-store";
import { ExecutionStore } from "../src/core/execution-store";
import { SQLiteEngine, SQLiteAsyncEngine } from "../src/core/sqlite-engine";
import { ReleaseDeploymentIntentService } from "../src/core/release-deployment-intent";

const EXPECTED_ERROR =
  "REC-01: shared persistence requires the PostgreSQL async intent backend; SQLite fallback is forbidden";

function makeSQLiteHarness() {
  const rawDb = new Database(":memory:");
  const sqlite = SQLiteEngine.fromDatabase(rawDb);

  return {
    sqlite,
    store: new ExecutionStore(sqlite),
    close: () => rawDb.close(),
  };
}

async function testNoAsyncBackend() {
  const h = makeSQLiteHarness();

  try {
    const service = new ReleaseDeploymentIntentService(h.store, "shared");

    await assert.rejects(
      service.getAuthoritative("rec01-no-backend"),
      (error: unknown) =>
        error instanceof Error && error.message === EXPECTED_ERROR,
    );

    console.log("PASS: shared mode rejects missing async backend");
  } finally {
    h.close();
  }
}

async function testSQLiteAsyncBackend() {
  const h = makeSQLiteHarness();

  try {
    const sqliteAsync = new SQLiteAsyncEngine(h.sqlite);
    const store = new ExecutionStore(h.sqlite, sqliteAsync);
    const service = new ReleaseDeploymentIntentService(store, "shared");

    await assert.rejects(
      service.getAuthoritative("rec01-sqlite-async"),
      (error: unknown) =>
        error instanceof Error && error.message === EXPECTED_ERROR,
    );

    console.log("PASS: shared mode rejects SQLite async backend");
  } finally {
    h.close();
  }
}

async function testFakePostgresBackend() {
  const h = makeSQLiteHarness();
  const recordedSql: string[] = [];
  const recordedParams: unknown[][] = [];

  const fakePostgres: AsyncNexusEngine = {
    kind: "postgres",

    prepareAsync(sql) {
      recordedSql.push(sql);

      return {
        run: async () => ({
          changes: 0,
          lastInsertRowid: 0,
        }),
        get: async <T = unknown>(...params: unknown[]) => {
          recordedParams.push(params);
          return undefined as T | undefined;
        },
        all: async <T = unknown>() => [] as T[],
      };
    },

    execAsync: async () => {
      throw new Error("Unexpected execAsync call");
    },

    transactionAsync: async <T>(
      _fn: (tx: AsyncNexusEngine) => Promise<T>,
    ): Promise<T> => {
      throw new Error("Unexpected transaction call");
    },
  };

  try {
    const store = new ExecutionStore(h.sqlite, fakePostgres);
    const service = new ReleaseDeploymentIntentService(store, "shared");

    const result = await service.getAuthoritative("rec01-fake-pg");

    assert.equal(result, undefined);
    assert.equal(recordedSql.length, 1);
    assert.equal(recordedParams.length, 1);
    assert.equal(recordedParams[0][0], "rec01-fake-pg");

    assert.match(
      recordedSql[0].replace(/\s+/g, " ").trim(),
      /^SELECT \* FROM release_deployment_intents WHERE intent_key = \?$/,
    );

    console.log("PASS: shared mode routes read through fake PostgreSQL");
  } finally {
    h.close();
  }
}

function makeSQLCaptureBackend(
  updates: Array<{ sql: string; params: unknown[] }>,
): AsyncNexusEngine {
  return {
    kind: "postgres",

    prepareAsync(sql) {
      return {
        run: async (...params: unknown[]) => {
          if (/^\s*UPDATE\s+release_deployment_intents/i.test(sql)) {
            updates.push({ sql, params });
          }

          return {
            changes: 1,
            lastInsertRowid: 0,
          };
        },

        get: async <T = unknown>() => undefined as T | undefined,

        all: async <T = unknown>() => [] as T[],
      };
    },

    execAsync: async () => {
      throw new Error("Unexpected execAsync call");
    },

    transactionAsync: async <T>(
      _fn: (tx: AsyncNexusEngine) => Promise<T>,
    ): Promise<T> => {
      throw new Error("Unexpected transaction call");
    },
  };
}

function normalized(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

async function testPostgresDecisionMetadata() {
  const h = makeSQLiteHarness();
  const updates: Array<{ sql: string; params: unknown[] }> = [];

  try {
    const fakePostgres = makeSQLCaptureBackend(updates);
    const store = new ExecutionStore(h.sqlite, fakePostgres);

    const intentKey = "rec01-decision-metadata";
    const decision = "RETRY_WITH_BACKOFF";
    const decisionAt = 1_800_000_000_123;

    await store.updateReleaseIntentStatusAsync(
      intentKey,
      "DEPLOYING",
      {
        lastRecoveryDecision: decision,
        lastRecoveryDecisionAt: decisionAt,
      },
    );

    assert.equal(updates.length, 1);

    const update = updates[0];
    const sql = normalized(update.sql);

    assert.match(sql, /last_recovery_decision = COALESCE\(\?, last_recovery_decision\)/);
    assert.match(sql, /last_recovery_decision_at = COALESCE\(\?, last_recovery_decision_at\)/);

    assert.equal(update.params[0], "DEPLOYING");
    assert.equal(update.params[14], decision);
    assert.equal(update.params[15], decisionAt);
    assert.equal(update.params[17], intentKey);

    console.log("PASS: PostgreSQL normal transition captures recovery decision and timestamp");
  } finally {
    h.close();
  }
}

async function testPostgresOwnedDecisionMetadata() {
  const h = makeSQLiteHarness();
  const updates: Array<{ sql: string; params: unknown[] }> = [];

  try {
    const fakePostgres = makeSQLCaptureBackend(updates);
    const store = new ExecutionStore(h.sqlite, fakePostgres);

    const intentKey = "rec01-owned-decision-metadata";
    const workerId = "rec01-test-worker";
    const decision = "RECONCILE_PROVIDER_STATE";
    const decisionAt = 1_800_000_000_456;
    const expectedStatuses: ReleaseIntentStatus[] = [
      "PENDING",
      "AUTHORIZED",
    ];

    const result = await store.updateReleaseIntentStatusIfOwnedAsync(
      intentKey,
      "DEPLOYING",
      workerId,
      {
        lastRecoveryDecision: decision,
        lastRecoveryDecisionAt: decisionAt,
      },
      expectedStatuses,
    );

    assert.equal(result.updated, true);
    assert.equal(result.intent, undefined);
    assert.equal(updates.length, 1);

    const update = updates[0];
    const sql = normalized(update.sql);

    assert.match(sql, /last_recovery_decision = COALESCE\(\?, last_recovery_decision\)/);
    assert.match(sql, /last_recovery_decision_at = COALESCE\(\?, last_recovery_decision_at\)/);

    assert.match(sql, /AND leased_by = \?/);
    assert.match(sql, /AND lease_expires_at IS NOT NULL/);
    assert.match(sql, /AND lease_expires_at > \?/);
    assert.match(sql, /AND status IN \(\?,\s*\?\)/);

    assert.equal(update.params[0], "DEPLOYING");
    assert.equal(update.params[14], decision);
    assert.equal(update.params[15], decisionAt);
    assert.equal(update.params[17], intentKey);
    assert.equal(update.params[18], workerId);
    assert.equal(update.params[20], "DEPLOYING");
    assert.deepEqual(update.params.slice(21), expectedStatuses);

    console.log("PASS: PostgreSQL owned transition persists metadata and preserves lease/status fencing");
  } finally {
    h.close();
  }
}

async function main() {
  await testNoAsyncBackend();
  await testSQLiteAsyncBackend();
  await testFakePostgresBackend();
  await testPostgresDecisionMetadata();
  await testPostgresOwnedDecisionMetadata();

  console.log("\nREC-01 isolated authority tests: 5/5 PASS");
  console.log("No real PostgreSQL connection was opened.");
  console.log("No database schema or persistent data was modified.");
}

main().catch((error: unknown) => {
  console.error("REC-01 isolated authority tests FAILED");
  console.error(error);
  process.exitCode = 1;
});
