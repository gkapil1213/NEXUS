// src/api/recovery/routes.ts
// Phase 179: operator recovery control API.
//
// Five routes, each gated by requireSession (attached in http.ts) and by
// the existing project-scoped authorization helper authorizeProject().
//
// Permission mapping (reuses the existing Permission union):
//   read                       -> execution:read
//   reconcile request          -> execution:retry
//   cancellation request       -> execution:cancel
//
// Reads go through RecoveryOperationsService (Phase 178, read-only).
// Writes go through RecoveryControlService (Phase 178, fenced). This file
// never touches the intent store directly, never writes KNOWN_GOOD, and
// never invokes a provider.

import { Router, type Response } from "express";
import { createHash } from "crypto";
import { authorizeProject } from "../../core/project-authorization";
import { Err } from "../../core/errors";
import { sendError } from "../../server/errors";
import type { KernelServices } from "../../core/kernel";
import type { IdempotencyBackend } from "../../server/idempotency";

export interface RecoveryRouterDeps {
  services: KernelServices;
  idempotency: IdempotencyBackend;
}

export function createRecoveryRouter(deps: RecoveryRouterDeps): Router {
  const router = Router();

  const authzCtx = () => ({
    engine: deps.services.engine,
    audit: deps.services.audit,
    memberships: deps.services.memberships,
  });

  const requireOps = () => {
    if (!deps.services.recoveryOperations) {
      throw Err.startup("RECOVERY_NOT_WIRED", "recovery operations service not available");
    }
    if (!deps.services.recoveryControl) {
      throw Err.startup("RECOVERY_NOT_WIRED", "recovery control service not available");
    }
    if (!deps.services.releaseIntents) {
      throw Err.startup("RELEASE_INTENTS_NOT_WIRED", "release intent service not available");
    }
    return {
      ops: deps.services.recoveryOperations,
      ctrl: deps.services.recoveryControl,
      intents: deps.services.releaseIntents,
    };
  };

  // -------- GET /api/recovery/intents --------
  router.get("/intents", async (req: any, res) => {
    try {
      const { ops } = requireOps();
      const actor = req.actor;
      const projectId = typeof req.query.projectId === "string" ? req.query.projectId : "";
      if (!projectId) {
        throw Err.validation("PROJECT_ID_REQUIRED", "projectId query parameter is required");
      }
      const environment = typeof req.query.environment === "string" ? req.query.environment : undefined;
      await authorizeProject(authzCtx(), actor, "execution:read", projectId);
      const filter: { projectId: string; environment?: string } = { projectId };
      if (environment) filter.environment = environment;
      const snapshots = await ops.listSnapshotsAuthoritative(filter);
      res.json({ requestId: req.requestId, data: { snapshots } });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- GET /api/recovery/intents/:intentKey --------
  router.get("/intents/:intentKey", async (req: any, res) => {
    try {
      const { ops, intents } = requireOps();
      const actor = req.actor;
      const intentKey = String(req.params.intentKey);
      const intent = await intents.getAuthoritative(intentKey);
      if (!intent) throw Err.notFound("INTENT_NOT_FOUND", "intent not found");
      if (!intent.projectId) throw Err.integrity("PROJECT_MISSING", "intent has no projectId");
      await authorizeProject(authzCtx(), actor, "execution:read", intent.projectId);
      const envQuery = typeof req.query.environment === "string" ? req.query.environment : undefined;
      if (envQuery && envQuery !== intent.environment) {
        throw Err.validation("ENVIRONMENT_MISMATCH", "environment does not match intent");
      }
      const snapshot = await ops.snapshotAuthoritative(intentKey);
      const decision = ops.explainDecision(intent);
      const evidence = ops.inspectEvidence(intent);
      const identity = snapshot ? ops.verifyIdentityChain(snapshot) : null;
      const freshness = snapshot ? ops.evaluateFreshness(snapshot, evidence) : null;
      res.json({
        requestId: req.requestId,
        data: { snapshot, decision, evidence, identity, freshness },
      });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- GET /api/recovery/intents/:intentKey/decision --------
  router.get("/intents/:intentKey/decision", async (req: any, res) => {
    try {
      const { ops, intents } = requireOps();
      const actor = req.actor;
      const intentKey = String(req.params.intentKey);
      const intent = await intents.getAuthoritative(intentKey);
      if (!intent) throw Err.notFound("INTENT_NOT_FOUND", "intent not found");
      if (!intent.projectId) throw Err.integrity("PROJECT_MISSING", "intent has no projectId");
      await authorizeProject(authzCtx(), actor, "execution:read", intent.projectId);
      const decision = ops.explainDecision(intent);
      res.json({ requestId: req.requestId, data: { decision } });
    } catch (e) {
      sendError(res, req.requestId, e);
    }
  });

  // -------- POST /api/recovery/intents/:intentKey/reconcile --------
  router.post("/intents/:intentKey/reconcile", async (req: any, res) => {
    await withIdempotency(deps, req, res, async () => {
      const { ctrl, intents } = requireOps();
      const actor = req.actor;
      const intentKey = String(req.params.intentKey);
      const intent = await intents.getAuthoritative(intentKey);
      if (!intent) throw Err.notFound("INTENT_NOT_FOUND", "intent not found");
      if (!intent.projectId) throw Err.integrity("PROJECT_MISSING", "intent has no projectId");
      await authorizeProject(authzCtx(), actor, "execution:retry", intent.projectId);

      const body = (req.body ?? {}) as { environment?: unknown; force?: unknown };
      if (body.environment !== undefined && body.environment !== intent.environment) {
        throw Err.validation("ENVIRONMENT_MISMATCH", "environment does not match intent");
      }
      const force = body.force === true;

      const result = await ctrl.requestReconciliation({
        intentKey,
        actor: actor.email,
        projectId: intent.projectId,
        force,
      });
      if (!result.accepted) {
        throw mapRejectToError(result.reason);
      }
      return { status: 200, body: { requestId: req.requestId, data: result } };
    });
  });

  // -------- POST /api/recovery/intents/:intentKey/cancel --------
  router.post("/intents/:intentKey/cancel", async (req: any, res) => {
    await withIdempotency(deps, req, res, async () => {
      const { ctrl, intents } = requireOps();
      const actor = req.actor;
      const intentKey = String(req.params.intentKey);
      const intent = await intents.getAuthoritative(intentKey);
      if (!intent) throw Err.notFound("INTENT_NOT_FOUND", "intent not found");
      if (!intent.projectId) throw Err.integrity("PROJECT_MISSING", "intent has no projectId");
      await authorizeProject(authzCtx(), actor, "execution:cancel", intent.projectId);

      const body = (req.body ?? {}) as { environment?: unknown };
      if (body.environment !== undefined && body.environment !== intent.environment) {
        throw Err.validation("ENVIRONMENT_MISMATCH", "environment does not match intent");
      }

      const result = await ctrl.requestCancellation({
        intentKey,
        actor: actor.email,
        projectId: intent.projectId,
      });
      if (!result.accepted) {
        throw mapRejectToError(result.reason);
      }
      return { status: 200, body: { requestId: req.requestId, data: result } };
    });
  });

  return router;
}

function mapRejectToError(reason: string) {
  if (/terminal/i.test(reason)) return Err.conflict("TERMINAL_STATE", reason);
  if (/exhaust/i.test(reason)) return Err.conflict("RETRIES_EXHAUSTED", reason);
  if (/lease/i.test(reason)) return Err.conflict("LEASE_HELD", reason);
  if (/cancel/i.test(reason)) return Err.conflict("CANCELLATION_IN_PROGRESS", reason);
  if (/not found/i.test(reason)) return Err.notFound("INTENT_NOT_FOUND", reason);
  if (/scope/i.test(reason)) return Err.denied("SCOPE_MISMATCH", reason);
  return Err.conflict("CONTROL_REJECTED", reason);
}

async function withIdempotency(
  deps: RecoveryRouterDeps,
  req: any,
  res: Response,
  handler: () => Promise<{ status: number; body: unknown }>,
): Promise<void> {
  try {
    const rawKey = req.headers["idempotency-key"];
    const key = typeof rawKey === "string" ? rawKey : Array.isArray(rawKey) ? rawKey[0] : undefined;
    if (!key) {
      throw Err.validation("IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required");
    }

    const actor = req.actor;
    if (!actor) throw Err.auth("UNAUTHENTICATED", "authentication required");

    const principalId = actor.id;
    const method = String(req.method);
    const path = String(req.path);
    const bodyString = JSON.stringify(req.body ?? {});
    const requestHash = createHash("sha256").update(bodyString).digest("hex");

    const claimInput = {
      idempotencyKey: key,
      principalId,
      method,
      path,
      requestHash,
      createdAt: Date.now(),
    };

    const claim = await deps.idempotency.claim(claimInput);

    if (claim.status === "CONFLICT") {
      throw Err.conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "Idempotency-Key reused with a different request",
      );
    }

    if (claim.status === "IN_PROGRESS") {
      throw Err.conflict(
        "IDEMPOTENCY_IN_PROGRESS",
        "A request with this Idempotency-Key is already in progress; check the operation state before retrying",
      );
    }

    // Phase 308: an expired lease on a prior attempt moved this key into
    // RECOVERABLE. The original handler may have executed (a crash between
    // handler() and complete()). We do NOT re-run it. The operator must
    // inspect the intent state (GET /api/recovery/intents/:intentKey)
    // and, if warranted, issue a new attempt under a NEW Idempotency-Key.
    // This is the only way to guarantee no double side effects when the
    // original operation may have committed before the crash.
    if (claim.status === "RECOVERABLE") {
      throw Err.conflict(
        "IDEMPOTENCY_NEEDS_RECONCILIATION",
        "A prior request with this Idempotency-Key did not complete and may have applied side effects; inspect the intent state and retry with a new Idempotency-Key if safe",
      );
    }

    // Phase 308: an operator-acknowledged RECOVERABLE claim. Still not
    // re-executable under the same key -- reconciliation is explicit.
    if (claim.status === "NEEDS_RECONCILIATION") {
      throw Err.conflict(
        "IDEMPOTENCY_NEEDS_RECONCILIATION",
        "This Idempotency-Key is awaiting manual reconciliation; inspect the intent state and retry with a new Idempotency-Key if safe",
      );
    }

    if (claim.status === "COMPLETED") {
      const replayed = JSON.parse(claim.record.responseBody);
      res.status(claim.record.responseStatus).json(replayed);
      return;
    }

    // Phase 308: only CLAIMED reaches here. TypeScript narrows through
    // the four negative branches above (CONFLICT, IN_PROGRESS, RECOVERABLE,
    // NEEDS_RECONCILIATION, COMPLETED) so `claim` is now `{ status: "CLAIMED";
    // ownerToken: string; generation: number; leaseExpiresAt: number }`.
    // If narrowing fails in a future TS version, the assertion below is
    // the fix: `const c = claim as typeof claim & { ownerToken: string; generation: number };`
    const claimed = claim as Extract<typeof claim, { status: "CLAIMED" }>;
    const { status, body } = await handler();

    if (status >= 200 && status < 300) {
      try {
        await deps.idempotency.complete(
          { ...claimInput, ownerToken: claimed.ownerToken, generation: claimed.generation, now: Date.now() },
          status,
          JSON.stringify(body),
        );
      } catch (completionError) {
        if (
          completionError instanceof Error &&
          completionError.message === "IDEMPOTENCY_CLAIM_COMPLETION_REJECTED"
        ) {
          throw Err.conflict(
            "IDEMPOTENCY_NEEDS_RECONCILIATION",
            "The operation may have succeeded, but its idempotency record could not be completed. Inspect the operation state before retrying with a new Idempotency-Key.",
          );
        }
        throw completionError;
      }
    }

    res.status(status).json(body);
  } catch (e) {
    sendError(res, req.requestId, e);
  }
}
