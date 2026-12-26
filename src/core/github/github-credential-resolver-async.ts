// src/core/github/github-credential-resolver-async.ts
//
// Phase 315B: PostgreSQL-backed asynchronous GitHub credential resolver.
//
// Authorization decisions are shared with the synchronous resolver.
// Membership and credential reads use the asynchronous repository exclusively.
// Service identities never fall back to personal or installation credentials.

import type { AsyncNexusEngine } from "../db";
import type {
  ResolvedCredentialHandle,
} from "./github-credential-repository";
import type {
  GitHubCredentialRepositoryAsync,
} from "./github-credential-repository-async";
import {
  decideOrganization,
  decidePersonal,
  type GitHubOrgOperation,
  type GitHubPersonalOperation,
  type OrgMembership,
  type OrganizationRole,
  type PolicyActor,
} from "./github-authorization-policy";

export type AsyncResolveOutcome =
  | {
      blocked: false;
      handle: ResolvedCredentialHandle;
      context: AsyncResolveContext;
    }
  | {
      blocked: true;
      reason: string;
    };

export type AsyncResolveContext =
  | { type: "PERSONAL_USER"; actorId: string }
  | {
      type: "ORGANIZATION_INSTALLATION";
      actorId: string;
      organizationId: string;
    }
  | {
      type: "SERVICE_IDENTITY";
      actorId: string | null;
      organizationId: string;
      name: string;
    };

async function readMembership(
  engine: AsyncNexusEngine,
  orgId: string,
  userId: string,
): Promise<OrgMembership | null> {
  const row = await engine.prepareAsync(
    `SELECT org_id, user_id, role, status
       FROM organization_memberships
      WHERE org_id = ? AND user_id = ?`
  ).get<any>(orgId, userId);

  if (!row) return null;

  return {
    orgId: row.org_id,
    userId: row.user_id,
    role: row.role as OrganizationRole,
    status: row.status,
  };
}

export class GitHubCredentialResolverAsync {
  constructor(
    private readonly engine: AsyncNexusEngine,
    private readonly repo: GitHubCredentialRepositoryAsync,
  ) {}

  async resolvePersonal(
    actor: PolicyActor,
    operation: GitHubPersonalOperation,
    now: number = Date.now(),
  ): Promise<AsyncResolveOutcome> {
    const decision = decidePersonal(actor, operation);

    if (!decision.allowed) {
      return { blocked: true, reason: decision.reason };
    }

    const handle = await this.repo.resolvePersonalCredential(actor.id, now);

    if (!handle) {
      return {
        blocked: true,
        reason: "no active personal connection",
      };
    }

    return {
      blocked: false,
      handle,
      context: {
        type: "PERSONAL_USER",
        actorId: actor.id,
      },
    };
  }

  async resolveOrganization(
    actor: PolicyActor,
    organizationId: string,
    operation: GitHubOrgOperation,
  ): Promise<AsyncResolveOutcome> {
    const membership = await readMembership(
      this.engine,
      organizationId,
      actor.id,
    );

    const decision = decideOrganization(actor, membership, operation);

    if (!decision.allowed) {
      return { blocked: true, reason: decision.reason };
    }

    const handle =
      await this.repo.resolveInstallationPrivateKey(organizationId);

    if (!handle) {
      return {
        blocked: true,
        reason: "no active organization installation",
      };
    }

    return {
      blocked: false,
      handle,
      context: {
        type: "ORGANIZATION_INSTALLATION",
        actorId: actor.id,
        organizationId,
      },
    };
  }

  /**
   * Background/service resolution requires an explicit organization and name.
   * Only DEDICATED_TOKEN identities are accepted by the repository.
   * There is deliberately no credential fallback.
   */
  async resolveServiceIdentity(
    organizationId: string,
    name: string,
  ): Promise<AsyncResolveOutcome> {
    const handle =
      await this.repo.resolveServiceIdentityCredential(
        organizationId,
        name,
      );

    if (!handle) {
      return {
        blocked: true,
        reason: "no active DEDICATED_TOKEN service identity",
      };
    }

    return {
      blocked: false,
      handle,
      context: {
        type: "SERVICE_IDENTITY",
        actorId: null,
        organizationId,
        name,
      },
    };
  }
}