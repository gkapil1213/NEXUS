// src/core/github/github-credential-resolver.ts
//
// Phase 314: central credential resolver.
//
// Every GitHub operation resolves an explicit credential context. The resolver
// enforces:
//   - actor.status === "active"
//   - personal: the actor's own active connection (repository query by actor.id)
//   - organization: ACTIVE membership + role permits the operation
//   - service identity (background): explicit organizationId + name, no
//     fallback to a personal PAT
//
// Returns either a ResolvedCredentialHandle or a structured { blocked } result.
// Policy denials are NOT exceptions — they are returned so callers can audit.

import type { NexusEngine } from "../db";
import {
  GitHubCredentialRepository,
  type ResolvedCredentialHandle,
} from "./github-credential-repository";
import {
  decideOrganization,
  decidePersonal,
  type GitHubOrgOperation,
  type GitHubPersonalOperation,
  type OrgMembership,
  type OrganizationRole,
  type PolicyActor,
} from "./github-authorization-policy";

export type ResolveOutcome =
  | { blocked: false; handle: ResolvedCredentialHandle; context: ResolveContext }
  | { blocked: true; reason: string };

export type ResolveContext =
  | { type: "PERSONAL_USER"; actorId: string }
  | { type: "ORGANIZATION_INSTALLATION"; actorId: string; organizationId: string }
  | { type: "SERVICE_IDENTITY"; actorId: string | null; organizationId: string; name: string };

function readMembership(
  engine: NexusEngine,
  orgId: string,
  userId: string,
): OrgMembership | null {
  const row = engine.prepare(
    `SELECT org_id, user_id, role, status
       FROM organization_memberships
      WHERE org_id = ? AND user_id = ?`
  ).get(orgId, userId) as any;
  if (!row) return null;
  return {
    orgId: row.org_id,
    userId: row.user_id,
    role: row.role as OrganizationRole,
    status: row.status,
  };
}

export class GitHubCredentialResolver {
  constructor(
    private readonly engine: NexusEngine,
    private readonly repo: GitHubCredentialRepository,
  ) {}

  resolvePersonal(
    actor: PolicyActor,
    operation: GitHubPersonalOperation,
    now: number = Date.now(),
  ): ResolveOutcome {
    const decision = decidePersonal(actor, operation);
    if (!decision.allowed) return { blocked: true, reason: decision.reason };

    const handle = this.repo.resolvePersonalCredential(actor.id, now);
    if (!handle) return { blocked: true, reason: "no active personal connection" };
    return {
      blocked: false,
      handle,
      context: { type: "PERSONAL_USER", actorId: actor.id },
    };
  }

  resolveOrganization(
    actor: PolicyActor,
    organizationId: string,
    operation: GitHubOrgOperation,
  ): ResolveOutcome {
    const membership = readMembership(this.engine, organizationId, actor.id);
    const decision = decideOrganization(actor, membership, operation);
    if (!decision.allowed) return { blocked: true, reason: decision.reason };

    const handle = this.repo.resolveInstallationPrivateKey(organizationId);
    if (!handle) return { blocked: true, reason: "no active organization installation" };
    return {
      blocked: false,
      handle,
      context: { type: "ORGANIZATION_INSTALLATION", actorId: actor.id, organizationId },
    };
  }

  /**
   * Background/service resolution. Requires an explicit organizationId + name
   * and the service identity must exist with kind DEDICATED_TOKEN. There is no
   * fallback to any personal credential and no fallback to an INSTALLATION
   * private key via this path — callers that want the installation credential
   * must use resolveOrganization with an authorized actor context.
   */
  resolveServiceIdentity(
    organizationId: string,
    name: string,
  ): ResolveOutcome {
    const handle = this.repo.resolveServiceIdentityCredential(organizationId, name);
    if (!handle) {
      return { blocked: true, reason: "no active DEDICATED_TOKEN service identity" };
    }
    return {
      blocked: false,
      handle,
      context: { type: "SERVICE_IDENTITY", actorId: null, organizationId, name },
    };
  }
}