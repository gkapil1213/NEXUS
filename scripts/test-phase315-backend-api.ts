// scripts/test-phase315-backend-api.ts
// Phase 315 Stage 2: backend API readiness — real kernel + temp SQLite + real HTTP.
// Verifies the new authenticated endpoints exist, require auth, and enforce roles.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NexusKernel, type KernelServices } from "../src/core/kernel";
import { createHttpApp } from "../src/server/http";
import { IdempotencyStore, type IdempotencyBackend } from "../src/server/idempotency";
import type { Server } from "node:http";
import { resetEngineForTesting } from "../src/core/db";
import { createUserRecord, toPublicUser } from "../src/core/security";
import type { PublicUser } from "../src/core/types";

let pass = 0, fail = 0;
function ok(id: string, cond: boolean, msg: string): void {
  if (cond) { pass++; console.log(`PASS: ${id} ${msg}`); }
  else { fail++; console.error(`FAIL: ${id} ${msg}`); console.error("LAST:", JSON.stringify((globalThis as any).__p315 ?? null)); }
}

interface Harness { base: string; services: KernelServices; rawDb: any; dbPath: string; stateDir: string; server: Server; shutdown: () => Promise<void>; }

async function bootHarness(): Promise<Harness> {
  const dbDir = mkdtempSync(join(tmpdir(), "nexus-p315-db-"));
  const stateDir = mkdtempSync(join(tmpdir(), "nexus-p315-state-"));
  const dbPath = join(dbDir, "p315.sqlite");
  resetEngineForTesting();
  process.env.NEXUS_DB_PATH = dbPath;
  process.env.NEXUS_PERSISTENCE_ENGINE = "sqlite";
  process.env.NEXUS_STATE_DIR = stateDir;
  process.env.NEXUS_ENVELOPE_HMAC_PROVIDER = "env";
  process.env.NEXUS_ENVELOPE_HMAC_KID = "p315-test-kid";
  process.env.NEXUS_ENVELOPE_HMAC_KEY_HEX = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
  delete process.env.NEXUS_ENVELOPE_HMAC_KEYS_JSON;

  const kernel = new NexusKernel();
  const services = await kernel.boot();
  const store: any = (services as any).executionStore;
  const rawDb: any = store && typeof store === "object" ? (store as any).db : undefined;
  if (!rawDb) throw new Error("p315 harness: executionStore.db unavailable");
  const idempotency = new IdempotencyStore(rawDb);
  const app = createHttpApp({
    services, idempotency, kernelHealth: () => kernel.health(), accessLog: false, requestTimeoutMs: 5000,
    rateLimit: { enabled: true, policies: {
      read: { windowMs: 60000, max: 10000 },
      "auth-fail": { windowMs: 60000, max: 10000 },
      control: { windowMs: 60000, max: 10000 },
    } },
  });
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", () => resolve()); server.once("error", (e) => reject(e)); });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;
  let stopped = false;
  const shutdown = async () => {
    if (stopped) return; stopped = true;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { await kernel.shutdown({ finalRecoveryPass: false } as any); } catch {}
    try { (services.engine as any).close?.(); } catch {}
    resetEngineForTesting();
  };
  return { base, services, rawDb, dbPath, stateDir, server, shutdown };
}

