
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";

import { NexusKernel } from "../src/core/kernel";
import { createHttpApp } from "../src/server/http";
import { IdempotencyStore } from "../src/server/idempotency";
import { resetEngineForTesting } from "../src/core/db";
import { createUserRecord } from "../src/core/security";

let pass = 0;
let fail = 0;
let blocked = 0;
let notExecuted = 0;

function check(id: string, condition: boolean, message: string): void {
  if (condition) {
    pass++;
    console.log(`PASS: ${id} ${message}`);
  } else {
    fail++;
    console.error(`FAIL: ${id} ${message}`);
    console.error("LAST_HTTP:", JSON.stringify((globalThis as any).__p314 ?? null));
  }
}

function blockedResult(id: string, message: string): void {
  blocked++;
  console.log(`BLOCKED: ${id} ${message}`);
}

function notExec(id: string, message: string): void {
  notExecuted++;
  console.log(`NOT EXECUTED: ${id} ${message}`);
}

interface Harness {
  base: string;
  services: any;
  server: Server;
  dbPath: string;
  stateDir: string;
  shutdown(): Promise<void>;
}

interface HttpResult {
  status: number;
  body: any;
}

const TEST_ENV: Record<string, string> = {
  NEXUS_PERSISTENCE_MODE: "sqlite",
  NEXUS_PERSISTENCE_ENGINE: "sqlite",
  NEXUS_ENVELOPE_HMAC_PROVIDER: "env",
  NEXUS_ENVELOPE_HMAC_KID: "p314-http-test-kid",
  NEXUS_ENVELOPE_HMAC_KEY_HEX:
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  NEXUS_GITHUB_CREDENTIALS_KID: "p314-http-test-kid",
  NEXUS_GITHUB_CREDENTIALS_KEY:
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
};

const ENV_KEYS = [
  "NEXUS_DB_PATH",
  "NEXUS_PERSISTENCE_ENGINE",
  "NEXUS_PERSISTENCE_MODE",
  "NEXUS_STATE_DIR",
  "NEXUS_ENVELOPE_HMAC_PROVIDER",
  "NEXUS_ENVELOPE_HMAC_KID",
  "NEXUS_ENVELOPE_HMAC_KEY_HEX",
  "NEXUS_ENVELOPE_HMAC_KEYS_JSON",
  "NEXUS_GITHUB_CREDENTIALS_KEY",
  "NEXUS_GITHUB_CREDENTIALS_KID",
  "NEXUS_GITHUB_CREDENTIALS_KEYS_JSON",
];

const previousEnv = new Map<string, string | undefined>();

function setIsolatedEnvironment(dbPath: string, stateDir: string): void {
  for (const key of ENV_KEYS) {
    previousEnv.set(key, process.env[key]);
  }

  process.env.NEXUS_DB_PATH = dbPath;
  process.env.NEXUS_STATE_DIR = stateDir;

  for (const [key, value] of Object.entries(TEST_ENV)) {
    process.env[key] = value;
  }

  delete process.env.NEXUS_ENVELOPE_HMAC_KEYS_JSON;
  delete process.env.NEXUS_GITHUB_CREDENTIALS_KEYS_JSON;
}

