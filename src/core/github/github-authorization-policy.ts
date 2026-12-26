// src/core/github/github-authorization-policy.ts
//
// Phase 314: authorization policy for the GitHub integration domain.
//
// Org roles are a separate vocabulary from NEXUS project/NEXUS-global roles
// (security.ts ROLE_PERMISSIONS). Per brief 5.C:
//   - Do not equate project membership with organization membership.
//   - Do not infer GitHub org ownership from a NEXUS global role.
//
// An actor's effective authorization is the conjunction of:
//   1. user.status === "active"  (IdentityStatus)
//   2. an ACTIVE row in organization_memberships for (orgId, actor.id)
//   3. the org role permits the requested operation.
//
// A global OWNER/ADMIN with no org membership is DENIED for org operations.

export type OrganizationRole =
  | "ORG_OWNER"
  | "ORG_ADMIN"
  | "ORG_OPERATOR"
  | "ORG_MEMBER"
  | "ORG_VIEWER";

export interface PolicyActor {
  id: string;
  status: "active" | "suspended" | "disabled";
  role: string; // NEXUS global/project role; NEVER sufficient for org ops by itself
}

export interface OrgMembership {
  orgId: string;
  userId: string;
  role: OrganizationRole;
  status: "ACTIVE" | "SUSPENDED" | "REVOKED";
}

export type GitHubOrgOperation =
  | "org.installation.read"
  | "org.installation.manage"
  | "org.repository.read"
  | "org.repository.manage"
  | "org.service_identity.read"
  | "org.service_identity.manage";

export type GitHubPersonalOperation =
  | "personal.connection.read"
  | "personal.connection.use"
  | "personal.connection.revoke"
  | "personal.repository.write";

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
}

const ORG_ROLE_PERMS: Record<OrganizationRole, GitHubOrgOperation[]> = {
  ORG_OWNER: [
    "org.installation.read", "org.installation.manage",
    "org.repository.read", "org.repository.manage",
    "org.service_identity.read", "org.service_identity.manage",
  ],
  ORG_ADMIN: [
    "org.installation.read", "org.installation.manage",
    "org.repository.read", "org.repository.manage",
    "org.service_identity.read", "org.service_identity.manage",
  ],
  ORG_OPERATOR: [
    "org.installation.read",
    "org.repository.read", "org.repository.manage",
    "org.service_identity.read",
  ],
  ORG_MEMBER: [
    "org.installation.read",
    "org.repository.read",
  ],
  ORG_VIEWER: [
    "org.installation.read",
    "org.repository.read",
  ],
};

/** Personal operations are only permitted on the actor's own connection. */
export function decidePersonal(
  actor: PolicyActor,
  operation: GitHubPersonalOperation,
): PolicyDecision {
  if (actor.status !== "active") {
    return { allowed: false, reason: `identity is ${actor.status}` };
  }
  // Every personal operation is self-scoped; the caller resolves the row by
  // actor.id. Ownership itself is enforced by the repository query, not here.
  const allowed: GitHubPersonalOperation[] = [
    "personal.connection.read",
    "personal.connection.use",
    "personal.connection.revoke",
    "personal.repository.write",
  ];
  if (!allowed.includes(operation)) {
    return { allowed: false, reason: `unknown personal operation: ${operation}` };
  }
  return { allowed: true, reason: "ok" };
}

export function decideOrganization(
  actor: PolicyActor,
  membership: OrgMembership | null | undefined,
  operation: GitHubOrgOperation,
): PolicyDecision {
  if (actor.status !== "active") {
    return { allowed: false, reason: `identity is ${actor.status}` };
  }
  if (!membership) {
    return { allowed: false, reason: "not a member of this organization" };
  }
  if (membership.userId !== actor.id) {
    return { allowed: false, reason: "membership does not belong to actor" };
  }
  if (membership.status !== "ACTIVE") {
    return { allowed: false, reason: `membership is ${membership.status}` };
  }
  const perms = ORG_ROLE_PERMS[membership.role];
  if (!perms) {
    return { allowed: false, reason: `unknown organization role: ${membership.role}` };
  }
  if (!perms.includes(operation)) {
    return { allowed: false, reason: `role ${membership.role} cannot ${operation}` };
  }
  return { allowed: true, reason: "ok" };
}