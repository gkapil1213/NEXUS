// src/core/github/github-credential-encryption.ts
//
// Phase 314: AES-256-GCM encryption provider for GitHub credentials.
//
// Mirrors the key-loading + rotation conventions of
// envelope-hmac-key-provider.ts, but this is ENCRYPTION, not HMAC integrity.
// Do not reuse the HMAC key or provider.
//
// Key material: NEXUS_GITHUB_CREDENTIALS_KEY (exactly 64 hex chars = 32 bytes).
// Rotation: NEXUS_GITHUB_CREDENTIALS_KID (active kid) +
//           NEXUS_GITHUB_CREDENTIALS_KEYS_JSON (array of {kid, key_hex}).
//
// Envelope (JSON, base64 fields):
//   { "v": 1, "kid": "k1", "nonce": "<b64 12B>", "ct": "<b64>", "tag": "<b64 16B>" }
//
// AAD binding (authenticated, never encrypted): the caller supplies the
// binding fields; they are serialized deterministically and passed to
// setAAD(). On decrypt the same binding must be supplied. Any mismatch
// causes GCM authentication to fail -> GITHUB_CREDENTIAL_AAD_MISMATCH.
//
// Fail-closed: no key configured, invalid key, unknown version, unknown kid,
// or AAD mismatch all throw. No plaintext fallback. Never logs key/nonce/ct.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const GITHUB_CREDENTIAL_ENVELOPE_VERSION = 1;

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEX_64 = /^[0-9a-fA-F]{64}$/;
const VALID_KID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface GitHubCredentialKey {
  readonly kid: string;
  readonly key: Buffer;
}

export interface GitHubCredentialKeyProvider {
  currentKey(): GitHubCredentialKey;
  keyForKid(kid: string): GitHubCredentialKey | undefined;
}

/** Fields bound to the ciphertext via AAD. All are authenticated. */
export interface GitHubCredentialBinding {
  credentialId: string;
  ownerId: string;
  connectionType: "PERSONAL_USER" | "ORGANIZATION_INSTALLATION" | "SERVICE_IDENTITY";
  organizationId?: string | null;
  formatVersion?: number;
}

interface Envelope {
  v: number;
  kid: string;
  nonce: string;
  ct: string;
  tag: string;
}

function validateKid(kid: string, source: string): void {
  if (typeof kid !== "string" || !VALID_KID.test(kid)) {
    throw new Error(`invalid_github_credential_kid: ${source} must be 1-128 safe ASCII characters`);
  }
}

function decodeHexKey(hex: string, source: string): Buffer {
  if (typeof hex !== "string" || !HEX_64.test(hex)) {
    throw new Error(`invalid_github_credential_key: ${source} must be 64 hex characters (32 bytes)`);
  }
  const buf = Buffer.from(hex, "hex");
  if (buf.length !== KEY_BYTES) {
    throw new Error(`invalid_github_credential_key: ${source} decoded to ${buf.length} bytes, expected ${KEY_BYTES}`);
  }
  return buf;
}

function copyKey(k: GitHubCredentialKey): GitHubCredentialKey {
  return { kid: k.kid, key: Buffer.from(k.key) };
}

/**
 * Deterministic AAD string. Field order is fixed; every binding field is
 * length-prefixed so ambiguous concatenation cannot collide.
 */
function buildAad(b: GitHubCredentialBinding): Buffer {
  const v = b.formatVersion ?? GITHUB_CREDENTIAL_ENVELOPE_VERSION;
  const parts = [
    `credentialId=${b.credentialId.length}:${b.credentialId}`,
    `ownerId=${b.ownerId.length}:${b.ownerId}`,
    `connectionType=${b.connectionType}`,
    `organizationId=${b.organizationId == null ? "-" : b.organizationId.length + ":" + b.organizationId}`,
    `formatVersion=${v}`,
  ];
  return Buffer.from(parts.join("|"), "utf8");
}

export class EnvGitHubCredentialKeyProvider implements GitHubCredentialKeyProvider {
  private readonly current: GitHubCredentialKey;
  private readonly extra: ReadonlyArray<GitHubCredentialKey>;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const kid = env.NEXUS_GITHUB_CREDENTIALS_KID;
    const keyHex = env.NEXUS_GITHUB_CREDENTIALS_KEY;
    if (!kid) {
      throw new Error("missing_github_credentials_kid: NEXUS_GITHUB_CREDENTIALS_KID must be set to enable GitHub credential encryption");
    }
    if (!keyHex) {
      throw new Error("missing_github_credentials_key: NEXUS_GITHUB_CREDENTIALS_KEY must be set to enable GitHub credential encryption");
    }
    validateKid(kid, "NEXUS_GITHUB_CREDENTIALS_KID");
    this.current = { kid, key: decodeHexKey(keyHex, "NEXUS_GITHUB_CREDENTIALS_KEY") };