function restoreEnvironment(): void {
  for (const key of ENV_KEYS) {
    const previous = previousEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  previousEnv.clear();
}

async function bootHarness(): Promise<Harness> {
  const dbDir = mkdtempSync(join(tmpdir(), "nexus-p314-http-db-"));
  const stateDir = mkdtempSync(join(tmpdir(), "nexus-p314-http-state-"));
  const dbPath = join(dbDir, "phase314-http.sqlite");

  setIsolatedEnvironment(dbPath, stateDir);
  resetEngineForTesting();

  const kernel = new NexusKernel();
  let server: Server | null = null;
  let services: any = null;
  let stopped = false;

  try {
    services = await kernel.boot();

    const app = createHttpApp({
      services,
      idempotency: new IdempotencyStore(
        (services as any).executionStore.db,
      ),
      accessLog: false,
      rateLimit: {
        enabled: true,
        policies: {
          read: { windowMs: 60_000, max: 10_000 },
          "auth-fail": { windowMs: 60_000, max: 10_000 },
          control: { windowMs: 60_000, max: 10_000 },
        },
      },
      requestTimeoutMs: 5_000,
    });

    server = app.listen(0, "127.0.0.1");

    await new Promise<void>((resolve, reject) => {
      server!.once("listening", resolve);
      server!.once("error", reject);
    });

    const address = server.address();
    const port =
      typeof address === "object" && address ? address.port : 0;

    if (!port) throw new Error("HTTP test server did not bind a port");

    const shutdown = async () => {
      if (stopped) return;
      stopped = true;

      if (server) {
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
          server!.closeAllConnections?.();
        });
      }

      try {
        await kernel.shutdown({ finalRecoveryPass: false } as any);
      } catch (error) {
        console.error("Kernel shutdown warning:", (error as Error).message);
      }

      try {
        (services?.engine as any)?.close?.();
      } catch (error) {
        console.error("Engine close warning:", (error as Error).message);
      }

      resetEngineForTesting();
    };

    return {
      base: `http://127.0.0.1:${port}`,
      services,
      server,
      dbPath,
      stateDir,
      shutdown,
    };
  } catch (error) {
    try {
      if (server) {
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
          server!.closeAllConnections?.();
        });
      }
    } catch {
      // Preserve the original boot error.
    }

    try {
      await kernel.shutdown({ finalRecoveryPass: false } as any);
    } catch {
      // Preserve the original boot error.
    }

    try {
      (services?.engine as any)?.close?.();
    } catch {
      // Preserve the original boot error.
    }

    resetEngineForTesting();
    restoreEnvironment();

    rmSync(dbDir, { recursive: true, force: true, maxRetries: 10 });
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10 });
    throw error;
  }
}

async function request(
  base: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {};

  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  const response = await fetch(base + path, {
    method,
    headers,
    body:
      options.body === undefined
        ? undefined
        : JSON.stringify(options.body),
  });

  const text = await response.text();
  let body: any = null;

  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  (globalThis as any).__p314 = {
    method,
    path,
    status: response.status,
    code: body?.error?.code ?? null,
    category: body?.error?.category ?? null,
  };

  return { status: response.status, body };
}

async function createRoleUser(
  services: any,
  role: string,
  index: number,
): Promise<{ token: string; email: string }> {
  const email = `phase314-${role.toLowerCase()}-${index}@example.test`;
  const password = "Phase314-TestPass-1";

  const user = await createUserRecord({
    email,
    name: `Phase 314 ${role}`,
    password,
    role: role as any,
  });

  await services.engine.put("users", user.id, user);

  return { token: "", email };
}

async function login(
  base: string,
  email: string,
): Promise<string> {
  const response = await request(base, "POST", "/api/auth/login", {
    body: {
      email,
      password: "Phase314-TestPass-1",
    },
  });

  if (response.status !== 200) {
    throw new Error(
      `Test user login failed for ${email}: HTTP ${response.status}`,
    );
  }

  const token = response.body?.data?.session?.token;
  if (typeof token !== "string" || !token) {
    throw new Error(`Login returned no session token for ${email}`);
  }

  return token;
}

