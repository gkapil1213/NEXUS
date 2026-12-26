// scripts/test-phase315-github-api-client.ts
// Phase 315: isolated GitHub API client tests.
// All HTTP responses are injected; no external GitHub requests are made.

import { GitHubApiClient } from "../src/core/github/github-api-client";
import type { ResolvedCredentialHandle } from "../src/core/github/github-credential-repository";
import { NexusError } from "../src/core/errors";

let pass = 0;
let fail = 0;

function check(id: string, condition: boolean, message: string): void {
  if (condition) {
    pass++;
    console.log(`PASS: ${id} ${message}`);
  } else {
    fail++;
    console.error(`FAIL: ${id} ${message}`);
  }
}

function makeHandle(): {
  handle: ResolvedCredentialHandle;
  buffer: Buffer;
  disposalCount: () => number;
} {
  const buffer = Buffer.from("test-token-never-real");
  let disposed = 0;

  const handle: ResolvedCredentialHandle = {
    connectionType: "PERSONAL_USER",
    credentialId: "test-credential",
    ownerId: "test-user",
    organizationId: null,
    kid: "test-kid",
    revealMaterial() {
      if (disposed > 0) throw new Error("GITHUB_CREDENTIAL_HANDLE_DISPOSED");
      return buffer;
    },
    dispose() {
      if (disposed === 0) {
        buffer.fill(0);
        disposed++;
      }
    },
  };

  return { handle, buffer, disposalCount: () => disposed };
}

function response(status: number, body: unknown = {}): Response {
  return new Response(
    status === 204 ? null : JSON.stringify(body),
    {
      status,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4999",
        "x-ratelimit-reset": "1800000000",
      },
    },
  );
}

async function expectCode(
  id: string,
  expectedCode: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
    check(id, false, `expected ${expectedCode}, but request succeeded`);
  } catch (error) {
    const actual = error instanceof NexusError ? error.code : "NON_NEXUS_ERROR";
    check(id, actual === expectedCode, `expected=${expectedCode} actual=${actual}`);
  }
}

