// src/core/github/github-credential-repository.ts
//
// Phase 314: durable repository for GitHub credentials over the three
// Phase 314 tables:
//   - personal_github_connections      (PERSONAL_USER)
//   - organization_github_installations (ORGANIZATION_INSTALLATION)
//   - github_service_identities         (SERVICE_IDENTITY)
//
// Takes a NexusEngine (sync prepare). Matches the codebase convention used by
// worker-*.ts and recovery-store.ts. SQL is portable to Postgres; an async
// twin can wrap the same statements later.
//
// Invariants:
//   - encrypt on write (AAD bound to the row's own identity)
//   - metadata views never expose encrypted_credential / encrypted_private_key
//   - resolve* returns a handle with private material + dispose()
//   - owner/org-scoped queries on every read/write
//   - no plaintext fallback on decrypt failure (error propagates)

import type { NexusEngine } from "../db";
import {
  GitHubCredentialEncryptionProvider,
  type GitHubCredentialBinding,
} from "./github-credential-encryption";

export type CredentialConnectionType =
  | "PERSONAL_USER"
  | "ORGANIZATION_INSTALLATION"
  | "SERVICE_IDENTITY";

export interface PersonalConnectionMetadata {
  id: string;
  userId: string;
  provider: string;
  githubUserId: number;
  githubLogin: string;
  scopes: string;
  status: "ACTIVE" | "REVOKED" | "EXPIRED";
  encryptionVersion: number;
  encryptionKid: string;
  createdAt: number;
  updatedAt: number;
  verifiedAt: number | null;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface InstallationMetadata {
  id: string;
  organizationId: string;
  githubInstallationId: number;
  githubAccountId: number;
  githubAccountLogin: string;
  installationPermissions: string;
  repositorySelection: "ALL" | "SELECTED";
  selectedRepositories: string | null;
  status: "ACTIVE" | "SUSPENDED" | "REMOVED";
  encryptionVersion: number;
  encryptionKid: string;
  createdAt: number;
  updatedAt: number;
  verifiedAt: number | null;
  revokedAt: number | null;
}

export interface ServiceIdentityMetadata {
  id: string;
  organizationId: string;
  name: string;
  serviceIdentityKind: "INSTALLATION" | "DEDICATED_TOKEN";
  githubInstallationRef: string | null;
  scopes: string | null;
  repositoryScope: string | null;
  status: "ACTIVE" | "REVOKED";
  encryptionVersion: number | null;
  encryptionKid: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  verifiedAt: number | null;
  lastUsedAt: number | null;
  revokedBy: string | null;
  revokedAt: number | null;
}

export interface ResolvedCredentialHandle {
  readonly connectionType: CredentialConnectionType;
  readonly credentialId: string;
  readonly ownerId: string;
  readonly organizationId: string | null;
  readonly kid: string;
  revealMaterial(): Buffer;
  dispose(): void;
}

class Handle implements ResolvedCredentialHandle {
  private material: Buffer | null;
  constructor(
    public readonly connectionType: CredentialConnectionType,
    public readonly credentialId: string,
    public readonly ownerId: string,
    public readonly organizationId: string | null,
    public readonly kid: string,
    material: Buffer,
  ) {
    this.material = material;
  }
  revealMaterial(): Buffer {
    if (!this.material) throw new Error("GITHUB_CREDENTIAL_HANDLE_DISPOSED");
    return this.material;
  }
  dispose(): void {
    if (this.material) {
      this.material.fill(0);
      this.material = null;
    }
  }
}

function asNumber(v: unknown): number { return typeof v === "number" ? v : Number(v); }
function nullableNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export class GitHubCredentialRepository {
  private readonly db: {
    get: (sql: string, params?: unknown[]) => any;
    all: (sql: string, params?: unknown[]) => any[];
    run: (sql: string, params?: unknown[]) => { changes: number };
  };

  constructor(
    private readonly engine: NexusEngine,
    private readonly enc: GitHubCredentialEncryptionProvider,
  ) {
    this.db = {
      get: (sql, params) => this.engine.prepare(sql).get(...(params ?? [])) as any,
      all: (sql, params) => this.engine.prepare(sql).all(...(params ?? [])) as any[],
      run: (sql, params) => this.engine.prepare(sql).run(...(params ?? [])) as { changes: number },
    };
  }

  /* ----------------------------- personal ----------------------------- */

  createPersonalConnection(input: {
    id: string;
    userId: string;
    githubUserId: number;
    githubLogin: string;
    rawToken: string;
    scopes: string;
    kid: string;
    now: number;
  }): PersonalConnectionMetadata {
    const binding: GitHubCredentialBinding = {
      credentialId: input.id,
      ownerId: input.userId,
      connectionType: "PERSONAL_USER",
      organizationId: null,
    };
    const envelope = this.enc.encrypt(input.rawToken, binding);
    const r = this.db.run(
      `INSERT INTO personal_github_connections
        (id, user_id, provider, github_user_id, github_login, encrypted_credential,
         encryption_version, encryption_kid, scopes, status, created_at, updated_at)
       VALUES (?, ?, 'GITHUB', ?, ?, ?, 1, ?, ?, 'ACTIVE', ?, ?)`,
      [input.id, input.userId, input.githubUserId, input.githubLogin, envelope,
       this.enc.currentKid(), input.scopes, input.now, input.now],
    );
    if (r.changes !== 1) throw new Error("GITHUB_PERSONAL_CONNECTION_INSERT_FAILED");
    const row = this.db.get(
      `SELECT id,user_id,provider,github_user_id,github_login,scopes,status,
              encryption_version,encryption_kid,created_at,updated_at,
              verified_at,last_used_at,expires_at,revoked_at
         FROM personal_github_connections WHERE id = ?`,
      [input.id],
    );
    return this.mapPersonal(row);
  }

  getActivePersonalConnection(userId: string): PersonalConnectionMetadata | null {
    const row = this.db.get(
      `SELECT id,user_id,provider,github_user_id,github_login,scopes,status,
              encryption_version,encryption_kid,created_at,updated_at,
              verified_at,last_used_at,expires_at,revoked_at
         FROM personal_github_connections
        WHERE user_id = ? AND status = 'ACTIVE'`,
      [userId],
    );
    return row ? this.mapPersonal(row) : null;
  }

  /**
   * Resolves the active personal credential for a user. Returns null if no
   * active row, if the row is revoked, or if expires_at <= now. On expiry the
   * row is transitioned to EXPIRED and null is returned.
   */
  resolvePersonalCredential(userId: string, now: number = Date.now()): ResolvedCredentialHandle | null {
    const row = this.db.get(
      `SELECT id,user_id,encrypted_credential,encryption_kid,status,expires_at
         FROM personal_github_connections
        WHERE user_id = ? AND status = 'ACTIVE'`,
      [userId],
    );
    if (!row) return null;
    const exp = nullableNumber(row.expires_at);
    if (exp !== null && exp <= now) {
      this.db.run(
        `UPDATE personal_github_connections
            SET status = 'EXPIRED', updated_at = ?
          WHERE id = ? AND status = 'ACTIVE'`,
        [now, row.id],
      );
      return null;
    }
    const binding: GitHubCredentialBinding = {
      credentialId: row.id,
      ownerId: row.user_id,
      connectionType: "PERSONAL_USER",
      organizationId: null,
    };
    const material = this.enc.decrypt(row.encrypted_credential, binding);
    return new Handle("PERSONAL_USER", row.id, row.user_id, null, row.encryption_kid, material);
  }

  revokePersonalConnection(userId: string, now: number): boolean {
    const r = this.db.run(
      `UPDATE personal_github_connections
          SET status = 'REVOKED', revoked_at = ?, updated_at = ?
        WHERE user_id = ? AND status = 'ACTIVE'`,
      [now, now, userId],
    );
    return r.changes === 1;
  }

  touchPersonalConnectionLastUsed(userId: string, now: number): void {
    this.db.run(
      `UPDATE personal_github_connections
          SET last_used_at = ?, updated_at = ?
        WHERE user_id = ? AND status = 'ACTIVE'`,
      [now, now, userId],
    );
  }

  private mapPersonal(row: any): PersonalConnectionMetadata {
    return {
      id: row.id,
      userId: row.user_id,
      provider: row.provider,
      githubUserId: asNumber(row.github_user_id),
      githubLogin: row.github_login,
      scopes: row.scopes,
      status: row.status,
      encryptionVersion: asNumber(row.encryption_version),
      encryptionKid: row.encryption_kid,
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
      verifiedAt: nullableNumber(row.verified_at),
      lastUsedAt: nullableNumber(row.last_used_at),
      expiresAt: nullableNumber(row.expires_at),
      revokedAt: nullableNumber(row.revoked_at),
    };
  }

  /* --------------------------- installation --------------------------- */

  createInstallation(input: {
    id: string;
    organizationId: string;
    githubInstallationId: number;
    githubAccountId: number;
    githubAccountLogin: string;
    rawPrivateKey: string;
    installationPermissions: string;
    repositorySelection: "ALL" | "SELECTED";
    selectedRepositories: string | null;
    kid: string;
    now: number;
  }): InstallationMetadata {
    const binding: GitHubCredentialBinding = {
      credentialId: input.id,
      ownerId: input.organizationId,
      connectionType: "ORGANIZATION_INSTALLATION",
      organizationId: input.organizationId,
    };
    const envelope = this.enc.encrypt(input.rawPrivateKey, binding);
    const r = this.db.run(
      `INSERT INTO organization_github_installations
        (id, organization_id, github_installation_id, github_account_id, github_account_login,
         encrypted_private_key, encryption_version, encryption_kid,
         installation_permissions, repository_selection, selected_repositories,
         status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      [input.id, input.organizationId, input.githubInstallationId, input.githubAccountId,
       input.githubAccountLogin, envelope, this.enc.currentKid(), input.installationPermissions,
       input.repositorySelection, input.selectedRepositories, input.now, input.now],
    );
    if (r.changes !== 1) throw new Error("GITHUB_INSTALLATION_INSERT_FAILED");
    const row = this.db.get(
      `SELECT id,organization_id,github_installation_id,github_account_id,github_account_login,
              installation_permissions,repository_selection,selected_repositories,status,
              encryption_version,encryption_kid,created_at,updated_at,verified_at,revoked_at
         FROM organization_github_installations WHERE id = ?`,
      [input.id],
    );
    return this.mapInstallation(row);
  }

  getActiveInstallation(organizationId: string): InstallationMetadata | null {
    const row = this.db.get(
      `SELECT id,organization_id,github_installation_id,github_account_id,github_account_login,
              installation_permissions,repository_selection,selected_repositories,status,
              encryption_version,encryption_kid,created_at,updated_at,verified_at,revoked_at
         FROM organization_github_installations
        WHERE organization_id = ? AND status = 'ACTIVE'`,
      [organizationId],
    );
    return row ? this.mapInstallation(row) : null;
  }

  resolveInstallationPrivateKey(organizationId: string): ResolvedCredentialHandle | null {
    const row = this.db.get(
      `SELECT id,organization_id,encrypted_private_key,encryption_kid,status
         FROM organization_github_installations
        WHERE organization_id = ? AND status = 'ACTIVE'`,
      [organizationId],
    );
    if (!row) return null;
    const binding: GitHubCredentialBinding = {
      credentialId: row.id,
      ownerId: row.organization_id,
      connectionType: "ORGANIZATION_INSTALLATION",
      organizationId: row.organization_id,
    };
    const material = this.enc.decrypt(row.encrypted_private_key, binding);
    return new Handle("ORGANIZATION_INSTALLATION", row.id, row.organization_id,
      row.organization_id, row.encryption_kid, material);
  }

  revokeInstallation(organizationId: string, now: number): boolean {
    const r = this.db.run(
      `UPDATE organization_github_installations
          SET status = 'REMOVED', revoked_at = ?, updated_at = ?
        WHERE organization_id = ? AND status = 'ACTIVE'`,
      [now, now, organizationId],
    );
    return r.changes === 1;
  }

  private mapInstallation(row: any): InstallationMetadata {
    return {
      id: row.id,
      organizationId: row.organization_id,
      githubInstallationId: asNumber(row.github_installation_id),
      githubAccountId: asNumber(row.github_account_id),
      githubAccountLogin: row.github_account_login,
      installationPermissions: row.installation_permissions,
      repositorySelection: row.repository_selection,
      selectedRepositories: row.selected_repositories ?? null,
      status: row.status,
      encryptionVersion: asNumber(row.encryption_version),
      encryptionKid: row.encryption_kid,
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
      verifiedAt: nullableNumber(row.verified_at),
      revokedAt: nullableNumber(row.revoked_at),
    };
  }

  /* ------------------------- service identity ------------------------- */

  createServiceIdentity(input: {
    id: string;
    organizationId: string;
    name: string;
    kind: "INSTALLATION" | "DEDICATED_TOKEN";
    githubInstallationRef?: string | null;
    rawDedicatedToken?: string | null;
    scopes?: string | null;
    repositoryScope?: string | null;
    kid?: string | null;
    createdBy: string;
    now: number;
  }): ServiceIdentityMetadata {
    let encrypted: string | null = null;
    let encVersion: number | null = null;
    let encKid: string | null = null;

    if (input.kind === "DEDICATED_TOKEN") {
      if (!input.rawDedicatedToken) throw new Error("GITHUB_SERVICE_IDENTITY_TOKEN_REQUIRED");
      if (!input.kid) throw new Error("GITHUB_SERVICE_IDENTITY_KID_REQUIRED");
      const binding: GitHubCredentialBinding = {
        credentialId: input.id,
        ownerId: input.organizationId,
        connectionType: "SERVICE_IDENTITY",
        organizationId: input.organizationId,
      };
      encrypted = this.enc.encrypt(input.rawDedicatedToken, binding);
      encVersion = 1;
      encKid = this.enc.currentKid();
    } else {
      if (!input.githubInstallationRef) throw new Error("GITHUB_SERVICE_IDENTITY_INSTALLATION_REF_REQUIRED");
    }

    const r = this.db.run(
      `INSERT INTO github_service_identities
        (id, organization_id, name, service_identity_kind, github_installation_ref,
         encrypted_credential, encryption_version, encryption_kid, scopes, repository_scope,
         status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
      [input.id, input.organizationId, input.name, input.kind,
       input.githubInstallationRef ?? null, encrypted, encVersion, encKid,
       input.scopes ?? null, input.repositoryScope ?? null,
       input.createdBy, input.now, input.now],
    );
    if (r.changes !== 1) throw new Error("GITHUB_SERVICE_IDENTITY_INSERT_FAILED");
    const row = this.db.get(
      `SELECT id,organization_id,name,service_identity_kind,github_installation_ref,
              scopes,repository_scope,status,encryption_version,encryption_kid,
              created_by,created_at,updated_at,verified_at,last_used_at,revoked_by,revoked_at
         FROM github_service_identities WHERE id = ?`,
      [input.id],
    );
    return this.mapServiceIdentity(row);
  }

  getActiveServiceIdentity(organizationId: string, name: string): ServiceIdentityMetadata | null {
    const row = this.db.get(
      `SELECT id,organization_id,name,service_identity_kind,github_installation_ref,
              scopes,repository_scope,status,encryption_version,encryption_kid,
              created_by,created_at,updated_at,verified_at,last_used_at,revoked_by,revoked_at
         FROM github_service_identities
        WHERE organization_id = ? AND name = ? AND status = 'ACTIVE'`,
      [organizationId, name],
    );
    return row ? this.mapServiceIdentity(row) : null;
  }

  /**
   * Resolves a DEDICATED_TOKEN service identity credential. Returns null for
   * INSTALLATION kind â€” the caller must use resolveInstallationPrivateKey
   * instead (no implicit fallback between credential kinds).
   */
  resolveServiceIdentityCredential(organizationId: string, name: string): ResolvedCredentialHandle | null {
    const row = this.db.get(
      `SELECT id,organization_id,service_identity_kind,encrypted_credential,
              encryption_kid,status
         FROM github_service_identities
        WHERE organization_id = ? AND name = ? AND status = 'ACTIVE'`,
      [organizationId, name],
    );
    if (!row) return null;
    if (row.service_identity_kind !== "DEDICATED_TOKEN") return null;
    const binding: GitHubCredentialBinding = {
      credentialId: row.id,
      ownerId: row.organization_id,
      connectionType: "SERVICE_IDENTITY",
      organizationId: row.organization_id,
    };
    const material = this.enc.decrypt(row.encrypted_credential, binding);
    return new Handle("SERVICE_IDENTITY", row.id, row.organization_id,
      row.organization_id, row.encryption_kid, material);
  }

  revokeServiceIdentity(organizationId: string, name: string, revokedBy: string, now: number): boolean {
    const r = this.db.run(
      `UPDATE github_service_identities
          SET status = 'REVOKED', revoked_by = ?, revoked_at = ?, updated_at = ?
        WHERE organization_id = ? AND name = ? AND status = 'ACTIVE'`,
      [revokedBy, now, now, organizationId, name],
    );
    return r.changes === 1;
  }

  private mapServiceIdentity(row: any): ServiceIdentityMetadata {
    return {
      id: row.id,
      organizationId: row.organization_id,
      name: row.name,
      serviceIdentityKind: row.service_identity_kind,
      githubInstallationRef: row.github_installation_ref ?? null,
      scopes: row.scopes ?? null,
      repositoryScope: row.repository_scope ?? null,
      status: row.status,
      encryptionVersion: nullableNumber(row.encryption_version),
      encryptionKid: row.encryption_kid ?? null,
      createdBy: row.created_by,
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
      verifiedAt: nullableNumber(row.verified_at),
      lastUsedAt: nullableNumber(row.last_used_at),
      revokedBy: row.revoked_by ?? null,
      revokedAt: nullableNumber(row.revoked_at),
    };
  }
}