async function runAll(
  h: Harness,
  providerMock: {
    enabled: boolean;
    requests: Array<{ method: string }>;
  },
): Promise<void> {

  const ownerEmail = "phase314-owner@example.test";
  const ownerPassword = "Phase314-OwnerPass-1";

  const bootstrap = await request(h.base, "POST", "/api/auth/bootstrap", {
    body: {
      email: ownerEmail,
      name: "Phase 314 HTTP Owner",
      password: ownerPassword,
    },
  });

  check(
    "P314-HTTP-001",
    bootstrap.status === 201 &&
      typeof bootstrap.body?.data?.session?.token === "string",
    "fresh temporary database bootstraps an OWNER over HTTP",
  );

  const ownerToken = bootstrap.body?.data?.session?.token ?? "";
  if (!ownerToken) {
    throw new Error("OWNER bootstrap did not return a session token");
  }

  const noAuth = await request(h.base, "GET", "/api/github/connection");
  check(
    "P314-HTTP-002",
    noAuth.status === 401,
    "GitHub endpoint rejects a request without a bearer session",
  );

  const invalidAuth = await request(
    h.base,
    "GET",
    "/api/github/connection",
    { token: "invalid-phase314-session" },
  );
  check(
    "P314-HTTP-003",
    invalidAuth.status === 401,
    "GitHub endpoint rejects an invalid bearer session",
  );

  const ownerConnection = await request(
    h.base,
    "GET",
    "/api/github/connection",
    { token: ownerToken },
  );
  check(
    "P314-HTTP-004",
    ownerConnection.status === 200 &&
      ownerConnection.body?.data?.connection === null,
    "OWNER can read an empty personal GitHub connection",
  );

  // Missing PAT is intentionally tested. This must fail validation before
  // any attempt to contact api.github.com.
  const missingPat = await request(
    h.base,
    "POST",
    "/api/github/connection/pat",
    { token: ownerToken, body: {} },
  );
  check(
    "P314-HTTP-005",
    missingPat.status === 400 &&
      missingPat.body?.error?.category === "validation",
    "PAT endpoint rejects a missing token before provider verification",
  );

  const disconnect = await request(
    h.base,
    "POST",
    "/api/github/connection/disconnect",
    { token: ownerToken },
  );
  check(
    "P314-HTTP-006",
    disconnect.status === 200 &&
      disconnect.body?.data?.revoked === false,
    "OWNER can safely disconnect when no personal credential exists",
  );

  // With no credential present, these routes must return their documented
  // blocked state without calling the GitHub provider.
  const repositories = await request(
    h.base,
    "GET",
    "/api/github/repositories",
    { token: ownerToken },
  );
  check(
    "P314-HTTP-007",
    repositories.status === 200 &&
      repositories.body?.data?.blocked === true &&
      Array.isArray(repositories.body?.data?.repositories) &&
      repositories.body.data.repositories.length === 0,
    "repository listing reports blocked when no credential exists",
  );

  const branches = await request(
    h.base,
    "GET",
    "/api/github/repositories/octocat/Hello-World/branches",
    { token: ownerToken },
  );
  check(
    "P314-HTTP-008",
    branches.status === 200 &&
      branches.body?.data?.blocked === true &&
      Array.isArray(branches.body?.data?.branches) &&
      branches.body.data.branches.length === 0,
    "branch listing reports blocked when no credential exists",
  );

  const commits = await request(
    h.base,
    "GET",
    "/api/github/repositories/octocat/Hello-World/commits",
    { token: ownerToken },
  );
  check(
    "P314-HTTP-009",
    commits.status === 200 &&
      commits.body?.data?.blocked === true &&
      Array.isArray(commits.body?.data?.commits) &&
      commits.body.data.commits.length === 0,
    "commit listing reports blocked when no credential exists",
  );

  const rateLimit = await request(
    h.base,
    "GET",
    "/api/github/rate-limit",
    { token: ownerToken },
  );
  check(
    "P314-HTTP-010",
    rateLimit.status === 200 &&
      rateLimit.body?.data?.blocked === true &&
      rateLimit.body?.data?.rate === null,
    "rate-limit endpoint reports blocked when no credential exists",
  );

  // Exercise actual global-role policy through real HTTP sessions.
  const roles = [
    "ADMIN",
    "OPERATOR",
    "DEVELOPER",
    "ENGINEER",
    "VIEWER",
  ];

  let roleIndex = 0;
  const roleTokens = new Map<string, string>();

  for (const role of roles) {
    roleIndex++;
    const user = await createRoleUser(h.services, role, roleIndex);
    const token = await login(h.base, user.email);
    roleTokens.set(role, token);
  }

  // Phase 315: authenticated GitHub write-route HTTP coverage.
  // No provider credentials are supplied; valid writes must remain blocked.
  const fileEndpoint = "/api/github/repositories/octocat/Hello-World/files";
  const pullRequestEndpoint = "/api/github/repositories/octocat/Hello-World/pull-requests";
  const validFileBody = {
    path: "README.md",
    branch: "main",
    content: "Phase 315 HTTP test",
    message: "Test authenticated file push route",
  };
  const validPullRequestBody = {
    head: "feature/test",
    base: "main",
    title: "Phase 315 HTTP test",
    body: "Authorization and credential-resolution test only.",
  };

  const unauthenticatedPush = await request(
    h.base, "POST", fileEndpoint, { body: validFileBody },
  );
  check(
    "P315-HTTP-GITHUB-PUSH-UNAUTHENTICATED",
    unauthenticatedPush.status === 401,
    "file-push route rejects unauthenticated requests",
  );
  
  const unsafePathPush = await request(
    h.base,
    "POST",
    fileEndpoint,
    { token: ownerToken, body: { ...validFileBody, path: "../escape" } },
  );
  check(
    "P315-HTTP-GITHUB-PUSH-UNSAFE-PATH",
    unsafePathPush.status === 400 &&
      unsafePathPush.body?.error?.code === "PATH_TRAVERSAL",
    "file-push route rejects path traversal",
  );

  const ownerPushBlocked = await request(
    h.base, "POST", fileEndpoint, { token: ownerToken, body: validFileBody },
  );
  check(
    "P315-HTTP-GITHUB-PUSH-NO-CREDENTIAL",
    ownerPushBlocked.status === 200 &&
      ownerPushBlocked.body?.data?.blocked === true,
    "authorized file push remains blocked without a personal credential",
  );
  const invalidPullRequest = await request(
    h.base, "POST", pullRequestEndpoint,
    { token: ownerToken, body: {} },
  );
  check(
    "P315-HTTP-GITHUB-PR-VALIDATION",
    invalidPullRequest.status === 400 &&
      invalidPullRequest.body?.error?.code === "GITHUB_PULL_REQUEST_BRANCH_INVALID",
    "pull-request route validates required branches",
  );

  const ownerPullRequestBlocked = await request(
    h.base, "POST", pullRequestEndpoint,
    { token: ownerToken, body: validPullRequestBody },
  );
  check(
    "P315-HTTP-GITHUB-PR-NO-CREDENTIAL",
    ownerPullRequestBlocked.status === 200 &&
      ownerPullRequestBlocked.body?.data?.blocked === true,
    "authorized pull-request creation remains blocked without a personal credential",
  );

  const pushAuthorizedRoles = [
    { role: "OWNER", token: ownerToken },
    { role: "ADMIN", token: roleTokens.get("ADMIN")! },
    { role: "DEVELOPER", token: roleTokens.get("DEVELOPER")! },
    { role: "ENGINEER", token: roleTokens.get("ENGINEER")! },
  ];

  for (const entry of pushAuthorizedRoles) {
    const fileResponse = await request(
      h.base, "POST", fileEndpoint,
      { token: entry.token, body: validFileBody },
    );
    check(
      `P315-HTTP-GITHUB-PUSH-ROLE-${entry.role}`,
      fileResponse.status === 200 &&
        fileResponse.body?.data?.blocked === true,
      `${entry.role} passes push authorization; provider access remains blocked without credentials`,
    );

    const pullRequestResponse = await request(
      h.base, "POST", pullRequestEndpoint,
      { token: entry.token, body: validPullRequestBody },
    );
    check(
      `P315-HTTP-GITHUB-PR-ROLE-${entry.role}`,
      pullRequestResponse.status === 200 &&
        pullRequestResponse.body?.data?.blocked === true,
      `${entry.role} passes pull-request authorization; provider access remains blocked without credentials`,
    );
  }

  for (const role of ["OPERATOR", "VIEWER"]) {
    const fileResponse = await request(
      h.base, "POST", fileEndpoint,
      { token: roleTokens.get(role)!, body: validFileBody },
    );
    check(
      `P315-HTTP-GITHUB-PUSH-DENIED-${role}`,
      fileResponse.status === 403 &&
        fileResponse.body?.error?.code === "GITHUB_PERMISSION_DENIED",
      `${role} is denied file-push permission`,
    );

    const pullRequestResponse = await request(
      h.base, "POST", pullRequestEndpoint,
      { token: roleTokens.get(role)!, body: validPullRequestBody },
    );
    check(
      `P315-HTTP-GITHUB-PR-DENIED-${role}`,
      pullRequestResponse.status === 403 &&
        pullRequestResponse.body?.error?.code === "GITHUB_PERMISSION_DENIED",
      `${role} is denied pull-request creation permission`,
    );
  }
  const expectedRead = [
    "ADMIN",
    "OPERATOR",
    "DEVELOPER",
    "ENGINEER",
  ];

  for (const role of expectedRead) {
    const response = await request(
      h.base,
      "GET",
      "/api/github/connection",
      { token: roleTokens.get(role)! },
    );

    check(
      `P314-HTTP-ROLE-READ-${role}`,
      response.status === 200,
      `${role} can read the personal GitHub connection`,
    );
  }

  const viewerRead = await request(
    h.base,
    "GET",
    "/api/github/connection",
    { token: roleTokens.get("VIEWER")! },
  );
  check(
    "P314-HTTP-ROLE-READ-VIEWER",
    viewerRead.status === 403 &&
      viewerRead.body?.error?.code === "GITHUB_PERMISSION_DENIED",
    "VIEWER is denied GitHub read permission",
  );

  const connectAllowed = ["ADMIN"];
  for (const role of connectAllowed) {
    const response = await request(
      h.base,
      "POST",
      "/api/github/connection/pat",
      { token: roleTokens.get(role)!, body: {} },
    );

    check(
      `P314-HTTP-ROLE-CONNECT-${role}`,
      response.status === 400 &&
        response.body?.error?.category === "validation",
      `${role} passes connect authorization and reaches missing-token validation`,
    );
  }

  const connectDenied = ["OPERATOR", "DEVELOPER", "ENGINEER", "VIEWER"];
  for (const role of connectDenied) {
    const response = await request(
      h.base,
      "POST",
      "/api/github/connection/pat",
      { token: roleTokens.get(role)!, body: {} },
    );

    check(
      `P314-HTTP-ROLE-CONNECT-${role}`,
      response.status === 403 &&
        response.body?.error?.code === "GITHUB_PERMISSION_DENIED",
      `${role} is denied GitHub connect permission`,
    );
  }

  // Verify persisted audit evidence for authorization decisions.
  const auditRows = await h.services.engine.all("audit");
  const auditActions = (auditRows as any[]).map((row) => row?.action);

  check(
    "P314-HTTP-AUDIT-GRANTED",
    auditActions.includes("github.authorization.granted"),
    "authorization grant event is persisted",
  );

  check(
    "P314-HTTP-AUDIT-DENIED",
    auditActions.includes("github.authorization.denied"),
    "authorization denial event is persisted",
  );

   // No real GitHub PAT is supplied. Provider failure coverage uses
  // only a synthetic response intercepted by the test fetch wrapper.
  notExec(
    "real GitHub PAT verification and live provider API calls were not executed; only a synthetic provider response was tested",
  );

  blockedResult(
    "P314-HTTP-POSTGRES",
    "PostgreSQL integration not executed; this suite uses an isolated temporary SQLite database",
  );

     // Synthetic provider failure test:
  // real HTTP route + temporary credential + mocked GitHub response.
  const ownerActor = (await h.services.engine.all<any>("users"))
    .find((user: any) => user.email === ownerEmail);

  if (!ownerActor?.id) {
    throw new Error("P315_PROVIDER_403_OWNER_NOT_FOUND");
  }

  const dummyGitHubToken =
    "phase314-dummy-token-never-valid-for-github";

  h.services.githubCredentials.createPersonalConnection({
    id: "p314-http-provider403-credential",
    userId: ownerActor.id,
    githubUserId: 31415926,
    githubLogin: "phase314-test-user",
    rawToken: dummyGitHubToken,
    scopes: "repo",
    kid: "p314-http-test-kid",
    now: Date.now(),
  });

  providerMock.requests.length = 0;
  providerMock.enabled = true;

  let provider403Push: Awaited<ReturnType<typeof request>>;

  try {
    provider403Push = await request(
      h.base,
      "POST",
      fileEndpoint,
      { token: ownerToken, body: validFileBody },
    );
  } finally {
    providerMock.enabled = false;
  }

  check(
    "P315-HTTP-GITHUB-PUSH-PROVIDER-403",
    provider403Push!.status === 403 &&
      provider403Push!.body?.error?.code === "GITHUB_FORBIDDEN",
    "synthetic GitHub 403 is translated into the expected public error",
  );

  check(
    "P315-HTTP-GITHUB-PUSH-PROVIDER-403-MOCK",
    providerMock.requests.length === 1 &&
      providerMock.requests[0].method === "GET",
    "only the initial GitHub reference lookup receives the synthetic response",
  );

  const provider403Audit = (await h.services.audit.list(200)).find(
    (event: any) =>
      event.action === "github.file.push.failed" &&
      event.metadata?.reason === "GITHUB_FORBIDDEN",
  );

  check(
    "P315-HTTP-GITHUB-PUSH-PROVIDER-403-AUDIT",
    provider403Audit?.metadata?.providerStatus === 403 &&
      provider403Audit?.metadata?.providerMethod === "GET" &&
      provider403Audit?.metadata?.providerOperation ===
        "GET /repos/{owner}/{repo}/git/ref/heads/{branch}",
    "failure audit records provider status and sanitized operation",
  );

  const auditText = JSON.stringify(provider403Audit ?? {});

  check(
    "P315-HTTP-GITHUB-PUSH-PROVIDER-403-REDACTION",
    !auditText.includes(dummyGitHubToken) &&
      !auditText.includes("Authorization") &&
      !String(provider403Audit?.metadata?.providerOperation ?? "")
        .includes("Hello-World") &&
      !String(provider403Audit?.metadata?.providerOperation ?? "")
        .includes("main"),
    "audit diagnostics do not expose credential material or raw repository path",
  );
}

