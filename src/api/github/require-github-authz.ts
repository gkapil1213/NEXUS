// Phase 314 Work Package A: centralized GitHub route authorization.
// Actor identity always comes from requireSession, never from request input.

import { Err } from "../../core/errors";
import type { KernelServices } from "../../core/kernel";
import type { Permission } from "../../core/types";
import type { Request } from "express";

type AuthenticatedRequest = Request & {
  actor?: {
    id: string;
    role: string;
    status: string;
    email?: string;
  };
  requestId?: string;
};

export async function requireGitHubPermission(
  services: KernelServices,
  req: AuthenticatedRequest,
  permission: Permission,
  operation: string,
): Promise<{ actor: NonNullable<AuthenticatedRequest["actor"]> }> {
  const actor = req.actor;

  if (!actor) {
    throw Err.auth("UNAUTHENTICATED", "authentication required");
  }

  const audit = services.githubAudit;
  if (!audit) {
    throw Err.runtime(
      "GITHUB_AUDIT_UNAVAILABLE",
      "GitHub authorization audit is unavailable",
    );
  }

  const decision = services.authz.decide(
    { role: actor.role as any, status: actor.status as any, email: actor.email ?? "" },
    permission,
  );

  const base = {
    actor: { id: actor.id, email: actor.email, role: actor.role },
    requestId: req.requestId,
  };

  if (!decision.allowed) {
    await audit.recordAuthorizationDenied(base, operation, decision.reason);
    throw Err.denied("GITHUB_PERMISSION_DENIED", decision.reason);
  }

  await audit.recordAuthorizationGranted(base, operation, permission);
  return { actor };
}

/** Pure policy check only. Do not use this as route enforcement. */
export function actorHasGitHubPermission(
  services: KernelServices,
  actor: AuthenticatedRequest["actor"],
  permission: Permission,
): boolean {
  if (!actor) return false;

  return services.authz.decide(
    { role: actor.role as any, status: actor.status as any, email: actor.email ?? "" },
    permission,
  ).allowed;
}