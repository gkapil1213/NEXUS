// src/core/github/github-oauth-service.ts
//
// Phase 314: GitHub OAuth authorization-code flow (state + PKCE lifecycle).
//
// The OAuth client registration (client id/secret/callback) is NOT configured
// in this repository. This service implements the full durable state
// lifecycle and the callback validation; the code->token exchange step fails
// closed with GITHUB_OAUTH_EXCHANGE_UNCONFIGURED until NEXUS_GITHUB_OAUTH_CLIENT_ID
// and NEXUS_GITHUB_OAUTH_CLIENT_SECRET are provisioned. No fake success.
//
// State discipline (brief 8):
//   - state = random 32 bytes hex; only sha256(state) is persisted
//   - state row bound to the initiating actor + connection kind + redirect_uri
//   - expires_at TTL; consumed_at single-use CAS
//   - PKCE code_verifier encrypted via GitHubCredentialEncryptionProvider
//   - callback validates state exists, not consumed, not expired, actor matches
//
// user_id has no FK (users is outside the migration runner).

import { createHash, randomBytes } from "node:crypto";
import type { NexusEngine } from "../db";
import {
  GitHubCredentialEncryptionProvider,
  type GitHubCredentialBinding,
} from "./github-credential-encryption";

export interface OAuthActor {
  id: string;
  status: "active" | "suspended" | "disabled";
  email?: string;
}

export interface OAuthStartResult {
  /** Raw state value for the browser redirect only — never persisted. */
  state: string;
  /** Present only when OAuth client id is configured. */
  authorizeUrl: string | null;
  blockedReason?: string;
}

export interface OAuthCallbackResult {
  ok: boolean;
  reason?: string;
  /** Only present when exchange is configured and succeeded. */
  accessToken?: string;
  scopes?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const OAUTH_AUTHORIZE = "https://github.com/login/oauth/authorize";
const OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";

function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export class GitHubOAuthService {
  constructor(
    private readonly engine: NexusEngine,
    private readonly enc: GitHubCredentialEncryptionProvider,
    private readonly opts: {
      clientId?: string;
      clientSecret?: string;
      redirectUri: string;
      fetchImpl?: typeof fetch;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /**
   * Begin an OAuth flow. Persists only the state hash + encrypted PKCE verifier.
   * Returns the raw state for the redirect. Returns blockedReason when the
   * OAuth client is not configured (authorizeUrl null).
   */
  async start(actor: OAuthActor): Promise<OAuthStartResult> {
    if (actor.status !== "active") {
      return { state: "", authorizeUrl: null, blockedReason: `identity is ${actor.status}` };
    }
    const now = this.now();
    const rawState = randomBytes(32).toString("hex");
    const stateHash = sha256Hex(rawState);
    const codeVerifier = base64Url(randomBytes(32)); // PKCE
    const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());

    const binding: GitHubCredentialBinding = {
      credentialId: stateHash,
      ownerId: actor.id,
      connectionType: "PERSONAL_USER", // state record bound to initiating actor
      organizationId: null,
    };
    const encVerifier = this.enc.encrypt(codeVerifier, binding);

    this.engine.prepare(
      `INSERT INTO github_oauth_states
        (state_hash, user_id, connection_kind, pkce_code_verifier_encrypted,
         encryption_version, encryption_kid, redirect_uri, requested_scopes,
         created_at, expires_at, consumed_at)
       VALUES (?, ?, 'PERSONAL_OAUTH', ?, 1, ?, ?, ?, ?, ?, NULL)`
    ).run(
      stateHash, actor.id, encVerifier, this.enc.currentKid(), this.opts.redirectUri,
      "repo read:user", now, now + STATE_TTL_MS,
    );

    if (!this.opts.clientId) {
      return { state: rawState, authorizeUrl: null, blockedReason: "GITHUB_OAUTH_CLIENT_NOT_CONFIGURED" };
    }
    const params = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: this.opts.redirectUri,
      scope: "repo read:user",
      state: rawState,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return { state: rawState, authorizeUrl: `${OAUTH_AUTHORIZE}?${params.toString()}` };
  }

  /**
   * Validate a callback. Consumes the state (single-use CAS) before exchange.
   * The code->token exchange requires client id/secret; absent -> blocked.
   */
  async handleCallback(input: {
    rawState: string;
    code: string;
    actor: OAuthActor;
  }): Promise<OAuthCallbackResult> {
    const now = this.now();
    const stateHash = sha256Hex(input.rawState);
    const row = this.engine.prepare(
      `SELECT state_hash, user_id, connection_kind, pkce_code_verifier_encrypted,
              encryption_kid, redirect_uri, requested_scopes, created_at, expires_at, consumed_at
         FROM github_oauth_states WHERE state_hash = ?`
    ).get(stateHash) as any;

    if (!row) return { ok: false, reason: "STATE_NOT_FOUND" };
    if (row.user_id !== input.actor.id) return { ok: false, reason: "STATE_ACTOR_MISMATCH" };
    if (row.consumed_at !== null) return { ok: false, reason: "STATE_ALREADY_CONSUMED" };
    if (Number(row.expires_at) <= now) return { ok: false, reason: "STATE_EXPIRED" };

    // Single-use CAS consume.
    const cas = this.engine.prepare(
      `UPDATE github_oauth_states SET consumed_at = ?
        WHERE state_hash = ? AND consumed_at IS NULL AND expires_at > ?`
    ).run(now, stateHash, now);
    if (cas.changes !== 1) return { ok: false, reason: "STATE_CAS_FAILED" };

    if (!this.opts.clientId || !this.opts.clientSecret) {
      return { ok: false, reason: "GITHUB_OAUTH_EXCHANGE_UNCONFIGURED" };
    }

    // Decrypt PKCE verifier.
    const binding: GitHubCredentialBinding = {
      credentialId: stateHash,
      ownerId: input.actor.id,
      connectionType: "PERSONAL_USER",
      organizationId: null,
    };
    const verifier = this.enc.decrypt(row.pkce_code_verifier_encrypted, binding).toString("utf8");

    // Real exchange (only reachable when configured).
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const res = await fetchImpl(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
        code: input.code,
        redirect_uri: this.opts.redirectUri,
        code_verifier: verifier,
      }),
    });
    if (!res.ok) return { ok: false, reason: `EXCHANGE_HTTP_${res.status}` };
    const j = (await res.json()) as { access_token?: string; scope?: string; error?: string };
    if (!j.access_token) return { ok: false, reason: j.error ?? "EXCHANGE_NO_TOKEN" };
    return { ok: true, accessToken: j.access_token, scopes: j.scope ?? "" };
  }
}