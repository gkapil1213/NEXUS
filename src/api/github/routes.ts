
// src/api/github/routes.ts
//
// Phase 314: authenticated GitHub API surface (personal connection + repo
// reads). Mounted behind protectedApiMw (session + rate limit) in http.ts.
//
// Actor is ALWAYS req.actor (from requireSession). Never a browser-supplied id.
// Every handler resolves credentials via GitHubCredentialResolver (explicit
// identity, owner-scoped); never returns credential material.

import { Router } from "express";
import { Err } from "../../core/errors";
import { sendError } from "../../server/errors";
import type { KernelServices } from "../../core/kernel";
import { requireGitHubPermission } from "./require-github-authz";
import type { PolicyActor } from "../../core/github/github-authorization-policy";
import { assertSafeCommitPath } from "../../core/github";

export interface GitHubRouterDeps {
  services: KernelServices;
}

function requireGitHub(services: KernelServices) {
  if (services.persistenceMode === "shared") {
    if (
      !services.githubCredentialsAsync ||
      !services.githubResolverAsync ||
      !services.githubApiClient
    ) {
      throw Err.startup(
        "GITHUB_NOT_WIRED",
        "GitHub integration is not configured for shared persistence",
      );
    }

    return {
      repo: services.githubCredentialsAsync,
      resolver: services.githubResolverAsync,
      api: services.githubApiClient,
      audit: services.githubAudit,
    };
  }

  if (
    !services.githubCredentials ||
    !services.githubResolver ||
    !services.githubApiClient
  ) {
    throw Err.startup(
      "GITHUB_NOT_WIRED",
      "GitHub integration is not configured (NEXUS_GITHUB_CREDENTIALS_KEY missing or subsystem not wired)",
    );
  }

  return {
    repo: services.githubCredentials,
    resolver: services.githubResolver,
    api: services.githubApiClient,
    audit: services.githubAudit,
  };
}

function policyActor(actor: any): PolicyActor {
  return {
    id: actor.id,
    status: actor.status,
    role: actor.role,
  };
}

function auditBase(actor: any, requestId: string) {
  return {
    actor: {
      id: actor.id,
      email: actor.email,
      role: actor.role,
    },
    requestId,
  };
}