async function main(): Promise<void> {
let h: Harness | null = null;
let originalFetch: typeof fetch | null = null;

const providerMock = {
  enabled: false,
  requests: [] as Array<{ method: string }>,
};

  try {
    // Fail closed if any code path attempts to contact a non-local host.
    originalFetch = globalThis.fetch;
    
      globalThis.fetch = (async (input: any, init?: any) => {
  const rawUrl =
    typeof input === "string" || input instanceof URL
      ? String(input)
      : input.url;

  const url = new URL(rawUrl);

  // Allow only the dedicated synthetic GitHub 403 test.
  if (url.hostname === "api.github.com" && providerMock.enabled) {
    providerMock.requests.push({
      method: String(init?.method ?? input?.method ?? "GET").toUpperCase(),
    });

    return new Response(
      JSON.stringify({
        message: "Resource not accessible by integration",
      }),
      {
        status: 403,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4999",
          "x-ratelimit-reset": "1893456000",
        },
      },
    );
  }

  // All other external network access remains blocked.
  if (
    url.hostname !== "127.0.0.1" &&
    url.hostname !== "localhost" &&
    url.hostname !== "::1"
  ) {
    throw new Error(
      `P314_HTTP_EXTERNAL_NETWORK_BLOCKED: ${url.hostname}`,
    );
  }

  return originalFetch!(input, init);
}) as typeof fetch;
    h = await bootHarness();
    console.log("Harness: ready on loopback with temporary database");
    await runAll(h, providerMock);
    
  } catch (error) {
    fail++;
    console.error(
      "FAIL: P314-HTTP-HARNESS",
      (error as Error).stack ?? (error as Error).message,
    );
  } finally {
    if (originalFetch) globalThis.fetch = originalFetch;

    if (h) {
      try {
        await h.shutdown();
      } catch (error) {
        console.error("Shutdown error:", (error as Error).message);
        fail++;
      }

      const dbDir = join(h.dbPath, "..");
      try {
        rmSync(dbDir, {
          recursive: true,
          force: true,
          maxRetries: 20,
          retryDelay: 250,
        });
      } catch (error) {
        console.error("Temporary DB cleanup warning:", (error as Error).message);
      }

      try {
        rmSync(h.stateDir, {
          recursive: true,
          force: true,
          maxRetries: 20,
          retryDelay: 250,
        });
      } catch (error) {
        console.error("Temporary state cleanup warning:", (error as Error).message);
      }
    }

    restoreEnvironment();
  }

  console.log("");
  console.log(
    `PASS: ${pass}  FAIL: ${fail}  BLOCKED: ${blocked}  NOT EXECUTED: ${notExecuted}`,
  );

  process.exitCode =
    fail > 0 || blocked > 0 || notExecuted > 0 ? 1 : 0;
}

await main();
