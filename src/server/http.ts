// src/server/http.ts
// Phase 179/180: production operator HTTP boundary.
//
// Phase 179: build the operator surface over the existing kernel.
// Phase 180: harden it -- security headers, bounded request IDs, body cap,
//   per-request timeout, rate limiting (auth-fail / read / control buckets),
//   liveness vs readiness split, opt-in structured access logging.
//
// No new server, no new router framework, no new auth, no new authz, no
// new idempotency store. Every control flow delegates to Phase 178
// services which own the recovery safety guarantees.

import express, { type Application } from "express";
import { nid } from "../core/db";
import { Err } from "../core/errors";
import { sendError } from "./errors";
import { requireSession } from "./auth-middleware";
import { createRecoveryRouter } from "../api/recovery/routes";
import { createGitHubRouter } from "../api/github/routes";
import { createAuthRouter } from "../api/auth/routes";
import { createProjectsRouter, createExecutionsRouter } from "../api/projects/routes";
import { createAwsEcsIdentityRouter } from "../api/aws/ecs-identity-routes";
import { createAgentsRouter } from "../api/agents/routes";
import { createAuditRouter } from "../api/audit/routes";
import { createEventsRouter } from "../api/events/routes";
import { createControlRouter } from "../api/control/routes";
import { createEngineeringRouter } from "../api/engineering/routes";
import { createCapabilitiesRouter } from "../api/capabilities/routes";
import { createConfigRouter } from "../api/config/routes";
import { createExecutionsExtrasRouter, createProjectSubmitRouter } from "../api/executions/routes";
import type { KernelServices } from "../core/kernel";
import type { HealthReport } from "../core/types";
import type { IdempotencyBackend } from "./idempotency";
import { RateLimiter, type RateLimitOptions, type RateLimitBucket } from "./rate-limit";
import { emitAccessLog } from "./logging";
import { probeDbHealth } from "./db-health";
import { resolvePersistenceMode } from "../core/persistence-mode";
import { resolveBackendConfig } from "../core/backend-config";
import { getPgClient } from "../core/pg-client";

/** Inbound X-Request-Id is accepted only if it matches this. Otherwise we
 *  generate one. Prevents header-injection / unbounded request IDs. */
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const DEFAULT_TIMEOUT_MS = 30_000;

export interface AppBootstrapSnapshot {
  boot: {
    status: "booting" | "ready" | "failed";
    steps: Array<{
      id: string;
      label: string;
      status: "pending" | "running" | "ok" | "fail";
    }>;
  };
  config: {
    env: "DEVELOPMENT" | "STAGING" | "PRODUCTION";
    version: string;
    build: string;
    sessionTtlMs: number;
  };
}
export interface HttpAppDeps {
  services: KernelServices;
  /** Server-owned health probe; never exposed to browser code. */
  kernelHealth?: () => Promise<HealthReport>;
  /** Phase 315: server-owned safe config view (no secrets). */
  configView?: () => unknown;
  idempotency: IdempotencyBackend;
  /** Optional. Defaults to enabled with permissive single-process limits. */
  rateLimit?: RateLimitOptions;
  /** Optional. Emits one structured JSON line per request when true. */
  accessLog?: boolean;
  /** Optional. Per-request deadline in ms. Default 30000. */
  requestTimeoutMs?: number;
  /** Minimal public frontend metadata; supplied only by the production server. */
  appBootstrap?: AppBootstrapSnapshot;
}