export function createGitHubRouter(deps: GitHubRouterDeps): Router {
  const router = Router();

  // -------- GET /api/github/connection --------
  router.get("/connection", async (req: any, res) => {
    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:read",
        "github.connection.read",
      );

      const { repo } = requireGitHub(deps.services);
      const meta = await repo.getActivePersonalConnection(req.actor.id);

      res.json({
        requestId: req.requestId,
        data: { connection: meta },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- POST /api/github/connection/pat --------
  // Body: { token: string, scopes?: string }
  // Verifies the token against the real GitHub API (/user) BEFORE persisting.
  router.post("/connection/pat", async (req: any, res) => {
    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:connect",
        "github.connection.connect",
      );

      const { repo, audit } = requireGitHub(deps.services);
      const token = req.body?.token;

      if (typeof token !== "string" || token.length === 0) {
        throw Err.validation(
          "GITHUB_TOKEN_REQUIRED",
          "token is required",
        );
      }

      // Verify the token against GitHub before storing it.
      const base = "https://api.github.com";

      const resUser = await fetch(`${base}/user`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });

      if (resUser.status === 401) {
        throw Err.auth(
          "GITHUB_UNAUTHORIZED",
          "GitHub rejected the token (401)",
        );
      }

      if (!resUser.ok) {
        throw Err.runtime(
          "GITHUB_VERIFY_FAILED",
          `GitHub verification failed (${resUser.status})`,
        );
      }

      const u = await resUser.json() as {
        id: number;
        login: string;
      };

      // Persist encrypted (AAD bound to actor.id).
      const kid = process.env.NEXUS_GITHUB_CREDENTIALS_KID ?? "k1";
      const now = Date.now();
      const id =
        "ghc_" + now + "_" + Math.random().toString(36).slice(2, 10);

      const meta = await repo.createPersonalConnection({
        id,
        userId: req.actor.id,
        githubUserId: Number(u.id),
        githubLogin: u.login,
        rawToken: token,
        scopes:
          typeof req.body?.scopes === "string"
            ? req.body.scopes
            : "repo",
        kid,
        now,
      });

      if (audit) {
        const auditIdentity = {
          ...auditBase(req.actor, req.requestId),
          credentialIdentityType: "PERSONAL_USER",
          githubLogin: u.login,
          githubUserId: Number(u.id),
        };

        await audit.recordConnectionCreated(auditIdentity, meta.id);
        await audit.recordConnectionVerified(auditIdentity, meta.id);
      }

      res.json({
        requestId: req.requestId,
        data: { connection: meta },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- POST /api/github/connection/disconnect --------
  router.post("/connection/disconnect", async (req: any, res) => {
    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:connect",
        "github.connection.disconnect",
      );

      const { repo, audit } = requireGitHub(deps.services);
      const existing = await repo.getActivePersonalConnection(req.actor.id);
      const revoked = await repo.revokePersonalConnection(
        req.actor.id,
        Date.now(),
      );

      if (revoked && existing && audit) {
        await audit.recordConnectionRevoked(
          {
            ...auditBase(req.actor, req.requestId),
            credentialIdentityType: "PERSONAL_USER",
            githubLogin: existing.githubLogin,
            githubUserId: existing.githubUserId,
          },
          existing.id,
        );
      }

      res.json({
        requestId: req.requestId,
        data: { revoked },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- GET /api/github/repositories --------
  router.get("/repositories", async (req: any, res) => {
    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:read",
        "github.repository.read",
      );

      const { resolver, api, audit } = requireGitHub(deps.services);

      const outcome = await resolver.resolvePersonal(
        policyActor(req.actor),
        "personal.connection.use",
      );

      if (outcome.blocked) {
        if (audit) {
          await audit.recordAuthorizationDenied(
            auditBase(req.actor, req.requestId),
            "github.repository.read",
            outcome.reason,
          );
        }

        return res.json({
          requestId: req.requestId,
          data: {
            blocked: true,
            reason: outcome.reason,
            repositories: [],
          },
        });
      }

      const r = await api.listRepos(outcome.handle);

      if (audit) {
        await audit.recordRepositoryRead(
          {
            ...auditBase(req.actor, req.requestId),
            credentialIdentityType: "PERSONAL_USER",
          },
          null,
          "listRepositories",
        );
      }

      res.json({
        requestId: req.requestId,
        data: {
          repositories: r.data,
          rate: r.rate,
        },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- GET /api/github/repositories/:owner/:repo/branches --------
  router.get("/repositories/:owner/:repo/branches", async (req: any, res) => {
    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:read",
        "github.repository.read",
      );

      const { resolver, api, audit } = requireGitHub(deps.services);

      const outcome = await resolver.resolvePersonal(
        policyActor(req.actor),
        "personal.connection.use",
      );

      if (outcome.blocked) {
        if (audit) {
          await audit.recordAuthorizationDenied(
            auditBase(req.actor, req.requestId),
            "github.repository.read",
            outcome.reason,
          );
        }

        return res.json({
          requestId: req.requestId,
          data: {
            blocked: true,
            reason: outcome.reason,
            branches: [],
          },
        });
      }

      const owner = String(req.params.owner);
      const name = String(req.params.repo);

      const r = await api.listBranches(outcome.handle, owner, name);

      if (audit) {
        await audit.recordRepositoryRead(
          {
            ...auditBase(req.actor, req.requestId),
            credentialIdentityType: "PERSONAL_USER",
            repository: { owner, name },
          },
          { owner, name },
          "listBranches",
        );
      }

      res.json({
        requestId: req.requestId,
        data: {
          branches: r.data,
          rate: r.rate,
        },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- GET /api/github/repositories/:owner/:repo/commits --------
  router.get("/repositories/:owner/:repo/commits", async (req: any, res) => {
    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:read",
        "github.repository.read",
      );

      const { resolver, api, audit } = requireGitHub(deps.services);

      const outcome = await resolver.resolvePersonal(
        policyActor(req.actor),
        "personal.connection.use",
      );

      if (outcome.blocked) {
        if (audit) {
          await audit.recordAuthorizationDenied(
            auditBase(req.actor, req.requestId),
            "github.repository.read",
            outcome.reason,
          );
        }

        return res.json({
          requestId: req.requestId,
          data: {
            blocked: true,
            reason: outcome.reason,
            commits: [],
          },
        });
      }

      const owner = String(req.params.owner);
      const name = String(req.params.repo);

      const r = await api.listCommits(outcome.handle, owner, name);

      if (audit) {
        await audit.recordRepositoryRead(
          {
            ...auditBase(req.actor, req.requestId),
            credentialIdentityType: "PERSONAL_USER",
            repository: { owner, name },
          },
          { owner, name },
          "listCommits",
        );
      }

      res.json({
        requestId: req.requestId,
        data: {
          commits: r.data,
          rate: r.rate,
        },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- GET /api/github/rate-limit --------
  router.get("/rate-limit", async (req: any, res) => {
    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:read",
        "github.rate_limit.read",
      );

      const { resolver, api } = requireGitHub(deps.services);

      const outcome = await resolver.resolvePersonal(
        policyActor(req.actor),
        "personal.connection.read",
      );

      if (outcome.blocked) {
        return res.json({
          requestId: req.requestId,
          data: {
            blocked: true,
            reason: outcome.reason,
            rate: null,
          },
        });
      }

      const r = await api.getRateLimit(outcome.handle);

      res.json({
        requestId: req.requestId,
        data: { rate: r.rate },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- POST /api/github/repositories/:owner/:repo/files --------
  router.post("/repositories/:owner/:repo/files", async (req: any, res) => {
    let handle: any = null;
    let handedToApi = false;

    const owner = String(req.params.owner ?? "");
    const name = String(req.params.repo ?? "");
    const path = typeof req.body?.path === "string" ? req.body.path : "";
    const branch =
      typeof req.body?.branch === "string"
        ? req.body.branch.trim()
        : "";

    try {
      await requireGitHubPermission(
        deps.services,
        req,
        "github:push",
        "github.file.push",
      );

      const { resolver, api, audit } = requireGitHub(deps.services);

            if (
        !/^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) ||
        !/^[A-Za-z0-9_.-]{1,100}$/.test(name) ||
        name === "." ||
        name === ".."
      ) {
        throw Err.validation(
          "GITHUB_REPOSITORY_INVALID",
          "A valid repository owner and name are required",
        );
      }

      const safePath = assertSafeCommitPath(path);

      if (!branch || branch.length > 255) {
        throw Err.validation(
          "GITHUB_BRANCH_INVALID",
          "A valid target branch is required",
        );
      }

      if (typeof req.body?.content !== "string") {
        throw Err.validation(
          "GITHUB_FILE_CONTENT_REQUIRED",
          "File content must be a string",
        );
      }

      if (
        typeof req.body?.message !== "string" ||
        !req.body.message.trim() ||
        req.body.message.length > 500
      ) {
        throw Err.validation(
          "GITHUB_COMMIT_MESSAGE_INVALID",
          "A commit message between 1 and 500 characters is required",
        );
      }

      const outcome = await resolver.resolvePersonal(
        policyActor(req.actor),
        "personal.repository.write",
      );

      if (outcome.blocked) {
        if (audit) {
          await audit.recordAuthorizationDenied(
            auditBase(req.actor, req.requestId),
            "github.file.push",
            outcome.reason,
          );
        }

        return res.json({
          requestId: req.requestId,
          data: {
            blocked: true,
            reason: outcome.reason,
          },
        });
      }

      handle = outcome.handle;

      // Do not mutate GitHub unless the start audit succeeds.
      if (audit) {
        await audit.recordFilePushStarted(
          auditBase(req.actor, req.requestId),
          { owner, name },
          safePath,
          branch,
        );
      }

      handedToApi = true;

      let result;

      try {
        result = await api.pushFile(
          handle,
          owner,
          name,
          branch,
          safePath,
          req.body.content,
          req.body.message.trim(),
        );
      } catch (providerError) {
        if (audit) {
          const failure = providerError as {
            code?: unknown;
            details?: Record<string, unknown>;
          };

          const code = failure?.code;
          const details = failure?.details ?? {};

          const rawStatus = details.providerStatus;

          const providerStatus =
            typeof rawStatus === "number" &&
            Number.isInteger(rawStatus) &&
            rawStatus >= 100 &&
            rawStatus <= 599
              ? rawStatus
              : null;

          const allowedMethods = [
            "GET",
            "POST",
            "PUT",
            "PATCH",
            "DELETE",
          ];

          const rawMethod = details.providerMethod;

          const providerMethod =
            typeof rawMethod === "string" &&
            allowedMethods.includes(rawMethod)
              ? rawMethod
              : undefined;

          const rawOperation = details.providerOperation;

          const providerOperation =
            typeof rawOperation === "string"
              ? rawOperation.slice(0, 240)
              : undefined;

          try {
            await audit.recordFilePushFailed(
              auditBase(req.actor, req.requestId),
              { owner, name },
              safePath,
              branch,
              providerStatus,
              typeof code === "string"
                ? code.slice(0, 100)
                : "GITHUB_WRITE_FAILED",
              {
                providerMethod,
                providerOperation,
              },
            );
          } catch {
            // Preserve the original provider error.
          }
        }

        throw providerError;
      }

      let auditRecorded = true;

      if (audit) {
        try {
          await audit.recordFilePushSucceeded(
            auditBase(req.actor, req.requestId),
            { owner, name },
            safePath,
            result.data.branch,
            result.data.commit_sha,
          );
        } catch {
          auditRecorded = false;
        }
      }

      return res.json({
        requestId: req.requestId,
        data: {
          push: result.data,
          rate: result.rate,
          auditRecorded,
        },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    } finally {
      if (handle && !handedToApi) {
        handle.dispose();
      }
    }
  });

  // -------- POST /api/github/repositories/:owner/:repo/pull-requests --------
  router.post(
    "/repositories/:owner/:repo/pull-requests",
    async (req: any, res) => {
      let handle: any = null;
      let handedToApi = false;

      const owner = String(req.params.owner ?? "");
      const name = String(req.params.repo ?? "");

      try {
        await requireGitHubPermission(
          deps.services,
          req,
          "github:push",
          "github.pull_request.create",
        );

        const { resolver, api, audit } = requireGitHub(deps.services);

                if (
          !/^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) ||
          !/^[A-Za-z0-9_.-]{1,100}$/.test(name) ||
          name === "." ||
          name === ".."
        ) {
          throw Err.validation(
            "GITHUB_REPOSITORY_INVALID",
            "A valid repository owner and name are required",
          );
        }

        const { head, base, title, body } = req.body ?? {};

        if (
          typeof head !== "string" ||
          !head.trim() ||
          head.length > 255 ||
          typeof base !== "string" ||
          !base.trim() ||
          base.length > 255
        ) {
          throw Err.validation(
            "GITHUB_PULL_REQUEST_BRANCH_INVALID",
            "Valid head and base branches are required",
          );
        }

        if (
          typeof title !== "string" ||
          !title.trim() ||
          title.length > 256
        ) {
          throw Err.validation(
            "GITHUB_PULL_REQUEST_TITLE_INVALID",
            "A pull request title between 1 and 256 characters is required",
          );
        }

        if (
          body !== undefined &&
          (typeof body !== "string" || body.length > 65536)
        ) {
          throw Err.validation(
            "GITHUB_PULL_REQUEST_BODY_INVALID",
            "Pull request body must be a string of at most 65536 characters",
          );
        }

        const outcome = await resolver.resolvePersonal(
          policyActor(req.actor),
          "personal.repository.write",
        );

        if (outcome.blocked) {
          if (audit) {
            await audit.recordAuthorizationDenied(
              auditBase(req.actor, req.requestId),
              "github.pull_request.create",
              outcome.reason,
            );
          }

          return res.json({
            requestId: req.requestId,
            data: {
              blocked: true,
              reason: outcome.reason,
            },
          });
        }

        handle = outcome.handle;
        handedToApi = true;

        const result = await api.createPullRequest(
          handle,
          owner,
          name,
          head.trim(),
          base.trim(),
          title.trim(),
          body ?? "",
        );

        let auditRecorded = true;

        if (audit) {
          try {
            await audit.recordPullRequestCreated(
              auditBase(req.actor, req.requestId),
              { owner, name },
              result.data.number,
              result.data.head,
              result.data.base,
            );
          } catch {
            auditRecorded = false;
          }
        }

        return res.json({
          requestId: req.requestId,
          data: {
            pullRequest: result.data,
            rate: result.rate,
            auditRecorded,
          },
        });
      } catch (e) {
        sendError(res, req.requestId, e);
      } finally {
        if (handle && !handedToApi) {
          handle.dispose();
        }
      }
    },
  );

  return router;
}