async function main(): Promise<void> {
  console.log("PHASE315_GITHUB_API_CLIENT");

  // Successful request, authorization header and normal disposal.
  {
    const credential = makeHandle();
    let capturedAuthorization = "";

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        capturedAuthorization = headers.get("authorization") ?? "";
        return response(200, { ok: true });
      }) as typeof fetch,
    });

    const result = await client.request<{ ok: boolean }>({
      handle: credential.handle,
      method: "GET",
      path: "/user",
    });

    check("request.success", result.data.ok === true, "returns parsed JSON");
    check(
      "request.authorization",
      capturedAuthorization === "Bearer test-token-never-real",
      "sends expected bearer credential",
    );
    check(
      "request.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes and zeroes credential buffer",
    );
  }

  // HTTP status-to-error mapping.
  for (const [status, code] of [
    [401, "GITHUB_UNAUTHORIZED"],
    [403, "GITHUB_FORBIDDEN"],
    [404, "GITHUB_NOT_FOUND"],
    [409, "GITHUB_CONFLICT"],
    [422, "GITHUB_UNPROCESSABLE"],
  ] as const) {
    const credential = makeHandle();
    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () => response(status, { message: "controlled test error" })) as typeof fetch,
    });

    await expectCode(`http.${status}`, code, () =>
      client.request({
        handle: credential.handle,
        method: "POST",
        path: "/test",
        body: { controlled: true },
      }),
    );

    check(
      `http.${status}.dispose`,
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes credential after HTTP error",
    );
  }
   
  // Provider diagnostics: preserve status and operation without leaking secrets.
  {
    const credential = makeHandle();
    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () =>
        response(403, { message: "controlled permission denial" })
      ) as typeof fetch,
    });

    try {
      await client.request({
        handle: credential.handle,
        method: "POST",
        path: "/repos/private-owner/private-repo/git/refs/heads/secret-branch",
        body: { controlled: true },
      });
      check("diagnostics.403", false, "expected provider rejection");
    } catch (error) {
      const details =
        error instanceof NexusError ? error.details : {};

      check(
        "diagnostics.403.status",
        details.providerStatus === 403,
        `providerStatus=${String(details.providerStatus)}`,
      );
      check(
        "diagnostics.403.method",
        details.providerMethod === "POST",
        `providerMethod=${String(details.providerMethod)}`,
      );

      const operation = String(details.providerOperation ?? "");
      check(
        "diagnostics.403.operation",
        operation === "POST /repos/{owner}/{repo}/git/refs/heads/{branch}",
        `providerOperation=${operation}`,
      );

      check(
        "diagnostics.403.sanitized",
        !operation.includes("private-owner") &&
          !operation.includes("private-repo") &&
          !operation.includes("secret-branch") &&
          !JSON.stringify(details).includes("test-token-never-real"),
        "does not expose repository, branch or credential material",
      );
    }

    check(
      "diagnostics.403.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes and zeroes credential",
    );
  }

  // Rate-limit 403 must retain provider diagnostics.
  {
    const credential = makeHandle();
    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ message: "rate limit exceeded" }), {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "1800000000",
          },
        })
      ) as typeof fetch,
    });

    try {
      await client.request({
        handle: credential.handle,
        method: "PATCH",
        path: "/repos/private-owner/private-repo/git/refs/heads/secret-branch",
        body: { controlled: true },
      });
      check("diagnostics.rate-limit", false, "expected rate-limit rejection");
    } catch (error) {
      const isExpected =
        error instanceof NexusError &&
        error.code === "GITHUB_RATE_LIMITED";

      check(
        "diagnostics.rate-limit.code",
        isExpected,
        `actual=${error instanceof NexusError ? error.code : "NON_NEXUS_ERROR"}`,
      );

      const details =
        error instanceof NexusError ? error.details : {};

      check(
        "diagnostics.rate-limit.status",
        details.providerStatus === 403,
        `providerStatus=${String(details.providerStatus)}`,
      );
      check(
        "diagnostics.rate-limit.method",
        details.providerMethod === "PATCH",
        `providerMethod=${String(details.providerMethod)}`,
      );
      check(
        "diagnostics.rate-limit.operation",
        details.providerOperation ===
          "PATCH /repos/{owner}/{repo}/git/refs/heads/{branch}",
        `providerOperation=${String(details.providerOperation)}`,
      );
    }

    check(
      "diagnostics.rate-limit.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes and zeroes credential",
    );
  }

  // Network failure on a mutation must be ambiguous and never retried.
  {
    const credential = makeHandle();
    let calls = 0;

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () => {
        calls++;
        throw new Error("controlled network failure");
      }) as typeof fetch,
    });

    await expectCode("mutation.network", "GITHUB_MUTATION_AMBIGUOUS", () =>
      client.request({
        handle: credential.handle,
        method: "POST",
        path: "/test",
        body: { controlled: true },
      }),
    );

    check("mutation.no-retry", calls === 1, `fetch calls=${calls}`);
    check(
      "mutation.network.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes credential after network failure",
    );
  }

  // Mutation 5xx must not be retried.
  {
    const credential = makeHandle();
    let calls = 0;

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () => {
        calls++;
        return response(500, { message: "controlled server error" });
      }) as typeof fetch,
    });

    await expectCode("mutation.server-error", "GITHUB_SERVER_ERROR", () =>
      client.request({
        handle: credential.handle,
        method: "PUT",
        path: "/test",
        body: { controlled: true },
      }),
    );

    check("mutation.server-no-retry", calls === 1, `fetch calls=${calls}`);
  }

  // GET retains one retry for a 5xx response.
  {
    const credential = makeHandle();
    let calls = 0;

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () => {
        calls++;
        return calls === 1
          ? response(503, { message: "temporary" })
          : response(200, { recovered: true });
      }) as typeof fetch,
    });

    const result = await client.request<{ recovered: boolean }>({
      handle: credential.handle,
      method: "GET",
      path: "/test",
    });

    check("get.retry", result.data.recovered === true && calls === 2, `fetch calls=${calls}`);
    check(
      "get.retry.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes credential after retry",
    );
  }

  // Successful push: verify the complete real Git Data API sequence.
  {
    const credential = makeHandle();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        const method = String(init?.method ?? "GET");
        const urlText = String(url);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, url: urlText, body });

        switch (calls.length) {
          case 1: return response(200, { object: { sha: "base-sha" } });
          case 2: return response(200, { tree: { sha: "base-tree" } });
          case 3: return response(201, { sha: "blob-sha" });
          case 4: return response(201, { sha: "tree-sha" });
          case 5: return response(201, {
            sha: "commit-sha",
            html_url: "https://github.test/owner/repo/commit/commit-sha",
          });
          case 6: return response(200, { ref: "refs/heads/main" });
          default: return response(500, { message: "unexpected extra request" });
        }
      }) as typeof fetch,
    });

    const result = await client.pushFile(
      credential.handle,
      "owner",
      "repo",
      "main",
      "docs/report.txt",
      "controlled test content",
      "Add report",
    );

    const methods = calls.map((call) => call.method).join(",");
    const expectedMethods = "GET,GET,POST,POST,POST,PATCH";

    check(
      "push.success.sequence",
      calls.length === 6 && methods === expectedMethods,
      `calls=${calls.length} methods=${methods}`,
    );

    check(
      "push.success.result",
      result.data.commit_sha === "commit-sha" &&
        result.data.tree_sha === "tree-sha" &&
        result.data.blob_sha === "blob-sha" &&
        result.data.branch === "main" &&
        result.data.created_branch === false,
      "returns actual commit, tree and blob identifiers",
    );

    check(
      "push.success.tree-body",
      calls[3]?.body !== undefined &&
        (calls[3].body as { base_tree?: string }).base_tree === "base-tree" &&
        (calls[3].body as { tree?: Array<{ path?: string }> }).tree?.[0]?.path === "docs/report.txt",
      "tree request uses base tree and validated path",
    );

    check(
      "push.success.ref-update",
      calls[5]?.url.endsWith("/git/refs/heads/main") === true &&
        (calls[5].body as { sha?: string })?.sha === "commit-sha",
      "updates only the requested branch",
    );

    check(
      "push.success.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes and zeroes credential once",
    );
  }

  // Missing requested branch must fail before any write request.
  {
    const credential = makeHandle();
    let calls = 0;

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () => {
        calls++;
        return response(404, { message: "branch not found" });
      }) as typeof fetch,
    });

    await expectCode("push.missing-branch", "GITHUB_NOT_FOUND", () =>
      client.pushFile(
        credential.handle,
        "owner",
        "repo",
        "missing-branch",
        "report.txt",
        "content",
        "Add report",
      ),
    );

    check(
      "push.missing-branch.no-write",
      calls === 1,
      `fetch calls=${calls}; no Git object creation`,
    );

    check(
      "push.missing-branch.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes credential after branch lookup failure",
    );
  }

  // A failed mutation is never retried; the compound operation disposes once.
  {
    const credential = makeHandle();
    let calls = 0;

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () => {
        calls++;
        if (calls === 1) return response(200, { object: { sha: "base-sha" } });
        if (calls === 2) return response(200, { tree: { sha: "base-tree" } });
        return response(500, { message: "controlled blob failure" });
      }) as typeof fetch,
    });

    await expectCode("push.mutation-failure", "GITHUB_SERVER_ERROR", () =>
      client.pushFile(
        credential.handle,
        "owner",
        "repo",
        "main",
        "report.txt",
        "content",
        "Add report",
      ),
    );

    check(
      "push.mutation-no-retry",
      calls === 3,
      `fetch calls=${calls}`,
    );

    check(
      "push.mutation-dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes credential after mutation failure",
    );
  }
  // Pull-request creation: verify endpoint, payload, result and disposal.
  {
    const credential = makeHandle();
    let calls = 0;
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedBody: unknown;

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        capturedUrl = String(url);
        capturedMethod = String(init?.method ?? "GET");
        capturedBody = typeof init?.body === "string"
          ? JSON.parse(init.body)
          : undefined;

        return response(201, {
          number: 42,
          html_url: "https://github.test/owner/repo/pull/42",
          head: { ref: "feature/report" },
          base: { ref: "main" },
          state: "open",
        });
      }) as typeof fetch,
    });

    const result = await client.createPullRequest(
      credential.handle,
      "owner",
      "repo",
      "feature/report",
      "main",
      "Add financial report",
      "Please review this report.",
    );

    check(
      "pull.success.request",
      calls === 1 &&
        capturedMethod === "POST" &&
        capturedUrl === "https://github.test/repos/owner/repo/pulls",
      `calls=${calls} method=${capturedMethod} url=${capturedUrl}`,
    );

    const requestBody = capturedBody as {
      head?: string;
      base?: string;
      title?: string;
      body?: string;
    };

    check(
      "pull.success.payload",
      requestBody?.head === "feature/report" &&
        requestBody?.base === "main" &&
        requestBody?.title === "Add financial report" &&
        requestBody?.body === "Please review this report.",
      "sends exact head, base, title and body",
    );

    check(
      "pull.success.result",
      result.data.number === 42 &&
        result.data.head === "feature/report" &&
        result.data.base === "main" &&
        result.data.state === "open" &&
        result.data.html_url === "https://github.test/owner/repo/pull/42",
      "maps provider response to PullResult",
    );

    check(
      "pull.success.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes and zeroes credential",
    );
  }

  // Failed PR mutation: no retry and credential disposal.
  {
    const credential = makeHandle();
    let calls = 0;

    const client = new GitHubApiClient({
      baseUrl: "https://github.test",
      fetchImpl: (async () => {
        calls++;
        return response(500, { message: "controlled PR failure" });
      }) as typeof fetch,
    });

    await expectCode("pull.failure", "GITHUB_SERVER_ERROR", () =>
      client.createPullRequest(
        credential.handle,
        "owner",
        "repo",
        "feature/report",
        "main",
        "Add financial report",
        "Please review.",
      ),
    );

    check(
      "pull.failure.no-retry",
      calls === 1,
      `fetch calls=${calls}`,
    );

    check(
      "pull.failure.dispose",
      credential.disposalCount() === 1 &&
        credential.buffer.every((value) => value === 0),
      "disposes and zeroes credential after failure",
    );
  }
  console.log(`PHASE315_GITHUB_API_CLIENT: ${pass} PASS, ${fail} FAIL`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("FATAL:", error);
  process.exitCode = 1;
});