export function createHttpApp(deps: HttpAppDeps): Application {
  const app = express();
  app.disable("x-powered-by");

  const limiter = new RateLimiter(deps.rateLimit);
  const accessLogOn = deps.accessLog === true;
  const timeoutMs = deps.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  // --- 1. Request ID (bounded) ---
  app.use((req: any, res, next) => {
    const raw = req.headers["x-request-id"];
    const incoming = typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : undefined;
    const rid = incoming && REQUEST_ID_RE.test(incoming) ? incoming : nid("req");
    req.requestId = rid;
    res.setHeader("X-Request-Id", rid);
    next();
  });

  // --- 2. Security headers ---
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // --- 3. Access log (opt-in) ---
  if (accessLogOn) {
    app.use((req: any, res, next) => {
      const start = Date.now();
      res.on("finish", () => {
        // Phase 285: log only the pathname; never log the query string.
        // Query strings can carry credentials (?token=..., ?api_key=...).
        // req.path is Express's pathname (no query string). If req.path is
        // unavailable, fall back to "/" ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â never req.url or req.originalUrl,
        // both of which include the query string.
        const rawPath = typeof req.path === "string" ? req.path : "";
        const path = rawPath.startsWith("/") ? rawPath : "/" + rawPath;
        emitAccessLog({
          rid: req.requestId,
          method: req.method,
          path,
          status: res.statusCode,
          ms: Date.now() - start,
          principal: req.actor?.email ?? null,
          code: null,
        });
      });
      next();
    });
  }

  // --- 4. Content-Type gate (before body parsing) ---
  // Reject non-JSON bodies on state-changing methods when a body is present.
  // Content-Length: 0 or missing -> no body -> allowed. Charset params OK.
  app.use((req: any, res, next) => {
    const m = String(req.method).toUpperCase();
    if (m !== "POST" && m !== "PUT" && m !== "PATCH") return next();
    const len = Number(req.headers["content-length"] ?? 0);
    if (!Number.isFinite(len) || len <= 0) return next();
    const ct = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!ct.includes("application/json")) {
      return sendError(res, req.requestId,
        Err.validation("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json"));
    }
    next();
  });

  // --- 5. Body parser (strict, 64kb cap) ---
  app.use(express.json({ limit: "64kb", strict: true }));

  // --- 6. Per-request timeout (bounded processing) ---
  // On timeout: if the handler has not yet responded, send a 503 in the
  // existing SystemError envelope. The underlying handler keeps running
  // (any durable write it already performed is authoritative). Express's
  // headersSent guard makes a later duplicate response a no-op.
  app.use((req: any, res, next) => {
    const timer = setTimeout(() => {
      if (res.headersSent) return;
      try {
        res.status(503).json({
          requestId: req.requestId,
          error: {
            code: "REQUEST_TIMEOUT",
            message: "request processing exceeded deadline",
            category: "runtime",
            recoverable: true,
            timestamp: Date.now(),
          },
        });
      } catch { /* ignore */ }
    }, timeoutMs);
    res.on("finish", () => clearTimeout(timer));
    res.on("close", () => clearTimeout(timer));
    next();
  });

  // --- 7. Liveness (process-level) ---
  app.get("/health", (req: any, res) => {
    res.json({ requestId: req.requestId, data: { ok: true, kind: "live" } });
  });
  app.get("/health/live", (req: any, res) => {
    res.json({ requestId: req.requestId, data: { ok: true, kind: "live" } });
  });

  // Public, minimal frontend bootstrap metadata. This route is mounted only
  // when the production entrypoint supplies a completed boot snapshot.
  if (deps.appBootstrap) {
    app.get("/api/app/bootstrap", (req: any, res) => {
      const requestId = req.requestId ?? "req_unknown";
      const decision = limiter.check(
        String(req.ip ?? req.socket.remoteAddress ?? "unknown"),
        "read",
      );

      if (!decision.allowed) {
        res.setHeader("Retry-After", String(decision.retryAfterSec));
        sendError(
          res,
          requestId,
          Err.denied("RATE_LIMITED", "request rate exceeded"),
        );
        return;
      }

      res.json({
        requestId,
        data: {
          boot: deps.appBootstrap!.boot,
          config: deps.appBootstrap!.config,
        },
      });
    });
  }

  // --- 8. Readiness (dependency-level). Read-only; no provider calls,
  //        no lease acquisition, no recovery state mutation. ---
  app.get("/health/ready", async (req: any, res) => {
    const wiring: Record<string, boolean> = {
      executionStore: !!deps.services.executionStore,
      releaseIntents: !!deps.services.releaseIntents,
      recoveryOperations: !!deps.services.recoveryOperations,
      recoveryControl: !!deps.services.recoveryControl,
      sessions: !!deps.services.sessions,
      audit: !!deps.services.audit,
    };
    const wiringOk = Object.values(wiring).every(Boolean);

    // Phase 181: durable-state health. Read-only; no provider; no leases.
    type DbHealthLocal = {
      ok: boolean;
      checks: Record<string, { ok: boolean; detail: string }>;
      meta?: {
        persistence_mode: string;
        coordination_mode: string;
        instance_id: string | null;
        reason: string;
      };
    };
    let dbHealth: DbHealthLocal = {
      ok: false,
      checks: { dbHealth: { ok: false, detail: "executionStore unavailable" } },
    };
    if (wiringOk) {
      try {
        const store: any = deps.services.executionStore;
        const rawDb: any = store && typeof store === "object" ? store.db : undefined;
        const pm = resolvePersistenceMode();
        const cfg = resolveBackendConfig();
        let sharedBackendMeta: any = undefined;
        if (cfg.mode === "shared") {
          const client = getPgClient();
          if (client) {
            const probe = await client.probe();
            sharedBackendMeta = {
              family: cfg.sharedBackend ?? "unknown",
              url_redacted: cfg.sharedUrlRedacted,
              reachable: probe.ok,
              latency_ms: probe.latencyMs,
              detail: probe.detail,
            };
          } else {
            sharedBackendMeta = {
              family: cfg.sharedBackend ?? "unknown",
              url_redacted: cfg.sharedUrlRedacted,
              reachable: false,
              latency_ms: null,
              detail: "PgClient not connected at boot",
            };
          }
        }
        const meta: any = {
          persistence_mode: pm.mode,
          coordination_mode: pm.coordination,
          instance_id: pm.instanceId,
          reason: pm.reason,
        };
        if (sharedBackendMeta) meta.shared_backend = sharedBackendMeta;
        if (rawDb) {
          dbHealth = probeDbHealth(rawDb, meta);
        } else {
          dbHealth = { ok: false, checks: { dbHealth: { ok: false, detail: "raw db unavailable" } }, meta };
        }
      } catch (e) {
        const pm = resolvePersistenceMode();
        dbHealth = {
          ok: false,
          checks: { dbHealth: { ok: false, detail: (e as Error).message } },
          meta: {
            persistence_mode: pm.mode,
            coordination_mode: pm.coordination,
            instance_id: pm.instanceId,
            reason: pm.reason,
          },
        };
      }
    }

    const ready = wiringOk && dbHealth.ok;
    res.status(ready ? 200 : 503).json({
      requestId: req.requestId,
      data: {
        ok: ready,
        kind: "ready",
        checks: wiring,
        persistence: dbHealth.checks,
      },
    });
  });

  // --- Authentication API ---
  // Public: status, bootstrap, login. Protected internally: session, logout.
  // Reuse the existing server services and the single shared rate limiter.
  app.use(
    "/api/auth",
    createAuthRouter({
      services: deps.services,
      limiter,
    }),
  );

  // --- 9. Protected routes: authenticate, then rate limit, then route ---
  const sessionMw = requireSession(deps.services);

  // Projects and executions use the existing session middleware and
  // shared limiter. Service methods enforce project-scoped authorization.
  const protectedApiMw = (req: any, res: any, next: (err?: unknown) => void) => {
    sessionMw(req, res, (err?: unknown) => {
      if (err) {
        const ip = String(req.ip ?? req.socket?.remoteAddress ?? "unknown");
        const rl = limiter.check(ip, "auth-fail");
        if (!rl.allowed) {
          res.setHeader("Retry-After", String(rl.retryAfterSec));
          return sendError(res, req.requestId,
            Err.denied("RATE_LIMITED", "too many authentication failures"));
        }
        return next(err);
      }

      const principal = String(req.actor?.id ?? "unknown");
      const bucket: RateLimitBucket = req.method === "GET" ? "read" : "control";
      const rl = limiter.check(principal, bucket);
      if (!rl.allowed) {
        res.setHeader("Retry-After", String(rl.retryAfterSec));
        return sendError(res, req.requestId,
          Err.denied("RATE_LIMITED", "request rate exceeded for " + bucket));
      }
      next();
    });
  };

  app.use("/api/projects", protectedApiMw);
  app.use("/api/executions", protectedApiMw);
  app.use("/api/projects", createProjectsRouter(deps.services));
  app.use("/api/executions", createExecutionsRouter(deps.services));
  app.use("/api/agents", protectedApiMw);
  app.use("/api/agents", createAgentsRouter(deps.services));
  app.use("/api/aws/ecs", protectedApiMw);
  app.use("/api/aws/ecs", createAwsEcsIdentityRouter(deps.services));
  app.use("/api/recovery", (req: any, res, next) => {
    sessionMw(req, res, (err?: unknown) => {
      if (err) {
        // Unauthenticated. Bucket by client address.
        const ip = String(req.ip ?? req.socket?.remoteAddress ?? "unknown");
        const rl = limiter.check(ip, "auth-fail");
        if (!rl.allowed) {
          res.setHeader("Retry-After", String(rl.retryAfterSec));
          return sendError(res, req.requestId,
            Err.denied("RATE_LIMITED", "too many authentication failures"));
        }
        return next(err);
      }
      // Authenticated. Bucket by principal.
      const principal = String(req.actor?.id ?? "unknown");
      const bucket: RateLimitBucket = req.method === "GET" ? "read" : "control";
      const rl = limiter.check(principal, bucket);
      if (!rl.allowed) {
        res.setHeader("Retry-After", String(rl.retryAfterSec));
        return sendError(res, req.requestId,
          Err.denied("RATE_LIMITED", "request rate exceeded for " + bucket));
      }
      next();
    });
  });

  app.use("/api/recovery", createRecoveryRouter(deps));
  app.use("/api/github", protectedApiMw);
  app.use("/api/github", createGitHubRouter({ services: deps.services }));
  app.use("/api/config", createConfigRouter());