async function makeUser(h: Harness, email: string, role: string, pw = "User1Pass"): Promise<{ token: string; id: string; actor: PublicUser }> {
  const u = await createUserRecord({ email, name: email.split("@")[0], password: pw, role: role as any });
  await h.services.engine.put("users", u.id, u);
  const login = await fetch(h.base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
  const j: any = await login.json();
  return { token: j?.data?.session?.token ?? "", id: u.id, actor: toPublicUser(u) };
}

async function req(h: Harness, method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers["authorization"] = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(h.base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const txt = await res.text();
  let body: any = null; try { body = txt ? JSON.parse(txt) : null; } catch { body = txt; }
  (globalThis as any).__p315 = { method, path, status: res.status, code: body?.error?.code ?? null };
  return { status: res.status, body };
}

async function main(): Promise<void> {
  console.log("PHASE315_BACKEND_API");
  const h = await bootHarness();
  try {
    const owner = await makeUser(h, "owner@example.test", "OWNER");
    const viewer = await makeUser(h, "viewer@example.test", "VIEWER");

    // audit
    let r = await req(h, "GET", "/api/audit");
    ok("audit.unauth", r.status === 401, `unauth 401 (${r.status})`);
    r = await req(h, "GET", "/api/audit?limit=10", { token: owner.token });
    ok("audit.owner", r.status === 200 && Array.isArray(r.body?.data?.records), `owner 200 records (${r.status})`);
    r = await req(h, "GET", "/api/audit", { token: viewer.token });
    ok("audit.viewer", r.status === 403, `viewer 403 (${r.status})`);

    // events
    r = await req(h, "GET", "/api/events/count");
    ok("events.count.unauth", r.status === 401, `unauth 401 (${r.status})`);
    r = await req(h, "GET", "/api/events/count", { token: owner.token });
    ok("events.count.owner", r.status === 200 && typeof r.body?.data?.count === "number", `owner 200 count (${r.status})`);
    r = await req(h, "GET", "/api/events", { token: owner.token });
    ok("events.list.owner", r.status === 200 && Array.isArray(r.body?.data?.events), `owner 200 events (${r.status})`);
    r = await req(h, "GET", "/api/events/stream");
    ok("events.stream.unauth", r.status === 401, `unauth 401 (${r.status})`);

    // control
    r = await req(h, "GET", "/api/control/health");
    ok("control.health.unauth", r.status === 401, `unauth 401 (${r.status})`);
    r = await req(h, "GET", "/api/control/health", { token: viewer.token });
    ok("control.health.viewer", r.status === 403, `viewer 403 (${r.status})`);
    r = await req(h, "GET", "/api/control/health", { token: owner.token });
    const health = r.body?.data?.health;
    const validHealth =
      health !== null && typeof health === "object" &&
      ["healthy", "degraded", "blocked"].includes(health.status) &&
      Array.isArray(health.subsystems) &&
      typeof health.version === "string" &&
      typeof health.engine === "string" &&
      typeof health.timestamp === "number" &&
      health.subsystems.every((item: any) =>
        typeof item.name === "string" &&
        ["healthy", "degraded", "blocked"].includes(item.status) &&
        typeof item.detail === "string" &&
        (typeof item.latency_ms === "number" || item.latency_ms === null)
      );
    ok("control.health.owner", r.status === 200 && validHealth, `owner real HealthReport (${r.status})`);
    r = await req(h, "GET", "/api/control/runtime/detect", { token: owner.token });
    ok("control.detect.owner", r.status === 200, `owner 200 (${r.status})`);

    // executions extras
    r = await req(h, "POST", "/api/executions/does-not-exist/cancel");
    ok("exec.cancel.unauth", r.status === 401, `unauth 401 (${r.status})`);
    r = await req(h, "GET", "/api/executions/does-not-exist/events");
    ok("exec.events.unauth", r.status === 401, `unauth 401 (${r.status})`);
    r = await req(h, "GET", "/api/executions/does-not-exist/artifacts/a1/content");
    ok("exec.content.unauth", r.status === 401, `unauth 401 (${r.status})`);

    // Global executions endpoint must reject unauthenticated requests.
    r = await req(h, "GET", "/api/executions");
    ok("executions.list.unauth", r.status === 401, `unauth 401 (${r.status})`);

    // Projects API — authentication and OWNER lifecycle
    r = await req(h, "GET", "/api/projects");
    ok("projects.list.unauth", r.status === 401, `unauth 401 (${r.status})`);

    r = await req(h, "POST", "/api/projects", { body: { name: "Unauthenticated Project" } });
    ok("projects.create.unauth", r.status === 401, `unauth 401 (${r.status})`);

    r = await req(h, "GET", "/api/projects", { token: owner.token });
    ok("projects.list.owner", r.status === 200 && Array.isArray(r.body?.data), `owner list (${r.status})`);

    r = await req(h, "GET", "/api/projects", { token: viewer.token });
    ok("projects.list.viewer", r.status === 200 && Array.isArray(r.body?.data) && r.body.data.length === 0, `viewer receives empty list without membership (${r.status})`);

    r = await req(h, "POST", "/api/projects", {
      token: owner.token,
      body: { name: "Phase 315 API Test Project", description: "Project API lifecycle verification" },
    });
    const projectId = String(r.body?.data?.id ?? "");
    ok(
      "projects.create.owner",
      r.status === 201 && !!projectId && r.body?.data?.status === "ACTIVE",
      `owner creates ACTIVE project (${r.status})`,
    );
    if (!projectId) throw new Error("Project creation did not return a project ID; stopping dependent project tests.");
    r = await req(h, "GET", "/api/projects", { token: viewer.token });
    ok(
      "projects.list.viewer.no_foreign_project",
      r.status === 200 &&
        Array.isArray(r.body?.data) &&
        !r.body.data.some((item: any) => item.id === projectId),
      `viewer cannot see OWNER project (${r.status})`,
    );

    const projectPath = `/api/projects/${encodeURIComponent(projectId)}`;

    r = await req(h, "GET", projectPath, { token: owner.token });
    ok(
      "projects.get.owner",
      r.status === 200 && r.body?.data?.id === projectId,
      `owner reads project (${r.status})`,
    );

    r = await req(h, "PATCH", projectPath, {
      token: owner.token,
      body: { description: "Updated Phase 315 API test description" },
    });
    ok(
      "projects.update.owner",
      r.status === 200 && r.body?.data?.description === "Updated Phase 315 API test description",
      `owner updates project (${r.status})`,
    );

    r = await req(h, "PATCH", projectPath, {
      token: owner.token,
      body: { status: "PAUSED" },
    });
    ok(
      "projects.pause.owner",
      r.status === 200 && r.body?.data?.status === "PAUSED",
      `owner pauses project (${r.status})`,
    );

    r = await req(h, "PATCH", projectPath, {
      token: owner.token,
      body: { status: "ACTIVE" },
    });
    ok(
      "projects.reactivate.owner",
      r.status === 200 && r.body?.data?.status === "ACTIVE",
      `owner reactivates project (${r.status})`,
    );

    // Real orchestrator submission. A genuine NO_AGENT_AVAILABLE failure
    // is still a valid SubmitResult contract; it must not be reported as success.
    r = await req(h, "POST", `${projectPath}/submit`, {
      token: owner.token,
      body: { request: "Inspect the project API contract" },
    });
    const submitResult = r.body?.data?.result;
    const submitExecutionId = String(submitResult?.execution?.id ?? "");
    ok(
      "projects.submit.owner.contract",
      r.status === 200 &&
        !!submitExecutionId &&
        typeof submitResult?.execution?.status === "string" &&
        Object.prototype.hasOwnProperty.call(submitResult, "agent_run") &&
        (submitResult.agent_run === null || typeof submitResult.agent_run === "object") &&
        Array.isArray(submitResult.events),
      `owner receives SubmitResult contract (${r.status})`,
    );
    if (!submitExecutionId) throw new Error("Submit did not return an execution ID; stopping dependent execution tests.");

    // Global execution list: OWNER sees the submitted execution.
    r = await req(h, "GET", "/api/executions", { token: owner.token });
    const listedExecution = Array.isArray(r.body?.data)
      ? r.body.data.find((item: any) => item.id === submitExecutionId)
      : null;
    ok(
      "executions.list.owner",
      r.status === 200 && !!listedExecution,
      `owner sees submitted execution (${r.status})`,
    );

    // VIEWER has execution:read, but no membership in this project.
    r = await req(h, "GET", "/api/executions", { token: viewer.token });
    ok(
      "executions.list.viewer.project_scope",
      r.status === 200 &&
        Array.isArray(r.body?.data) &&
        !r.body.data.some((item: any) => item.id === submitExecutionId),
      `viewer cannot see execution outside project membership (${r.status})`,
    );

    // The public execution DTO must not expose stored error messages or details.
    const publicError = listedExecution?.error;
    ok(
      "executions.list.owner.safe_error",
      !!listedExecution &&
        Object.prototype.hasOwnProperty.call(listedExecution, "error") &&
        (
          publicError === null ||
          (
            typeof publicError === "object" &&
            typeof publicError.code === "string" &&
            typeof publicError.category === "string" &&
            !Object.prototype.hasOwnProperty.call(publicError, "message") &&
            !Object.prototype.hasOwnProperty.call(publicError, "details") &&
            !Object.prototype.hasOwnProperty.call(publicError, "timestamp")
          )
        ),
      "error response contains only code and category",
    );

    r = await req(h, "GET", `${projectPath}/executions`, { token: owner.token });
    ok(
      "projects.executions.owner",
      r.status === 200 &&
        Array.isArray(r.body?.data) &&
        r.body.data.some((item: any) => item.id === submitExecutionId),
      `owner lists submitted execution (${r.status})`,
    );
    // Real artifact content read and execution/project authorization checks.
    const artifactContent = "Phase 315 artifact content authorization test";
    const registeredArtifact = await h.services.artifacts.register(
      owner.actor,
      submitExecutionId,
      {
        kind: "test-evidence",
        name: "phase315-artifact-content.txt",
        content: artifactContent,
      },
    );

    const artifactContentPath =
      `/api/executions/${encodeURIComponent(submitExecutionId)}` +
      `/artifacts/${encodeURIComponent(registeredArtifact.id)}/content`;

    r = await req(h, "GET", artifactContentPath, { token: owner.token });
    ok(
      "exec.content.owner",
      r.status === 200 &&
        r.body?.data?.artifactId === registeredArtifact.id &&
        r.body?.data?.content === artifactContent,
      `owner reads exact registered artifact content (${r.status})`,
    );

    r = await req(h, "GET", artifactContentPath, { token: viewer.token });
    ok(
      "exec.content.viewer.denied",
      r.status === 404 &&
        r.body?.error?.code === "EXECUTION_NOT_FOUND",
      `viewer without project membership receives enumeration-safe denial (${r.status})`,
    );

    // Phase 315: authenticated evidence creation and project-scope enforcement.
    const evidencePath = `/api/executions/${encodeURIComponent(submitExecutionId)}/evidence`;
    const evidencePayload = {
      type: "report",
      source: "REAL_EXECUTION",
      content: "Phase 315 authenticated evidence creation test",
      metadata: { test: "phase315", origin: "backend-api-suite" },
    };

    r = await req(h, "POST", evidencePath, { body: evidencePayload });
    ok(
      "evidence.create.unauth",
      r.status === 401,
      `unauthenticated evidence creation rejected (${r.status})`,
    );

    r = await req(h, "POST", evidencePath, {
      token: owner.token,
      body: { ...evidencePayload, type: "invalid" },
    });
    ok(
      "evidence.create.invalid_type",
      r.status === 400 && r.body?.error?.code === "INVALID_EVIDENCE_TYPE",
      `invalid evidence type rejected (${r.status})`,
    );

    r = await req(h, "POST", evidencePath, {
      token: owner.token,
      body: { ...evidencePayload, source: "UNTRUSTED_SOURCE" },
    });
    ok(
      "evidence.create.invalid_source",
      r.status === 400 && r.body?.error?.code === "INVALID_EVIDENCE_SOURCE",
      `invalid evidence source rejected (${r.status})`,
    );

    r = await req(h, "POST", evidencePath, {
      token: owner.token,
      body: { ...evidencePayload, content: 123 },
    });
    ok(
      "evidence.create.invalid_content",
      r.status === 400 && r.body?.error?.code === "INVALID_EVIDENCE_CONTENT",
      `non-string evidence content rejected (${r.status})`,
    );

    r = await req(h, "POST", evidencePath, {
      token: viewer.token,
      body: evidencePayload,
    });
    ok(
      "evidence.create.viewer.denied",
      r.status === 404 &&
        r.body?.error?.code === "EXECUTION_NOT_FOUND",
      `viewer cannot create evidence outside project membership (${r.status})`,
    );

    r = await req(h, "POST", evidencePath, {
      token: owner.token,
      body: evidencePayload,
    });
    const createdEvidence = r.body?.data?.evidence;
    ok(
      "evidence.create.owner",
      r.status === 201 &&
        typeof createdEvidence?.id === "string" &&
        createdEvidence.execution_id === submitExecutionId &&
        createdEvidence.type === evidencePayload.type &&
        createdEvidence.source === evidencePayload.source &&
        /^sha256:[a-f0-9]{64}$/i.test(createdEvidence.hash) &&
        !Object.prototype.hasOwnProperty.call(createdEvidence, "__content"),
      `owner creates evidence with SHA-256 digest and sanitized DTO (${r.status})`,
    );

    r = await req(h, "GET", evidencePath, { token: owner.token });
    ok(
      "evidence.list.owner",
      r.status === 200 &&
        Array.isArray(r.body?.data?.evidence) &&
        r.body.data.evidence.some((item: any) =>
          item.id === createdEvidence?.id &&
          item.hash === createdEvidence?.hash &&
          !Object.prototype.hasOwnProperty.call(item, "__content")
        ),
      `owner reads created evidence without stored content leakage (${r.status})`,
    );

    r = await req(h, "GET", evidencePath, { token: viewer.token });
    ok(
      "evidence.list.viewer.denied",
      r.status === 404 &&
        r.body?.error?.code === "EXECUTION_NOT_FOUND",
      `viewer cannot read evidence outside project membership (${r.status})`,
    );

    const secondExecution = await h.services.executions.createQueued(
      owner.actor,
      projectId,
      "Phase 315 cross-execution artifact isolation test",
    );
    const secondArtifact = await h.services.artifacts.register(
      owner.actor,
      secondExecution.id,
      {
        kind: "test-evidence",
        name: "second-execution-artifact.txt",
        content: "Content belonging only to the second execution",
      },
    );

    const crossExecutionPath =
      `/api/executions/${encodeURIComponent(submitExecutionId)}` +
      `/artifacts/${encodeURIComponent(secondArtifact.id)}/content`;

    r = await req(h, "GET", crossExecutionPath, { token: owner.token });
    ok(
      "exec.content.cross_execution.denied",
      r.status === 403 &&
        r.body?.error?.code === "ARTIFACT_ACCESS_DENIED",
      `owner cannot read another execution artifact through the wrong execution URL (${r.status})`,
    );

    // Real queued execution cancellation and response DTO verification.
    const queuedForCancel = await h.services.executions.createQueued(
      owner.actor,
      projectId,
      "Phase 315 cancellation API verification",
    );

    r = await req(h, "POST", `/api/executions/${encodeURIComponent(queuedForCancel.id)}/cancel`, {
      token: viewer.token,
    });
    ok(
      "exec.cancel.viewer.denied",
      r.status === 403,
      `viewer cannot cancel execution outside project membership (${r.status})`,
    );

    r = await req(h, "POST", `/api/executions/${encodeURIComponent(queuedForCancel.id)}/cancel`, {
      token: owner.token,
    });
    const cancelledDto = r.body?.data?.execution;
    ok(
      "exec.cancel.owner.sanitized",
      r.status === 200 &&
        cancelledDto?.id === queuedForCancel.id &&
        cancelledDto?.status === "CANCELLED" &&
        !Object.prototype.hasOwnProperty.call(cancelledDto, "metadata") &&
        (
          cancelledDto?.error === null ||
          (
            typeof cancelledDto?.error === "object" &&
            !Object.prototype.hasOwnProperty.call(cancelledDto.error, "message") &&
            !Object.prototype.hasOwnProperty.call(cancelledDto.error, "details")
          )
        ),
      `owner cancels queued execution with sanitized DTO (${r.status})`,
    );
    r = await req(h, "PATCH", projectPath, {
      token: owner.token,
      body: { status: "ARCHIVED" },
    });
    ok(
      "projects.archive.owner",
      r.status === 200 && r.body?.data?.status === "ARCHIVED",
      `owner archives project (${r.status})`,
    );

    r = await req(h, "POST", `${projectPath}/submit`, {
      token: owner.token,
      body: { request: "This request must be rejected" },
    });
    ok(
      "projects.submit.archived",
      r.status === 400 && r.body?.error?.code === "PROJECT_NOT_ACTIVE",
      `archived project submission rejected (${r.status}, ${r.body?.error?.code ?? "no code"})`,
    );

    r = await req(h, "PATCH", projectPath, {
      token: owner.token,
      body: { status: "ACTIVE" },
    });
    ok(
      "projects.reactivate.archived",
      r.status === 200 && r.body?.data?.status === "ACTIVE",
      `owner reactivates archived project (${r.status})`,
    );

    // Existing unauthenticated submit check remains in place.
    // project submit
    r = await req(h, "POST", "/api/projects/does-not-exist/submit", { body: { request: "hi" } });
    ok("project.submit.unauth", r.status === 401, `unauth 401 (${r.status})`);
  } catch (e) {
    ok("harness", false, e instanceof Error ? e.message : String(e));
  } finally {
    await h.shutdown();
    try { rmSync(join(h.dbPath, ".."), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
    try { rmSync(h.stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
  console.log(`\nPHASE315_BACKEND_API: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error("PHASE315_BACKEND_API CRASH:", e?.stack ?? e); process.exit(1); });