    const keysJson = env.NEXUS_GITHUB_CREDENTIALS_KEYS_JSON;
    if (!keysJson) {
      this.extra = [];
    } else {
      let parsed: unknown;
      try { parsed = JSON.parse(keysJson); }
      catch { throw new Error("invalid_github_credentials_keys_json: must be valid JSON array"); }
      if (!Array.isArray(parsed)) {
        throw new Error("invalid_github_credentials_keys_json: must be a JSON array");
      }
      const extras: GitHubCredentialKey[] = [];
      const seenKids = new Set<string>([kid]);
      for (let i = 0; i < parsed.length; i++) {
        const entry = parsed[i];
        if (!entry || typeof entry !== "object" || typeof (entry as any).kid !== "string" || typeof (entry as any).key_hex !== "string") {
          throw new Error(`invalid_github_credentials_keys_json: entry ${i} must have string kid and key_hex`);
        }
        const kidE = (entry as any).kid as string;
        validateKid(kidE, `KEYS_JSON[${i}].kid`);
        if (seenKids.has(kidE)) {
          throw new Error(`invalid_github_credentials_keys_json: entry ${i} duplicates kid ${kidE}`);
        }
        seenKids.add(kidE);
        extras.push({ kid: kidE, key: decodeHexKey((entry as any).key_hex, `KEYS_JSON[${i}]`) });
      }
      this.extra = extras;
    }
  }

  currentKey(): GitHubCredentialKey {
    return copyKey(this.current);
  }

  keyForKid(kid: string): GitHubCredentialKey | undefined {
    if (kid === this.current.kid) return copyKey(this.current);
    const hit = this.extra.find((k) => k.kid === kid);
    return hit ? copyKey(hit) : undefined;
  }
}

export class GitHubCredentialEncryptionProvider {
  constructor(private readonly keys: GitHubCredentialKeyProvider) {}

  currentKid(): string { return this.keys.currentKey().kid; }

  encrypt(plaintext: string | Buffer, binding: GitHubCredentialBinding): string {
    const { kid, key } = this.keys.currentKey();
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(buildAad(binding));
    const data = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
    const ct = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    const env: Envelope = {
      v: GITHUB_CREDENTIAL_ENVELOPE_VERSION,
      kid,
      nonce: nonce.toString("base64"),
      ct: ct.toString("base64"),
      tag: tag.toString("base64"),
    };
    return JSON.stringify(env);
  }

  decrypt(envelopeString: string, binding: GitHubCredentialBinding): Buffer {
    let env: Envelope;
    try { env = JSON.parse(envelopeString); }
    catch { throw new Error("GITHUB_CREDENTIAL_ENVELOPE_INVALID_JSON"); }

    if (!env || typeof env !== "object") throw new Error("GITHUB_CREDENTIAL_ENVELOPE_INVALID");
    if (env.v !== GITHUB_CREDENTIAL_ENVELOPE_VERSION) {
      throw new Error("GITHUB_CREDENTIAL_ENVELOPE_VERSION_UNSUPPORTED");
    }
    if (typeof env.kid !== "string" || typeof env.nonce !== "string" || typeof env.ct !== "string" || typeof env.tag !== "string") {
      throw new Error("GITHUB_CREDENTIAL_ENVELOPE_MALFORMED");
    }

    const k = this.keys.keyForKid(env.kid);
    if (!k) throw new Error("GITHUB_CREDENTIAL_KEY_UNKNOWN");

    const nonce = Buffer.from(env.nonce, "base64");
    const ct = Buffer.from(env.ct, "base64");
    const tag = Buffer.from(env.tag, "base64");
    if (nonce.length !== NONCE_BYTES) throw new Error("GITHUB_CREDENTIAL_NONCE_INVALID_LENGTH");
    if (tag.length !== TAG_BYTES) throw new Error("GITHUB_CREDENTIAL_TAG_INVALID_LENGTH");

    const decipher = createDecipheriv("aes-256-gcm", k.key, nonce);
    decipher.setAAD(buildAad(binding));
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      // GCM authentication failure: wrong key, tampered ct/tag, or AAD mismatch.
      throw new Error("GITHUB_CREDENTIAL_AAD_MISMATCH");
    }
  }
}