// src/core/github/github-api-client.ts
//
// Phase 314: real GitHub REST API client with explicit credential handles.
//
// Every call takes a ResolvedCredentialHandle. The client reveals the token
// only for the duration of the fetch and disposes the handle in finally
// (brief 18: clear decrypted credential material). It never stores a token.
//
// Mirrors the fetch/headers/rate-limit/error conventions of the existing
// GitHubService (src/core/github.ts) but removes the mutable-token model.
//
// Error mapping:
//   401 -> GITHUB_UNAUTHORIZED
//   403 + x-ratelimit-remaining=0 -> GITHUB_RATE_LIMITED
//   403 -> GITHUB_FORBIDDEN
//   404 -> GITHUB_NOT_FOUND
//   409 -> GITHUB_CONFLICT
//   422 -> GITHUB_UNPROCESSABLE
//   5xx -> GITHUB_SERVER_ERROR (GET retryable once; mutations never)
//   network -> GITHUB_NETWORK_ERROR (GET retryable once; mutations return
//              { ambiguous: true } for reconciliation, never a blind retry)
import { Err, NexusError } from "../errors";

import type { ResolvedCredentialHandle } from "./github-credential-repository";
import {
  assertSafeCommitPath,
  type PushResult,
  type PullResult,
} from "../github";

export interface RateLimit {
  limit: number;
  remaining: number;
  reset_at: number; // ms epoch
}

export interface GitHubApiResult<T> {
  data: T;
  rate: RateLimit | null;
  status: number;
}

export interface GitHubApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface GitHubApiRequest {
  handle: ResolvedCredentialHandle;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  /** optional: not yet sent; reserved for idempotency-aware callers */
  idempotencyKey?: string;
}

const DEFAULT_BASE = "https://api.github.com";

function readRate(res: Response): RateLimit | null {
  const limit = Number(res.headers.get("x-ratelimit-limit"));
  const remaining = Number(res.headers.get("x-ratelimit-remaining"));
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return null;
  return { limit, remaining, reset_at: Number.isFinite(reset) ? reset * 1000 : Date.now() };
}

async function safeMessage(res: Response): Promise<string | null> {
  try {
    const j = (await res.json()) as { message?: string };
    return typeof j?.message === "string" ? j.message : null;
  } catch {
    return null;
  }
}
function safeProviderOperation(method: string, path: string): string {
  const pathname = path.split("?")[0]
    .replace(/\/repos\/[^/]+\/[^/]+/, "/repos/{owner}/{repo}")
    .replace(/\/git\/refs\/heads\/[^/]+/, "/git/refs/heads/{branch}")
    .replace(/\/git\/ref\/heads\/[^/]+/, "/git/ref/heads/{branch}")
    .replace(/\/git\/commits\/[^/]+/, "/git/commits/{sha}");

  return `${method} ${pathname.slice(0, 240)}`;
}

function providerFailure(
  req: GitHubApiRequest,
  status: number,
  code: string,
  message: string,
  category: "auth" | "authorization" | "not_found" | "conflict" | "validation" | "runtime",
  recoverable = false,
): NexusError {
  return new NexusError(code, message, category, {
    recoverable,
    details: {
      providerStatus: status,
      providerMethod: req.method,
      providerOperation: safeProviderOperation(req.method, req.path),
    },
  });
}
export class GitHubApiClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: GitHubApiClientOptions = {}) {
    this.base = opts.baseUrl ?? DEFAULT_BASE;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async request<T>(req: GitHubApiRequest): Promise<GitHubApiResult<T>> {
    return this.requestInternal<T>(req, true);
  }

