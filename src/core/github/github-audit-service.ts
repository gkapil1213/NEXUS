// src/core/github/github-audit-service.ts
//
// Phase 314: authoritative server-side audit for the GitHub integration domain.
//
// Wraps the existing AuditService.record(). Every event carries the NEXUS actor
// (id/email), the GitHub identity (login/id), credential identity type,
// repository identity, operation, result, provider status, correlation/request
// id, and timestamp.
//
// NEVER records: raw PAT, OAuth access/refresh token, GitHub App private key,
// installation access token, encryption key, authorization code, or sensitive
// callback query params. Metadata is additionally redacted by AuditService.

import type { AuditService } from "../audit";
import type { AuditResult } from "../types";
import { NexusError } from "../../core/errors";

export interface GitHubAuditActor {
  id: string;
  email?: string;
  role?: string;
}

export interface GitHubAuditBase {
  actor: GitHubAuditActor;
  requestId?: string;
  /** Never a raw token. e.g. "PERSONAL_USER" | "ORGANIZATION_INSTALLATION" | "SERVICE_IDENTITY" */
  credentialIdentityType?: string;
  organizationId?: string | null;
  githubLogin?: string | null;
  githubUserId?: number | null;
  repository?: { owner: string; name: string } | null;
}

export class GitHubAuditService {
  constructor(private readonly audit: AuditService) {}

  private async record(
    base: GitHubAuditBase,
    action: string,
    resourceType: string,
    resourceId: string,
    result: AuditResult,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    // Redaction discipline: only whitelisted, non-secret fields go in metadata.
    const metadata: Record<string, unknown> = {
      ...(extra ?? {}),
      actorId: base.actor.id,
      actorRole: base.actor.role ?? null,
      requestId: base.requestId ?? null,
      credentialIdentityType: base.credentialIdentityType ?? null,
      organizationId: base.organizationId ?? null,
      githubLogin: base.githubLogin ?? null,
      githubUserId: base.githubUserId ?? null,
      repository: base.repository ?? null,
    };
    await this.audit.record({
      actor: base.actor.email ?? base.actor.id,
      action,
      resource_type: resourceType,
      resource_id: resourceId,
      result,
      metadata,
    });
  }

  /* --------------------------- connection lifecycle --------------------------- */

  async recordConnectionCreated(base: GitHubAuditBase, credentialId: string): Promise<void> {
    await this.record(base, "github.connection.created", "github_connection", credentialId, "allow");
  }
  async recordConnectionVerified(base: GitHubAuditBase, credentialId: string): Promise<void> {
    await this.record(base, "github.connection.verified", "github_connection", credentialId, "allow");
  }
  async recordConnectionRevoked(base: GitHubAuditBase, credentialId: string): Promise<void> {
    await this.record(base, "github.connection.revoked", "github_connection", credentialId, "allow");
  }

  /* ------------------------------ authorization ------------------------------ */

  async recordAuthorizationGranted(
    base: GitHubAuditBase,
    operation: string,
    permission: string,
  ): Promise<void> {
    await this.record(
      base,
      "github.authorization.granted",
      "github_authorization",
      operation,
      "allow",
      { permission },
    );
  }
  async recordAuthorizationDenied(
    base: GitHubAuditBase,
    operation: string,
    reason: string,
  ): Promise<void> {
    await this.record(
      base,
      "github.authorization.denied",
      "github_authorization",
      operation,
      "deny",
      { reason },
    );
  }

  /* -------------------------------- repository ------------------------------- */

  async recordRepositoryRead(
    base: GitHubAuditBase,
    repository: { owner: string; name: string } | null,
    operation: string,
  ): Promise<void> {
    const id = repository ? `${repository.owner}/${repository.name}` : "unknown";
    await this.record(
      { ...base, repository },
      "github.repository.read",
      "github_repository",
      id,
      "allow",
      { operation },
    );
  }

  /* ---------------------------------- push ----------------------------------- */

  async recordFilePushStarted(
    base: GitHubAuditBase,
    repository: { owner: string; name: string },
    path: string,
    branch: string,
  ): Promise<void> {
    await this.record(
      { ...base, repository },
      "github.file.push.started",
      "github_file",
      path,
      "allow",
      { branch },
    );
  }
  async recordFilePushSucceeded(
    base: GitHubAuditBase,
    repository: { owner: string; name: string },
    path: string,
    branch: string,
    commitSha: string | null,
  ): Promise<void> {
    await this.record(
      { ...base, repository },
      "github.file.push.succeeded",
      "github_file",
      path,
      "allow",
      { branch, commitSha },
    );
  }
    async recordFilePushFailed(
    base: GitHubAuditBase,
    repository: { owner: string; name: string },
    path: string,
    branch: string,
    providerStatus: number | null,
    reason: string,
    diagnostics?: {
      providerMethod?: string;
      providerOperation?: string;
    },
  ): Promise<void> {
    await this.record(
      { ...base, repository },
      "github.file.push.failed",
      "github_file",
      path,
      "deny",
      {
        branch,
        providerStatus,
        reason,
        providerMethod: diagnostics?.providerMethod ?? null,
        providerOperation: diagnostics?.providerOperation ?? null,
      },
    );
  }

  async recordPullRequestCreated(
    base: GitHubAuditBase,
    repository: { owner: string; name: string },
    prNumber: number | null,
    head: string,
    baseBranch: string,
  ): Promise<void> {
    await this.record(
      { ...base, repository },
      "github.pull_request.created",
      "github_pull_request",
      String(prNumber ?? "unknown"),
      "allow",
      { head, base: baseBranch },
    );
  }

  /* --------------------------- service identity usage ------------------------ */

  async recordServiceIdentityUsed(base: GitHubAuditBase, serviceIdentityId: string): Promise<void> {
    await this.record(base, "github.service_identity.used", "github_service_identity", serviceIdentityId, "allow");
  }
}