app.use("/api/audit", protectedApiMw);
app.use("/api/audit", createAuditRouter(deps.services));
app.use("/api/events", protectedApiMw);
app.use("/api/events", createEventsRouter(deps.services));
app.use("/api/control", protectedApiMw);
app.use("/api/control", createControlRouter({ services: deps.services, kernelHealth: deps.kernelHealth, configView: deps.configView }));
app.use("/api/executions", createExecutionsExtrasRouter(deps.services));
app.use("/api/engineering", protectedApiMw);
app.use("/api/engineering", createEngineeringRouter(deps.services));
app.use("/api/capabilities", protectedApiMw);
app.use("/api/capabilities", createCapabilitiesRouter(deps.services));
app.use("/api/projects", createProjectSubmitRouter(deps.services));

app.use("/api/diagnostics", (req: any, res, next) => {
    sessionMw(req, res, (err?: unknown) => {
      if (err) {
        const ip = String(req.ip ?? req.socket?.remoteAddress ?? "unknown");
        const rl = limiter.check(ip, "auth-fail");
        if (!rl.allowed) {
          res.setHeader("Retry-After", String(rl.retryAfterSec));
          return sendError(res, req.requestId,
            Err.denied("RATE_LIMITED", "too many authentication failures"));
        }
        return next(err);
      }

      const principal = String(req.actor?.id ?? "unknown");
      const rl = limiter.check(principal, "read");
      if (!rl.allowed) {
        res.setHeader("Retry-After", String(rl.retryAfterSec));
        return sendError(res, req.requestId,
          Err.denied("RATE_LIMITED", "request rate exceeded for read"));
      }
      next();
    });
  });

  app.get("/api/diagnostics/health", async (req: any, res) => {
    try {
      await deps.services.authz.authorize(
        req.actor,
        "system:diagnostics",
        { type: "system", id: "operational-diagnostics" },
      );

      res.json({
        requestId: req.requestId,
        data: deps.services.operationalHealth(),
      });
    } catch (error) {
      sendError(res, req.requestId, error);
    }
  });

  // --- 10. 404 (unmatched route) ---
  app.use((req: any, res) => {
    res.status(404).json({
      requestId: req.requestId ?? null,
      error: {
        code: "NOT_FOUND",
        message: "route not found",
        category: "not_found",
        recoverable: false,
        timestamp: Date.now(),
      },
    });
  });

  // --- 11. Terminal error handler ---
  app.use((err: any, req: any, res: any, _next: unknown) => {
    if (res.headersSent) return;
    // Express body-parser errors -> deterministic 4xx in our envelope.
    const t = err && typeof err === "object" ? (err as any).type : undefined;
    const status = err && typeof err === "object" ? (err as any).status : undefined;
    const isParseFail = t === "entity.parse.failed" ||
      (status === 400 && err instanceof SyntaxError);
    const isTooLarge = t === "entity.too.large" || status === 413;
    if (isParseFail) {
      return sendError(res, req.requestId ?? "req_unknown",
        Err.validation("MALFORMED_JSON", "request body is not valid JSON"));
    }
    if (isTooLarge) {
      return sendError(res, req.requestId ?? "req_unknown",
        Err.validation("REQUEST_TOO_LARGE", "request body exceeds 64kb limit"));
    }
    sendError(res, req.requestId ?? "req_unknown", err);
  });

  return app;
}