  private async requestInternal<T>(
    req: GitHubApiRequest,
    disposeHandle: boolean,
  ): Promise<GitHubApiResult<T>> {
    const token = req.handle.revealMaterial().toString("utf8");
    const url = `${this.base}${req.path}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (req.body !== undefined) headers["Content-Type"] = "application/json";

    const init: RequestInit = {
      method: req.method,
      headers,
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
    };

    const isMutation = req.method !== "GET";
    const attempts = isMutation ? 1 : 2; // GET may retry once on 5xx/network
    let lastErr: unknown = null;

    try {
      for (let i = 0; i < attempts; i++) {
        let res: Response;
        try {
          res = await this.fetchImpl(url, init);
        } catch (e) {
          lastErr = e;
          if (i + 1 < attempts) continue;
          if (isMutation) {
            // Ambiguous: request may have reached GitHub. Do not retry.
            throw Err.runtime("GITHUB_MUTATION_AMBIGUOUS", "GitHub mutation outcome unknown (network error); reconcile before retrying");
          }
          throw Err.runtime("GITHUB_NETWORK_ERROR", `GitHub request failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        const rate = readRate(res);

               if (res.status === 401) {
          throw providerFailure(
            req, res.status, "GITHUB_UNAUTHORIZED",
            "GitHub rejected the credential (401)", "auth", true,
          );
        }

        if (res.status === 403) {
          if (rate && rate.remaining === 0) {
            throw providerFailure(
              req, res.status, "GITHUB_RATE_LIMITED",
              "GitHub rate limit exhausted", "runtime", true,
            );
          }

          const msg = await safeMessage(res);
          throw providerFailure(
            req, res.status, "GITHUB_FORBIDDEN",
            msg ?? "GitHub denied this action (403)", "authorization",
          );
        }

        if (res.status === 404) {
          throw providerFailure(
            req, res.status, "GITHUB_NOT_FOUND",
            "GitHub resource not found (404)", "not_found",
          );
        }

        if (res.status === 409) {
          const msg = await safeMessage(res);
          throw providerFailure(
            req, res.status, "GITHUB_CONFLICT",
            msg ?? "GitHub conflict (409)", "conflict", true,
          );
        }

        if (res.status === 422) {
          const msg = await safeMessage(res);
          throw providerFailure(
            req, res.status, "GITHUB_UNPROCESSABLE",
            msg ?? "GitHub could not process the request (422)",
            "validation", true,
          );
        }

        if (res.status >= 500) {
          if (i + 1 < attempts) continue;
          throw providerFailure(
            req, res.status, "GITHUB_SERVER_ERROR",
            `GitHub server error (${res.status})`, "runtime", true,
          );
        }
        const data = (res.status === 204 ? (null as unknown as T) : ((await res.json()) as T));
        return { data, rate, status: res.status };
      }
      // unreachable
      throw Err.runtime("GITHUB_NETWORK_ERROR", `GitHub request failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
    } finally {
      if (disposeHandle) {
        // Zero the decrypted credential buffer when this request owns its lifecycle.
        try { req.handle.dispose(); } catch { /* ignore */ }
      }
    }
  }

  /* --------------------------- read helpers --------------------------- */

  async listRepos(handle: ResolvedCredentialHandle, limit = 100): Promise<GitHubApiResult<Array<{ id: number; full_name: string; default_branch: string; private: boolean }>>> {
    return this.request({
      handle,
      method: "GET",
      path: `/user/repos?affiliation=owner,collaborator&sort=pushed&per_page=${limit}`,
    });
  }

  async listBranches(handle: ResolvedCredentialHandle, owner: string, repo: string): Promise<GitHubApiResult<Array<{ name: string; commit: { sha: string } }>>> {
    return this.request({
      handle,
      method: "GET",
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
    });
  }

  async listCommits(handle: ResolvedCredentialHandle, owner: string, repo: string, limit = 30): Promise<GitHubApiResult<Array<{ sha: string; commit: { message: string; author: { name: string; date: string } } }>>> {
    return this.request({
      handle,
      method: "GET",
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?per_page=${limit}`,
    });
  }

  async pushFile(
    handle: ResolvedCredentialHandle,
    owner: string,
    repo: string,
    branch: string,
    path: string,
    content: string,
    message: string,
  ): Promise<GitHubApiResult<PushResult>> {
    try {
      const safePath = assertSafeCommitPath(path);
      const encOwner = encodeURIComponent(owner);
      const encRepo = encodeURIComponent(repo);
      const repositoryPath = `/repos/${encOwner}/${encRepo}`;

      // Resolve the requested branch before creating any Git objects.
      const branchRef = await this.requestInternal<{
        object: { sha: string };
      }>({
        handle,
        method: "GET",
        path: `${repositoryPath}/git/ref/heads/${encodeURIComponent(branch)}`,
      }, false);

      const baseSha = branchRef.data.object.sha;

      const baseCommit = await this.requestInternal<{
        tree: { sha: string };
      }>({
        handle,
        method: "GET",
        path: `${repositoryPath}/git/commits/${encodeURIComponent(baseSha)}`,
      }, false);

      const blob = await this.requestInternal<{ sha: string }>({
        handle,
        method: "POST",
        path: `${repositoryPath}/git/blobs`,
        body: { content, encoding: "utf-8" },
      }, false);

      const tree = await this.requestInternal<{ sha: string }>({
        handle,
        method: "POST",
        path: `${repositoryPath}/git/trees`,
        body: {
          base_tree: baseCommit.data.tree.sha,
          tree: [{
            path: safePath,
            mode: "100644",
            type: "blob",
            sha: blob.data.sha,
          }],
        },
      }, false);

      const commit = await this.requestInternal<{
        sha: string;
        html_url: string;
      }>({
        handle,
        method: "POST",
        path: `${repositoryPath}/git/commits`,
        body: {
          message,
          tree: tree.data.sha,
          parents: [baseSha],
        },
      }, false);

      const updated = await this.requestInternal<unknown>({
        handle,
        method: "PATCH",
        path: `${repositoryPath}/git/refs/heads/${encodeURIComponent(branch)}`,
        body: { sha: commit.data.sha },
      }, false);

      return {
        data: {
          commit_sha: commit.data.sha,
          tree_sha: tree.data.sha,
          blob_sha: blob.data.sha,
          branch,
          created_branch: false,
          html_url: commit.data.html_url,
        },
        rate: updated.rate,
        status: updated.status,
      };
    } finally {
      try { handle.dispose(); } catch { /* ignore */ }
    }
  }
  async createPullRequest(
    handle: ResolvedCredentialHandle,
    owner: string,
    repo: string,
    head: string,
    base: string,
    title: string,
    body: string,
  ): Promise<GitHubApiResult<PullResult>> {
    try {
      const repositoryPath =
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

      const result = await this.requestInternal<{
        number: number;
        html_url: string;
        head: { ref: string };
        base: { ref: string };
        state: string;
      }>({
        handle,
        method: "POST",
        path: `${repositoryPath}/pulls`,
        body: { head, base, title, body },
      }, false);

      return {
        data: {
          number: result.data.number,
          html_url: result.data.html_url,
          head: result.data.head.ref,
          base: result.data.base.ref,
          state: result.data.state,
        },
        rate: result.rate,
        status: result.status,
      };
    } finally {
      try { handle.dispose(); } catch { /* ignore */ }
    }
  }
  async getRateLimit(handle: ResolvedCredentialHandle): Promise<GitHubApiResult<{ rate: RateLimit | null }>> {
    // /rate_limit returns JSON; the response headers also carry the limit.
    return this.request({ handle, method: "GET", path: "/rate_limit" });
  }
}