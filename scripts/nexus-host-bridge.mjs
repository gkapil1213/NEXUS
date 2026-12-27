#!/usr/bin/env node
/**
 * NEXUS Windows Host Bridge (Phase 3 Pass 5 -> connection layer).
 *
 * Connects the browser RuntimeBridge (src/core/runtime.ts) to the REAL host
 * without ever exposing arbitrary command execution:
 *
 *   NEXUS UI (served from dist/ at http://localhost:3000)
 *        ->  window.__NEXUS_HOST__ (injected shim, Bearer-token authenticated)
 *   POST /v1/exec  -> structured { tool, args } ONLY; no free-form commands
 *        ->  server-side allowlist + argument validation + trusted-script hashes
 *   child_process.spawn(shell: false)  -> docker / trivy / git / node / npm / npx
 *
 * Security posture (all enforced HERE, in the trusted process -> the browser
 * is never trusted):
 *   -> binds 127.0.0.1 ONLY -> never 0.0.0.0
 *   -> per-boot random token injected into the served page; every API call
 *     requires `Authorization: Bearer <token>` (timing-safe compare)
 *   -> Origin must be http://localhost:<port>; Host header must be local
 *     (mitigates cross-site and DNS-rebinding invocation)
 *   -> no generic exec endpoint: tool + operation must match the exact
 *     allowlist mirrored from src/core/runtime.ts TOOL_OPERATIONS
 *   -> `node -e` is accepted ONLY when the script's sha256 matches the
 *     trusted-script registry below; the server executes its OWN canonical
 *     copy -> browser-supplied code is never run
 *   -> arguments are validated (no shell metacharacters, no "..", bounded)
 *   -> script URL arguments are restricted to http(s)://localhost|127.0.0.1
 *   -> cwd may only resolve inside the authenticated materialized workspace session
 *   -> child env is a curated allowlist -> AWS/Azure/GCP/GitHub/GitLab/Docker
 *     credentials, SSH keys and .env secrets are never inherited
 *   -> stdout/stderr are capped and secret-redacted before reaching the page
 *   -> per-command timeout with kill; structured exit codes (124 = timeout)
 *
 * Usage (on the Windows host):
 *   1. npm run build
 *   2. node scripts/nexus-host-bridge.mjs
 *   3. open http://localhost:3000 -> Control Plane -> re-detect
 *
 * Port override: NEXUS_BRIDGE_PORT=3000 (default). Never set the bind host ->
 * it is hardcoded to 127.0.0.1 by design.
 */

import http from "node:http";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import fsp from "node:fs/promises";
import { redact } from "./nexus-host-bridge-redaction.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(__dirname, "..");
const DIST = path.join(WORKSPACE, "dist");
const IS_WIN = process.platform === "win32";

// Node-native CLI entry points — used instead of spawning the .cmd shims
// (npm.cmd / npx.cmd) which require cmd.exe and are subject to %VAR% expansion.
// See Phase 298 §1: eliminates the cmd.exe /c invocation for npm/npx.
const NODE_DIR = path.dirname(process.execPath);
const CLI_JS = {
  npm: path.join(NODE_DIR, "node_modules", "npm", "bin", "npm-cli.js"),
  npx: path.join(NODE_DIR, "node_modules", "npm", "bin", "npx-cli.js"),
};

const HOST = "127.0.0.1"; // HARD requirement -> never configurable to 0.0.0.0
const PORT = Number(process.env.NEXUS_BRIDGE_PORT || 3000);
const ALLOWED_ORIGIN = `http://localhost:${PORT}`;
const TOKEN = crypto.randomBytes(32).toString("hex"); // per-boot, page-injected

const MAX_OUTPUT_BYTES = 1_000_000; // per stream
const MAX_TIMEOUT_MS = 600_000;

// Stage 2A: bounded process execution and cancellation state.
const EXECUTION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ACTIVE_EXECUTIONS = 32;
const MAX_PENDING_CANCELLATIONS = 128;
const PENDING_CANCELLATION_TTL_MS = 30_000;
const MAX_EXECUTION_ID_RECORDS = 512;
const EXECUTION_ID_TTL_MS = 15 * 60_000;
const ACTIVE_EXECUTIONS = new Map();
let shuttingDown = false;
const PENDING_CANCELLATIONS = new Map();
const EXECUTION_ID_RECORDS = new Map();
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_ARG_LEN = 512;
const RATE_LIMIT_PER_MIN = 240;

/* --------------------- host workspace materialization --------------------- */
/* Dedicated, process-owned workspace root; never delete a shared parent. */
const SESSION_TMP_ROOT = path.resolve(process.env.NEXUS_BRIDGE_WORKSPACE_ROOT || path.join(os.tmpdir(), `nexus-host-workspaces-${PORT}-${process.pid}-${crypto.randomBytes(8).toString("hex")}`));
/* token -> { dir: string|null, pending: boolean, createdAt: number } */
const WORKSPACE_SESSIONS = new Map();
const TOKEN_RE           = /^[A-Za-z0-9_-]{4,128}$/;
const MAX_WS_FILES       = 5_000;
const MAX_WS_FILE_BYTES  = 16 * 1024 * 1024;
const MAX_WS_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_WS_PATH_LEN    = 1_024;
const MAX_WS_SESSIONS    = 64;
const WS_BODY_MAX_BYTES  = MAX_WS_TOTAL_BYTES + 1 * 1024 * 1024;

/* ------------------------- mirrored policy tables ------------------------- */
/* Keep in exact sync with src/core/runtime.ts (TOOL_OPERATIONS + executables). */

const TOOL_OPS = {
  docker: ["version", "info", "build", "inspect", "run", "ps", "logs", "stop", "rm", "tag", "push"],
  trivy: ["--version", "image", "filesystem"],
  git: ["--version", "status", "log", "rev-parse"],
  node: ["--version", "-e"],
  npm: ["--version", "ls"],
  npx: ["--version", "playwright"],
  // playwright: removed in Phase 298 §2. Use { tool: "npx", operation: "playwright" }
  // instead — playwright.cmd is not on the system PATH, only project-local.
};

const EXECUTABLES = {
  docker: IS_WIN ? "docker.exe" : "docker",
  trivy: IS_WIN ? "trivy.exe" : "trivy",
  git: IS_WIN ? "git.exe" : "git",
  node: IS_WIN ? "node.exe" : "node",
  npm: IS_WIN ? "npm.cmd" : "npm",
  npx: IS_WIN ? "npx.cmd" : "npx",
  // playwright: removed in Phase 298 §2 (see TOOL_OPS comment above)
};

/* Shell metacharacters are rejected outright -> matches sanitizeArgs() in the UI. */
const SHELL_META = /[;&|`$<>(){}[\]!#*?~^"'\\\n\r]/;
const WINDOWS_ENV_EXPANSION = /%[A-Za-z_][A-Za-z0-9_]*%/;
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?(\/[^\s]*)?$/;

/* --------------------- trusted scripts (canonical copy) -------------------- */
/* MUST remain byte-identical to src/core/runtime.ts -> the registry matches by
 * sha256 of the joined text, and the server executes THIS copy, never the
 * browser's string. Drift -> hash mismatch -> honest rejection. */

const SENTINEL = "::NEXUS_RESULT::";

const HEALTH_SCRIPT = [
  "const url = process.argv[process.argv.length - 1];",
  "const t0 = Date.now();",
  "fetch(url).then((r) => {",
  `  console.log("${SENTINEL}" + JSON.stringify({ ok: r.ok, status: r.status, ms: Date.now() - t0 }));`,
  "}).catch((e) => {",
  `  console.log("${SENTINEL}" + JSON.stringify({ ok: false, status: null, ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 300) }));`,
  "});",
].join("\n");

const CHROMIUM_PROBE_SCRIPT = [
  "try {",
  "  const { chromium } = require('playwright');",
  "  const p = chromium.executablePath();",
  "  const exists = require('fs').existsSync(p);",
  `  console.log("${SENTINEL}" + JSON.stringify({ path: p, exists }));`,
  "} catch (e) {",
  `  console.log("${SENTINEL}" + JSON.stringify({ path: null, exists: false, error: String((e && e.message) || e).slice(0, 300) }));`,
  "}",
].join("\n");

const SMOKE_SCRIPT = [
  "const url = process.argv[process.argv.length - 1];",
  "const os = require('os'); const path = require('path');",
  "const shot = path.join(os.tmpdir(), 'nexus-smoke-' + Date.now() + '.png');",
  "(async () => {",
  "  const out = { launched: false, status: null, console_errors: [], page_errors: [], screenshot: null, error: null };",
  "  let browser = null;",
  "  try {",
  "    const { chromium } = require('playwright');",
  "    browser = await chromium.launch();",
  "    out.launched = true;",
  "    const ctx = await browser.newContext();",
  "    const page = await ctx.newPage();",
  "    page.on('console', (m) => { if (m.type() === 'error') out.console_errors.push(String(m.text()).slice(0, 300)); });",
  "    page.on('pageerror', (e) => out.page_errors.push(String((e && e.message) || e).slice(0, 300)));",
  "    const res = await page.goto(url, { waitUntil: 'load', timeout: 30000 });",
  "    out.status = res ? res.status() : null;",
  "    try { await page.screenshot({ path: shot }); out.screenshot = shot; } catch (_) {}",
  "    await ctx.close();",
  "  } catch (e) {",
  "    out.error = String((e && e.message) || e).slice(0, 500);",
  "  } finally {",
  "    if (browser) await browser.close().catch(() => {});",
  "  }",
  `  console.log("${SENTINEL}" + JSON.stringify(out));`,
  "})();",
].join("\n");

/** script sha256 -> { name, text, urlArg: whether the script consumes a local URL arg } */
const TRUSTED = new Map();
for (const [name, text, urlArg] of [
  ["health-probe", HEALTH_SCRIPT, true],
  ["chromium-probe", CHROMIUM_PROBE_SCRIPT, false],
  ["playwright-smoke", SMOKE_SCRIPT, true],
]) {
  TRUSTED.set(crypto.createHash("sha256").update(text).digest("hex"), { name, text, urlArg });
}

/* ------------------------- environment sanitization ------------------------ */
/* Curated allowlist -> credentials (AWS_*, AZURE_*, GITHUB_TOKEN, GITLAB_TOKEN,
 * DOCKER_*, SSH keys, arbitrary .env values) are simply never inherited. */

const ENV_ALLOWLIST = [
  "PATH", "SystemRoot", "SystemDrive", "USERPROFILE", "HOMEDRIVE", "HOME",
  "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "CommonProgramFiles", "LANG", "LC_ALL", "TZ",
];

function sanitizedEnv() {
  const env = {};
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.NEXUS_HOST_BRIDGE = "1";
  return env;
}

/* --------------------------- secret redaction ------------------------------ */



function createOutputCapture() {
  let text = "";
  let bytes = 0;
  let truncated = false;
  let finalized = false;
  const decoder = new TextDecoder("utf-8");

  return {
    append(chunk) {
      if (truncated || finalized) return;

      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_OUTPUT_BYTES - bytes;

      if (buffer.length <= remaining) {
        text += decoder.decode(buffer, { stream: true });
        bytes += buffer.length;
        return;
      }

      if (remaining > 0) {
        text += decoder.decode(buffer.subarray(0, remaining), { stream: true });
        bytes += remaining;
      }

      truncated = true;
    },
    value() {
      if (!finalized) {
        text += decoder.decode();
        finalized = true;
      }
      return text + (truncated ? "\n...[output truncated at 1MB]" : "");
    },
  };
}
/* ---------------------------- argument validation --------------------------- */

function validateArg(a) {
  if (typeof a !== "string" || a.length === 0) throw new Error("empty argument is not allowed");
  if (a.length > MAX_ARG_LEN) throw new Error(`argument exceeds ${MAX_ARG_LEN} characters`);
  if (SHELL_META.test(a)) throw new Error("argument contains shell metacharacters and was rejected");
  if (WINDOWS_ENV_EXPANSION.test(a)) throw new Error("argument contains shell metacharacters (Windows environment-variable expansion) and was rejected");
  if (a.includes("..")) throw new Error("path traversal ('..') is not allowed in arguments");
  if (/[\x00-\x1f\x7f]/.test(a)) throw new Error("argument contains control characters");
  if (a.includes("\\")) throw new Error("backslashes are not allowed in arguments");
  if (/\s/.test(a) && /^(rm|curl|wget|sh|bash|zsh|dash|sudo|chmod|dd|mkfs|killall)\b/.test(a.trim())) {
    throw new Error("argument contains shell metacharacters or unsafe command");
  }
  return a;
}


/* ------------------------------ command runner ------------------------------ */

function spawnTool(tool, exe, argv, opts) {
  // Windows npm/npx use Node CLI entry points, never .cmd wrappers.
  if (IS_WIN && CLI_JS[tool]) {
    return spawn(process.execPath, [CLI_JS[tool], ...argv], opts);
  }

  // Never invoke Windows command interpreters.
  return spawn(exe, argv, opts);
}

function pruneExecutionIdRecords() {
  const now = Date.now();

  for (const [id, record] of EXECUTION_ID_RECORDS) {
    if (record.expiresAt <= now && !ACTIVE_EXECUTIONS.has(id)) {
      EXECUTION_ID_RECORDS.delete(id);
    }
  }
}

function reserveExecutionId(id, workspaceToken) {
  pruneExecutionIdRecords();

  if (typeof id !== "string" || !EXECUTION_ID_RE.test(id)) {
    return { ok: false, error: "invalid execution_id" };
  }

  if (typeof workspaceToken !== "string" || !TOKEN_RE.test(workspaceToken)) {
    return { ok: false, error: "invalid workspace token" };
  }

  if (EXECUTION_ID_RECORDS.has(id) || ACTIVE_EXECUTIONS.has(id)) {
    return { ok: false, error: "execution_id has already been used" };
  }

  prunePendingCancellations();
  const pending = PENDING_CANCELLATIONS.get(id);
  if (pending && pending.workspaceToken !== workspaceToken) {
    return { ok: false, error: "execution_id has a cancellation owned by another workspace" };
  }

  if (EXECUTION_ID_RECORDS.size >= MAX_EXECUTION_ID_RECORDS) {
    return { ok: false, error: "execution ID reservation capacity reached" };
  }

  EXECUTION_ID_RECORDS.set(id, {
    workspaceToken,
    state: "reserved",
    createdAt: Date.now(),
    expiresAt: Date.now() + EXECUTION_ID_TTL_MS,
  });

  return { ok: true };
}

function markExecutionIdStarted(id) {
  const record = EXECUTION_ID_RECORDS.get(id);
  if (!record) return false;

  record.state = "started";
  return true;
}

function storeExecutionResult(id, workspaceToken, result) {
  const record = EXECUTION_ID_RECORDS.get(id);
  if (!record || record.workspaceToken !== workspaceToken) return false;

  record.state = "completed";
  record.result = result;
  record.completedAt = Date.now();
  record.expiresAt = Date.now() + EXECUTION_ID_TTL_MS;
  return true;
}
function prunePendingCancellations() {
  const now = Date.now();

  for (const [id, record] of PENDING_CANCELLATIONS) {
    if (record.expiresAt <= now) {
      PENDING_CANCELLATIONS.delete(id);
    }
  }
}

// Operator-confirmed cleanup: remove unresolved execution records for a workspace
// after an operator has independently verified the process tree is gone.
function clearVerifiedUnresolvedExecutions(workspaceToken) {
  if (typeof workspaceToken !== "string" || !TOKEN_RE.test(workspaceToken)) {
    return { ok: false, error: "invalid workspace_token" };
  }
  const clearedIds = [];
  for (const [id, execution] of ACTIVE_EXECUTIONS) {
    if (execution?.state !== "unresolved") continue;
    if (execution.workspaceToken !== workspaceToken) continue;
    ACTIVE_EXECUTIONS.delete(id);
    clearedIds.push(id);
    // Preserve a completed result record (it has its own TTL) and any record that
    // already started (so a client that received this execution_id cannot reuse it
    // under a new execution). Drop only a reservation that never started.
    const reservation = EXECUTION_ID_RECORDS.get(id);
    if (reservation && reservation.state === "reserved") {
      EXECUTION_ID_RECORDS.delete(id);
    }
  }
  if (clearedIds.length > 0) {
    console.warn(
      "[nexus-bridge] operator cleared unresolved executions for workspace " + workspaceToken +
      " (ids: " + clearedIds.join(", ") + "); workspace ownership released"
    );
  }
  return { ok: true, cleared: clearedIds.length, ids: clearedIds };
}

function rememberPendingCancellation(id, workspaceToken) {
  prunePendingCancellations();

  if (typeof id !== "string" || !EXECUTION_ID_RE.test(id)) return false;
  if (typeof workspaceToken !== "string" || !TOKEN_RE.test(workspaceToken)) return false;

  const existing = PENDING_CANCELLATIONS.get(id);
  if (existing) {
    return existing.workspaceToken === workspaceToken;
  }

  if (PENDING_CANCELLATIONS.size >= MAX_PENDING_CANCELLATIONS) return false;

  PENDING_CANCELLATIONS.set(id, {
    workspaceToken,
    expiresAt: Date.now() + PENDING_CANCELLATION_TTL_MS,
  });

  return true;
}

function consumePendingCancellation(id, workspaceToken) {
  prunePendingCancellations();

  const record = PENDING_CANCELLATIONS.get(id);
  if (!record || record.workspaceToken !== workspaceToken) return false;

  PENDING_CANCELLATIONS.delete(id);
  return true;
}

function terminateWindowsProcessTree(pid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolve({ request_succeeded: false, error: "invalid process ID" });
      return;
    }

    let settled = false;
    let output = "";
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let killer;
    try {
      killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        env: sanitizedEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ request_succeeded: false, error: String(error.message || error) });
      return;
    }

    killer.stdout.on("data", (chunk) => { output += chunk.toString(); });
    killer.stderr.on("data", (chunk) => { output += chunk.toString(); });

    timer = setTimeout(() => {
      killer.kill();
      finish({
        request_succeeded: false,
        error: "taskkill timed out",
      });
    }, 10_000);

    killer.once("error", (error) => {
      finish({
        request_succeeded: false,
        error: "taskkill failed: " + String(error.message || error),
      });
    });

    killer.once("close", (code) => {
      finish(code === 0
        ? { request_succeeded: true, confirmed: false, error: "taskkill request succeeded; descendant process exit was not independently verified" }
        : {
            request_succeeded: false,
            error: "taskkill exited with code " + code + (output.trim() ? ": " + output.trim().slice(0, 500) : ""),
          });
    });
  });
}

async function terminatePosixProcessGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { request_succeeded: false, confirmed: false, error: "invalid process group ID" };
  }

  const groupExists = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      if (error && error.code === "ESRCH") return false;
      return null;
    }
  };

  const send = (signal) => {
    try {
      process.kill(-pid, signal);
      return { request_succeeded: true, error: null };
    } catch (error) {
      if (error && error.code === "ESRCH") {
        return { request_succeeded: true, already_exited: true, error: null };
      }
      return { request_succeeded: false, error: String(error.message || error) };
    }
  };

  const first = send("SIGTERM");
  if (first.already_exited) {
    return { request_succeeded: true, confirmed: true, error: null };
  }
  if (!first.request_succeeded) {
    return { request_succeeded: false, confirmed: false, error: first.error };
  }

  await new Promise((resolve) => setTimeout(resolve, 750));

  let exists = groupExists();
  if (exists === false) {
    return { request_succeeded: true, confirmed: true, error: null };
  }

  const second = send("SIGKILL");
  if (!second.request_succeeded && !second.already_exited) {
    return { request_succeeded: true, confirmed: false, error: second.error };
  }

  await new Promise((resolve) => setTimeout(resolve, 500));
  exists = groupExists();

  return exists === false
    ? { request_succeeded: true, confirmed: true, error: null }
    : {
        request_succeeded: true,
        confirmed: false,
        error: "process group termination could not be confirmed",
      };
}

async function observePosixProcessGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { absent: false, error: "invalid process group ID" };
  }

  try {
    process.kill(-pid, 0);
    return {
      absent: false,
      error: "process group still exists; workspace cleanup remains blocked",
    };
  } catch (error) {
    if (error && error.code === "ESRCH") {
      return { absent: true, error: null };
    }

    return {
      absent: false,
      error: "process group status is ambiguous: " + String(error.message || error),
    };
  }
}
function runCommand(executionId, tool, argv, timeoutMs, cwd, workspaceToken) {
  if (
    IS_WIN &&
    !CLI_JS[tool] &&
    /\.(cmd|bat)$/i.test(EXECUTABLES[tool] || "")
  ) {
    return Promise.resolve({
      exit_code: 127,
      stdout: "",
      stderr: "BLOCKED: Windows .cmd/.bat launch targets are not permitted.",
      duration_ms: 0,
      timed_out: false,
      cancelled: false,
      termination_confirmed: false,
      termination_error: "process was not started",
      execution_id: executionId,
    });
  }

  // Running and unresolved executions both consume bounded capacity.
  if (ACTIVE_EXECUTIONS.size >= MAX_ACTIVE_EXECUTIONS) {
    return Promise.resolve({
      exit_code: 75,
      stdout: "",
      stderr: "execution capacity reached",
      duration_ms: 0,
      timed_out: false,
      cancelled: false,
      termination_confirmed: false,
      termination_error: "process was not started",
      execution_id: executionId,
    });
  }

  return new Promise((resolve) => {
    const t0 = Date.now();
    const stdout = createOutputCapture();
    const stderr = createOutputCapture();
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let terminationStarted = false;
    let terminationResult = null;
    let terminationPromise = null;
    let childClosed = false;
    let closeCode = null;


    let child;
    try {
      child = spawnTool(tool, EXECUTABLES[tool], argv, {
        shell: false,
        detached: !IS_WIN,
        cwd,
        env: sanitizedEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        exit_code: 127,
        stdout: "",
        stderr: redact("spawn error: " + String(error.message || error)),
        duration_ms: Date.now() - t0,
        timed_out: false,
        cancelled: false,
        termination_confirmed: false,
        termination_error: "process was not started",
        execution_id: executionId,
      });
      return;
    }

    const terminate = async (reason) => {
      if (terminationStarted) return;
      terminationStarted = true;
      timedOut = reason === "timeout";
      cancelled = reason === "cancelled";

      if (IS_WIN) {
        terminationResult = await terminateWindowsProcessTree(child.pid);
      } else {
        terminationResult = await terminatePosixProcessGroup(child.pid);
      }
    };

    const finish = (exitCode, extraError, completionResult = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const verification = terminationStarted ? terminationResult : completionResult;
      const verificationRequired = terminationStarted || completionResult !== null;
      const executionRecord = ACTIVE_EXECUTIONS.get(executionId);

      if (verificationRequired && verification?.confirmed !== true) {
        if (executionRecord) executionRecord.state = "unresolved";
      } else {
        ACTIVE_EXECUTIONS.delete(executionId);
      }

      const out = stdout.value();
      let err = stderr.value();

      if (extraError) err = (err + "\n" + extraError).trim();

      if (verification?.error) {
        const label = terminationStarted ? "termination: " : "completion verification: ";
        err = (err + "\n" + label + verification.error).trim();
      }

      resolve({
        exit_code: timedOut ? 124 : cancelled ? 130 : exitCode,
        stdout: redact(out),
        stderr: redact(err),
        duration_ms: Date.now() - t0,
        timed_out: timedOut,
        cancelled,
        termination_confirmed: verification?.confirmed === true,
        termination_error: verification?.error ?? null,
        execution_id: executionId,
      });
    };

    const requestTermination = (reason) => {
      if (terminationPromise || settled) return;

      if (childClosed) {
        // Never signal a PID after its direct child has closed.
        // The identifier may have been reused; preserve an unresolved record.
        terminationStarted = true;
        timedOut = reason === "timeout";
        cancelled = reason === "cancelled";
        terminationResult = {
          request_succeeded: false,
          confirmed: false,
          error: "termination was requested after direct child close; no further process signal was sent; process-tree state remains unverified",
        };
        terminationPromise = Promise.resolve();

        terminationPromise.then(() => {
          finish(closeCode ?? 1, reason === "timeout"
            ? "timed out after " + timeoutMs + "ms"
            : "execution cancelled");
        });
        return;
      }

      terminationPromise = terminate(reason).catch((error) => {
        terminationResult = {
          request_succeeded: false,
          confirmed: false,
          error: "termination verification failed: " + String(error.message || error),
        };
      });

      terminationPromise.then(() => {
        if (childClosed) {
          finish(closeCode ?? 1, reason === "timeout"
            ? "timed out after " + timeoutMs + "ms"
            : "execution cancelled");
        }
      });
    };

    const timer = setTimeout(() => requestTermination("timeout"), timeoutMs);

    ACTIVE_EXECUTIONS.set(executionId, {
      pid: child.pid,
      workspaceToken,
      state: "running",
      cancel: () => requestTermination("cancelled"),
    });

    child.stdout.on("data", (chunk) => stdout.append(chunk));
    child.stderr.on("data", (chunk) => stderr.append(chunk));

    child.once("error", (error) => {
      if (terminationStarted) return;
      finish(127, "spawn error: " + String(error.message || error));
    });

    child.once("close", async (code) => {
      childClosed = true;
      closeCode = code ?? 1;

      try {
      if (terminationPromise) {
        await terminationPromise;
        finish(closeCode, timedOut
          ? "timed out after " + timeoutMs + "ms"
          : "execution cancelled");
        return;
      }

      let completionResult;

      if (IS_WIN) {
        completionResult = {
          confirmed: false,
          error: "Windows process-tree exit cannot be independently verified; manual operator verification required",
        };
      } else {
        try {
          const observation = await observePosixProcessGroup(child.pid);
          completionResult = {
            confirmed: observation.absent,
            error: observation.error ?? null,
          };
        } catch (error) {
          completionResult = {
            confirmed: false,
            error: "normal-completion verification failed: " + String(error.message || error),
          };
        }
      }

      // A timeout or cancellation that arrived during verification takes
      // precedence over the normal-completion observation.
      if (terminationPromise) {
        await terminationPromise;
        finish(closeCode, timedOut
          ? "timed out after " + timeoutMs + "ms"
          : "execution cancelled");
        return;
      }

      finish(closeCode, null, completionResult);
      } catch {
        const verificationError = "completion handler failed; process-tree state remains unverified";
        settled = true;
        try { clearTimeout(timer); } catch {}
        const executionRecord = ACTIVE_EXECUTIONS.get(executionId);
        if (executionRecord) {
          executionRecord.state = "unresolved";
        } else {
          ACTIVE_EXECUTIONS.set(executionId, {
            pid: child.pid,
            workspaceToken,
            state: "unresolved",
            cancel: () => {},
          });
        }
        terminationResult = { confirmed: false, error: verificationError };
        resolve({
          exit_code: timedOut ? 124 : cancelled ? 130 : (closeCode ?? 1),
          stdout: "",
          stderr: "execution completion handler failed; process-tree state remains unverified",
          duration_ms: Date.now() - t0,
          timed_out: timedOut,
          cancelled,
          termination_confirmed: false,
          termination_error: verificationError,
          execution_id: executionId,
        });
      }
    });
  });
}

/* ------------------------------- HTTP service ------------------------------- */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

let rateCount = 0;
let rateWindow = Date.now();

function rateLimited() {
  const now = Date.now();
  if (now - rateWindow > 60_000) {
    rateWindow = now;
    rateCount = 0;
  }
  rateCount += 1;
  return rateCount > RATE_LIMIT_PER_MIN;
}

function authorized(req) {
  // Origin: only the NEXUS page itself (same-origin). Host: local only.
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== ALLOWED_ORIGIN) return false;
  const host = req.headers.host;
  if (host !== `localhost:${PORT}` && host !== `127.0.0.1:${PORT}`) return false;
  const auth = req.headers.authorization || "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const expected = Buffer.from(TOKEN, "utf8");
  const got = Buffer.from(presented, "utf8");
  if (got.length !== expected.length) return false;
  return crypto.timingSafeEqual(got, expected);
}

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let body = "";
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/* Shim injected into the served page -> the ONLY way the browser reaches the
 * bridge. It exposes window.__NEXUS_HOST__ exactly as src/core/runtime.ts
 * expects; all policy lives server-side. */
/* --------------------- workspace materialization ------------------------- */

function validateWorkspaceRelPath(rel) {
  if (typeof rel !== "string" || rel.length === 0) throw new Error("path must be a non-empty string");
  if (rel.length > MAX_WS_PATH_LEN) throw new Error("path exceeds maximum length");
  if (/[\u0000-\u001f\u007f]/.test(rel)) throw new Error("path contains control characters");
  if (rel.includes("\\")) throw new Error("backslashes are not allowed");
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) throw new Error("absolute paths are not allowed");
  if (/^[A-Za-z]:/.test(rel)) throw new Error("drive-letter paths are not allowed");
  if (/%2e%2e|%2f|%5c/i.test(rel)) throw new Error("encoded traversal/separators detected");
  const kept = [];
  for (const s of rel.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") throw new Error("path traversal ('..') is not allowed");
    kept.push(s);
  }
  if (kept.length === 0) throw new Error("path resolves to an empty destination");
  return kept.join("/");
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0, done = false;
    const chunks = [];
    const fail = (e) => { if (!done) { done = true; reject(e); } };
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { fail(new Error("request body exceeds limit")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (e) { reject(new Error("malformed JSON: " + e.message)); }
    });
    req.on("error", fail);
    req.on("aborted", () => fail(new Error("request aborted")));
  });
}

async function handleWorkspaceMaterialize(req, res) {
  if (shuttingDown) return json(res, 503, { error: "bridge is shutting down" });

  let body;
  try { body = await readJsonBody(req, WS_BODY_MAX_BYTES); }
  catch (e) { return json(res, 400, { error: e.message }); }
  if (shuttingDown) return json(res, 503, { error: "bridge is shutting down" });
  if (!body || typeof body !== "object") return json(res, 400, { error: "malformed request" });

  const { token, files } = body;
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return json(res, 400, { error: "invalid token format" });
  if (!Array.isArray(files) || files.length === 0) return json(res, 400, { error: "files must be a non-empty array" });
  if (files.length > MAX_WS_FILES) return json(res, 413, { error: "too many files" });

  if (WORKSPACE_SESSIONS.has(token)) return json(res, 409, { error: "session already materialized" });
  if (WORKSPACE_SESSIONS.size >= MAX_WS_SESSIONS) return json(res, 429, { error: "too many active sessions" });

  // Lifecycle: materializing -> ready -> cleaning -> deleted. The record is
  // mutated in place; the token is never deleted and recreated mid-flight.
  const record = { dir: null, state: "materializing", createdAt: Date.now() };
  WORKSPACE_SESSIONS.set(token, record);

  const fail = (status, error) => {
    if (WORKSPACE_SESSIONS.get(token) === record) WORKSPACE_SESSIONS.delete(token);
    return json(res, status, { error });
  };

  const normalized = [];
  const seen = new Set();
  let totalBytes = 0;
  for (let i = 0; i < files.length; i++) {
    const rec = files[i];
    if (!rec || typeof rec !== "object") return fail(400, `file[${i}] malformed`);
    if (typeof rec.content !== "string") return fail(400, `file[${i}] content must be a string`);
    const bytes = Buffer.byteLength(rec.content, "utf8");
    if (bytes > MAX_WS_FILE_BYTES) return fail(413, `file[${i}] exceeds maximum size`);
    totalBytes += bytes;
    if (totalBytes > MAX_WS_TOTAL_BYTES) return fail(413, "request exceeds maximum total bytes");
    let safe;
    try { safe = validateWorkspaceRelPath(rec.path); }
    catch (e) { return fail(400, `file[${i}] invalid path: ${e.message}`); }
    if (seen.has(safe)) return fail(400, `duplicate path '${safe}'`);
    seen.add(safe);
    normalized.push({ rel: safe, content: rec.content });
  }

  const sessionName = crypto.randomBytes(16).toString("hex");
  const dir = path.join(SESSION_TMP_ROOT, sessionName);
  try {
    await fsp.mkdir(SESSION_TMP_ROOT, { recursive: true });
    await fsp.mkdir(dir, { recursive: false });
  } catch {
    return fail(500, "failed to create workspace session");
  }

  let realRoot;
  try {
    realRoot = await fsp.realpath(dir);
  } catch {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return fail(500, "failed to resolve workspace session directory");
  }

  try {
    for (const { rel, content } of normalized) {
      const parent = path.dirname(path.resolve(dir, rel));
      await fsp.mkdir(parent, { recursive: true });
      const realParent = await fsp.realpath(parent);
      if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
        throw new Error("path escapes workspace via symlink");
      }
      const finalAbs = path.join(realParent, path.basename(rel));
      await fsp.writeFile(finalAbs, content, { encoding: "utf8", flag: "w" });
    }
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return fail(400, e.message);
  }

  // Ownership re-check: only transition materializing -> ready if this call
  // still owns the slot. If anything removed it mid-flight, do not resurrect.
  if (WORKSPACE_SESSIONS.get(token) !== record) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return json(res, 409, { error: "materialization was cancelled" });
  }
  record.dir = realRoot;
  record.state = "ready";
  return json(res, 200, { cwd: realRoot, files_written: normalized.length });
}

async function handleWorkspaceCleanup(req, res) {
  if (shuttingDown) return json(res, 503, { cleaned: false, error: "bridge is shutting down" });

  let body;
  try { body = await readJsonBody(req, 64 * 1024); }
  catch (e) { return json(res, 400, { error: e.message }); }
  if (shuttingDown) return json(res, 503, { cleaned: false, error: "bridge is shutting down" });
  if (!body || typeof body !== "object") return json(res, 400, { error: "malformed request" });

  const { token } = body;
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return json(res, 400, { error: "invalid token format" });

  const session = WORKSPACE_SESSIONS.get(token);
  if (!session) return json(res, 404, { cleaned: false, error: "unknown workspace session" });
  if (session.state === "materializing") {
    return json(res, 409, { cleaned: false, error: "materialization is in progress" });
  }
  if (session.state === "cleaning") {
    return json(res, 409, { cleaned: false, error: "cleanup is already in progress" });
  }
  if (session.state !== "ready" || !session.dir) {
    return json(res, 500, { cleaned: false, error: "session is in an unexpected state" });
  }

  // Refuse cleanup while this workspace owns a running or unresolved execution.
  // The check and state transition are synchronous, so another request cannot
  // start an execution between them on this event loop.
  const ownedExecutions = [...ACTIVE_EXECUTIONS.values()].filter(
    (execution) => execution.workspaceToken === token
  );
  if (ownedExecutions.length > 0) {
    return json(res, 409, {
      cleaned: false,
      error: "workspace has active or unresolved executions",
      active_executions: ownedExecutions.length,
    });
  }

  // Reserve the session before touching disk so a second cleanup call cannot
  // race this one to the rm.
  session.state = "cleaning";

  const rootReal = await fsp.realpath(SESSION_TMP_ROOT).catch(() => null);
  const dirReal  = await fsp.realpath(session.dir).catch(() => null);
  if (!rootReal || !dirReal || !dirReal.startsWith(rootReal + path.sep)) {
    if (WORKSPACE_SESSIONS.get(token) === session) WORKSPACE_SESSIONS.delete(token);
    return json(res, 500, { cleaned: false, error: "session directory invalid" });
  }

  try { await fsp.rm(dirReal, { recursive: true, force: true }); }
  catch {
    session.state = "ready";
    return json(res, 500, { cleaned: false, error: "cleanup failed" });
  }

  if (WORKSPACE_SESSIONS.get(token) === session) WORKSPACE_SESSIONS.delete(token);
  return json(res, 200, { cleaned: true });
}

function shimHtml() {
  const exeMap = JSON.stringify(
    Object.fromEntries(Object.entries(EXECUTABLES).map(([tool, exe]) => [exe, tool])),
  );
  return [
    "<script>",
    "(function () {",
    `  var TOKEN = ${JSON.stringify(TOKEN)};`,
    `  var PLATFORM = ${JSON.stringify(process.platform)};`,
    `  var EXE_TO_TOOL = ${exeMap};`,
    "  window.__NEXUS_HOST__ = {",
    "    platform: function () { return PLATFORM; },",
    "    materializeWorkspace: function (req) {",
    '      return fetch("/v1/workspace/materialize", {',
    '        method: "POST",',
    '        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + TOKEN },',
    '        body: JSON.stringify({ token: req.token, files: req.files })',
    "      }).then(function (r) {",
    '        if (!r.ok) return r.json().then(function (b) { throw new Error((b && b.error) || ("HTTP " + r.status)); }, function () { throw new Error("HTTP " + r.status); });',
    "        return r.json();",
    "      });",
    "    },",
    "    cleanupWorkspace: function (token) {",
    '      return fetch("/v1/workspace/cleanup", {',
    '        method: "POST",',
    '        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + TOKEN },',
    '        body: JSON.stringify({ token: token })',
    "      }).then(function (r) {",
    '        return r.json().catch(function () { return { cleaned: false, error: "HTTP " + r.status }; });',
    "      });",
    "    },",
    "    exec: function (command, args, opts) {",
    "      var tool = EXE_TO_TOOL[command];",
    '      if (!tool) return Promise.reject(new Error("tool not allowlisted: " + command));',
    '      if (!window.crypto || typeof window.crypto.randomUUID !== "function") return Promise.reject(new Error("secure execution ID generation is unavailable"));',
    "      var executionId = window.crypto.randomUUID();",
    "      var workspaceToken = (opts && opts.workspace_token) || null;",
    "      var signal = opts && opts.signal;",
    "      var cancellationSent = false;",
    "      var sendCancellation = function () {",
    "        if (cancellationSent) return;",
    "        cancellationSent = true;",
    '        fetch("/v1/cancel", {',
    '          method: "POST",',
    '          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + TOKEN },',
    "          body: JSON.stringify({ execution_id: executionId, workspace_token: workspaceToken })",
    "        }).catch(function () {});",
    "      };",
    "      if (signal) {",
    '        if (signal.aborted) sendCancellation();',
    '        else signal.addEventListener("abort", sendCancellation, { once: true });',
    "      }",
    "      var recoverExecutionResult = function (originalError) {",
    "        var requestedTimeout = (opts && opts.timeout_ms) || 120000;",
    "        var recoveryDeadline = Date.now() + Math.min(600000, Math.max(1000, requestedTimeout)) + 5000;",
    "        var poll = function () {",
    "          if (Date.now() >= recoveryDeadline) return Promise.reject(originalError);",
    '          return fetch("/v1/execution/result", {',
    '            method: "POST",',
    '            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + TOKEN },',
    "            body: JSON.stringify({ execution_id: executionId, workspace_token: workspaceToken })",
    "          }).then(function (r) {",
    "            if (r.status === 202 || r.status === 404) {",
    "              return new Promise(function (resolve) { setTimeout(resolve, 5000); }).then(poll);",
    "            }",
    "            if (!r.ok) return Promise.reject(originalError);",
    "            return r.json().then(function (j) {",
    '              if (j && j.state === "completed" && j.result) return j.result;',
    "              return Promise.reject(originalError);",
    "            });",
    "          }, function () {",
    "            return new Promise(function (resolve) { setTimeout(resolve, 5000); }).then(poll);",
    "          });",
    "        };",
    "        return poll().catch(function () { throw originalError; });",
    "      };",
    '      return fetch("/v1/exec", {',
    '        method: "POST",',
    '        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + TOKEN },',
    "        body: JSON.stringify({",
    "          execution_id: executionId,",
    "          tool: tool,",
    "          args: Array.prototype.slice.call(args || []),",
    "          timeout_ms: (opts && opts.timeout_ms) || 120000,",
    "          workspace_token: workspaceToken,",
    "          cwd: (opts && opts.cwd) || null",
    "        })",
    "      }).then(function (r) {",
    '        if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { throw new Error((j && j.error) || ("bridge rejected request: HTTP " + r.status)); });',
    "        return r.json();",
    "      }, function (transportError) {",
    "        return recoverExecutionResult(transportError);",
    "      }).then(function (j) {",
    '        if (j.error) throw new Error(j.error);',
    "        return {",
    "          exit_code: j.exit_code,",
    '          stdout: j.stdout || "",',
    '          stderr: j.stderr || "",',
    "          timed_out: j.timed_out,",
    "          cancelled: j.cancelled,",
    "          termination_confirmed: j.termination_confirmed,",
    "          termination_error: j.termination_error,",
    "          execution_id: j.execution_id || executionId",
    "        };",
    "      }).finally(function () {",
    '        if (signal) signal.removeEventListener("abort", sendCancellation);',
    "      });",
    "    }",
    "  };",
    "})();",
    "</script>",
  ].join("\n");
}

async function handleCancel(req, res) {
  if (rateLimited()) return json(res, 429, { error: "rate limit exceeded -> slow down" });

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: "invalid JSON body" });
  }

  if (!body || typeof body !== "object") {
    return json(res, 400, { error: "malformed request" });
  }

  const { execution_id: id, workspace_token: workspaceToken } = body;

  if (typeof id !== "string" || !EXECUTION_ID_RE.test(id)) {
    return json(res, 400, { error: "invalid execution_id" });
  }

  if (typeof workspaceToken !== "string" || !TOKEN_RE.test(workspaceToken)) {
    return json(res, 400, { error: "invalid workspace_token" });
  }

  const session = WORKSPACE_SESSIONS.get(workspaceToken);
  if (!session) {
    return json(res, 404, { accepted: false, error: "unknown workspace session" });
  }

  if (session.state !== "ready") {
    return json(res, 409, { accepted: false, error: "workspace session is not ready" });
  }

  const active = ACTIVE_EXECUTIONS.get(id);
  if (active) {
    if (active.workspaceToken !== workspaceToken) {
      return json(res, 403, { accepted: false, error: "execution belongs to another workspace" });
    }

    if (active.state === "unresolved") {
      return json(res, 409, {
        accepted: false,
        state: "unresolved",
        error: "execution termination is not confirmed",
        execution_id: id,
      });
    }

    if (active.state !== "running") {
      return json(res, 409, { accepted: false, error: "execution is not cancellable" });
    }

    active.cancel();

    return json(res, 202, {
      accepted: true,
      state: "cancellation_requested",
      cancellation_requested: true,
      execution_id: id,
    });
  }

  const reservation = EXECUTION_ID_RECORDS.get(id);
  if (reservation) {
    if (reservation.workspaceToken !== workspaceToken) {
      return json(res, 403, { accepted: false, error: "execution belongs to another workspace" });
    }

    if (reservation.state !== "reserved") {
      return json(res, 409, {
        accepted: false,
        state: "not_running",
        error: "execution has already started or completed",
        execution_id: id,
      });
    }
  }

  if (!rememberPendingCancellation(id, workspaceToken)) {
    return json(res, 429, {
      accepted: false,
      error: "pending cancellation capacity reached or ownership conflict",
    });
  }

  return json(res, 202, {
    accepted: true,
    state: "cancellation_pending",
    cancellation_pending: true,
    execution_id: id,
  });
}
async function handleExec(req, res) {
  if (shuttingDown) return json(res, 503, { error: "bridge is shutting down" });
  if (rateLimited()) return json(res, 429, { error: "rate limit exceeded -> slow down" });

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: "invalid JSON body" });
  }

  if (shuttingDown) return json(res, 503, { error: "bridge is shutting down" });

  const tool = body.tool;
  const args = Array.isArray(body.args) ? body.args : null;
  if (!tool || !TOOL_OPS[tool]) return json(res, 403, { error: `tool not allowlisted: ${String(tool).slice(0, 40)}` });
  if (!args || args.length === 0) return json(res, 400, { error: "args must be a non-empty array" });

  const operation = args[0];
  if (typeof operation !== "string" || !TOOL_OPS[tool].includes(operation)) {
    return json(res, 403, { error: `operation not allowlisted: ${tool} ${String(operation).slice(0, 40)}` });
  }

  let argv;
  let scriptName = null;
  try {
    if (tool === "node" && operation === "-e") {
      // Trusted-script gate: the script text must hash to a registered entry;
      // the server then runs its OWN canonical copy.
      const presented = args[1];
      if (typeof presented !== "string") return json(res, 400, { error: "node -e requires exactly one trusted script argument" });
      const hash = crypto.createHash("sha256").update(presented).digest("hex");
      const entry = TRUSTED.get(hash);
      if (!entry) return json(res, 403, { error: "script is not a registered trusted script -> rejected" });
      const rest = args.slice(2).map(validateArg);
      if (entry.urlArg) {
        if (rest.length !== 1 || !LOCAL_URL.test(rest[0])) {
          return json(res, 403, { error: "script URL argument must be a local http(s)://localhost|127.0.0.1 address" });
        }
      } else if (rest.length !== 0) {
        return json(res, 400, { error: `${entry.name} accepts no arguments` });
      }
      argv = ["-e", entry.text, ...rest];
      scriptName = entry.name;
    } else {
      argv = args.map(validateArg);
    }
  } catch (e) {
    return json(res, 400, { error: e.message });
  }

  let timeoutMs = Number(body.timeout_ms);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = DEFAULT_TIMEOUT_MS;
  timeoutMs = Math.min(timeoutMs, MAX_TIMEOUT_MS);

  // Validate the workspace token before reserving an execution ID.
  const wsToken = body.workspace_token;
  if (typeof wsToken !== "string" || !TOKEN_RE.test(wsToken)) {
    return json(res, 403, { error: "workspace_token is required and must be a valid token" });
  }
  // Bind execution to a materialized workspace session. The workspace token
  // is independent of the global bridge Authorization token: auth proves the
  // caller is this page, the workspace token scopes execution to one session.
  const wsSession = WORKSPACE_SESSIONS.get(wsToken);
  if (!wsSession) return json(res, 403, { error: "unknown workspace session" });
  if (wsSession.state !== "ready" || !wsSession.dir) {
    return json(res, 403, { error: "workspace session is not ready for execution" });
  }
  const wsRoot = await fsp.realpath(wsSession.dir).catch(() => null);
  if (!wsRoot) return json(res, 403, { error: "workspace session directory is unavailable" });

  let cwd;
  if (body.cwd === null || body.cwd === undefined || body.cwd === "") {
    cwd = wsRoot;
  } else {
    if (typeof body.cwd !== "string") return json(res, 400, { error: "cwd must be a string" });
    const candidate = path.resolve(wsRoot, body.cwd);
    const realCandidate = await fsp.realpath(candidate).catch(() => null);
    if (!realCandidate) return json(res, 400, { error: "cwd does not exist" });
    if (realCandidate !== wsRoot && !realCandidate.startsWith(wsRoot + path.sep)) {
      return json(res, 403, { error: "cwd is outside the workspace session boundary" });
    }
    cwd = realCandidate;
  }

  if (shuttingDown) return json(res, 503, { error: "bridge is shutting down" });

  if (WORKSPACE_SESSIONS.get(wsToken) !== wsSession || wsSession.state !== "ready") {
    return json(res, 409, { error: "workspace session changed before execution start" });
  }

  // Reserve only after workspace and cwd validation. No await occurs between
  // reservation, pending-cancellation consumption, and marking the ID started.
  const executionId = body.execution_id;
  const reservation = reserveExecutionId(executionId, wsToken);
  if (!reservation.ok) {
    return json(res, 409, { error: reservation.error });
  }
  // A cancellation may have arrived while workspace validation was awaiting
  // filesystem operations. Do not start a process if that request is pending.
  if (consumePendingCancellation(executionId, wsToken)) {
    const result = {
      exit_code: 130,
      stdout: "",
      stderr: "execution cancelled before process start",
      duration_ms: 0,
      timed_out: false,
      cancelled: true,
      termination_confirmed: true,
      termination_error: null,
      execution_id: executionId,
    };

    if (!storeExecutionResult(executionId, wsToken, result)) {
      return json(res, 500, { error: "could not retain execution result" });
    }

    return json(res, 200, result);
  }

  if (!markExecutionIdStarted(executionId)) {
    return json(res, 409, { error: "execution reservation is no longer valid" });
  }

  const t0 = Date.now();
  const result = await runCommand(executionId, tool, argv, timeoutMs, cwd, wsToken);
  console.log(
    `[nexus-bridge] ${new Date().toISOString()} tool=${tool} op=${operation}${scriptName ? ` script=${scriptName}` : ""} ` +
      `exit=${result.exit_code} ${result.duration_ms}ms${result.timed_out ? " TIMED_OUT" : ""}`,
  );

  if (!storeExecutionResult(executionId, wsToken, result)) {
    return json(res, 500, { error: "could not retain execution result" });
  }

  return json(res, 200, result);
}

async function handleExecutionResult(req, res) {
  if (rateLimited()) return json(res, 429, { error: "rate limit exceeded -> slow down" });

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: "invalid JSON body" });
  }

  if (!body || typeof body !== "object") {
    return json(res, 400, { error: "malformed request" });
  }

  const id = body.execution_id;
  const workspaceToken = body.workspace_token;

  if (typeof id !== "string" || !EXECUTION_ID_RE.test(id)) {
    return json(res, 400, { error: "invalid execution_id" });
  }

  if (typeof workspaceToken !== "string" || !TOKEN_RE.test(workspaceToken)) {
    return json(res, 400, { error: "invalid workspace_token" });
  }

  pruneExecutionIdRecords();
  const record = EXECUTION_ID_RECORDS.get(id);

  if (!record) {
    return json(res, 404, { state: "unknown_or_expired", error: "execution result not found" });
  }

  if (record.workspaceToken !== workspaceToken) {
    return json(res, 403, { error: "execution belongs to another workspace" });
  }

  if (record.state !== "completed" || !record.result) {
    return json(res, 202, {
      state: record.state,
      execution_id: id,
    });
  }

  const active = ACTIVE_EXECUTIONS.get(id);

  return json(res, 200, {
    state: "completed",
    execution_id: id,
    active_state: active ? active.state : null,
    result: record.result,
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, ALLOWED_ORIGIN);

    if (url.pathname.startsWith("/v1/")) {
      if (!authorized(req)) {
        console.log(`[nexus-bridge] rejected unauthorized ${req.method} ${url.pathname} origin=${req.headers.origin ?? "-"} host=${req.headers.host ?? "-"}`);
        return json(res, 401, { error: "unauthorized" });
      }
      if (req.method === "GET" && url.pathname === "/v1/status") {
        return json(res, 200, {
          service: "nexus-host-bridge",
          version: "1.0.0",
          platform: process.platform,
          workspace: WORKSPACE,
          port: PORT,
          uptime_s: Math.round(process.uptime()),
          trusted_scripts: [...TRUSTED.values()].map((s) => s.name),
          unresolved_executions: [...ACTIVE_EXECUTIONS.values()].filter((e) => e?.state === "unresolved").length,
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/cancel") {
        return await handleCancel(req, res);
      }
      if (req.method === "POST" && url.pathname === "/v1/admin/clear-unresolved") {
        const expectedAdminToken = process.env.NEXUS_BRIDGE_ADMIN_TOKEN;
        if (!expectedAdminToken || req.headers["x-admin-token"] !== expectedAdminToken) {
          return json(res, 403, { error: "admin token required" });
        }
        if (rateLimited()) return json(res, 429, { error: "rate limit exceeded -> slow down" });
        let body;
        try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "invalid JSON body" }); }
        if (!body || typeof body !== "object") return json(res, 400, { error: "malformed request" });
        if (body.confirm_verified !== true) {
          return json(res, 400, {
            error: "confirm_verified must be true; only call after manually verifying the process tree has exited",
          });
        }
        const token = body.workspace_token;
        if (typeof token !== "string" || !TOKEN_RE.test(token)) {
          return json(res, 400, { error: "workspace_token is required" });
        }
        const result = clearVerifiedUnresolvedExecutions(token);
        if (!result.ok) {
          return json(res, 400, { error: result.error });
        }
        const session = WORKSPACE_SESSIONS.get(token);
        return json(res, 200, {
          cleared: result.cleared,
          ids: result.ids,
          workspace_token: token,
          workspace_state: session ? session.state : null,
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/execution/result") {
        return await handleExecutionResult(req, res);
      }
      if (req.method === "POST" && url.pathname === "/v1/exec") {
        return await handleExec(req, res);
      }
      if (req.method === "POST" && url.pathname === "/v1/workspace/materialize") {
        return await handleWorkspaceMaterialize(req, res);
      }
      if (req.method === "POST" && url.pathname === "/v1/workspace/cleanup") {
        return await handleWorkspaceCleanup(req, res);
      }
      return json(res, 404, { error: "unknown endpoint" });
    }

    // Static serving of the built NEXUS UI (same origin as the bridge).
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
    let file = path.normalize(path.join(DIST, url.pathname === "/" ? "index.html" : url.pathname));
    if (!file.startsWith(DIST + path.sep) && file !== DIST) return json(res, 403, { error: "forbidden" });
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, "index.html"); // SPA fallback
    let content = fs.readFileSync(file);
    if (file.endsWith("index.html")) {
      const html = content.toString("utf8");
      content = html.replace("</head>", shimHtml() + "\n</head>");
    }
    const bodyBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": file.endsWith("index.html") ? "no-store" : "public, max-age=300",
      "Content-Length": bodyBuf.length,
    });
    res.end(req.method === "HEAD" ? undefined : bodyBuf);
  } catch (e) {
    return json(res, 500, { error: "internal bridge error" });
  }
});

if (!fs.existsSync(path.join(DIST, "index.html"))) {
  console.error("[nexus-bridge] dist/index.html not found -> run `npm run build` first.");
  process.exit(1);
}

process.title = "nexus-host-bridge";

/* Create only this process-owned root. Existing paths are never recursively deleted. */
try {
  fs.mkdirSync(SESSION_TMP_ROOT, { recursive: false });

} catch (e) {
  console.error("[nexus-bridge] FATAL: cannot initialize workspace temp root: " + e.message);
  process.exit(1);
}

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error("[nexus-bridge] FATAL: port " + PORT + " is already in use on 127.0.0.1.");
    console.error("[nexus-bridge]   Close the process using it, or start with a different port:");
    console.error("[nexus-bridge]     $env:NEXUS_BRIDGE_PORT=3001; node scripts/nexus-host-bridge.mjs");
    console.error("[nexus-bridge]   (The NEXUS UI must then be opened from the SAME port the bridge serves.)");
  } else if (err.code === "EACCES") {
    console.error("[nexus-bridge] FATAL: permission denied binding 127.0.0.1:" + PORT + ".");
  } else {
    console.error("[nexus-bridge] FATAL: " + (err.message || err.code || "unknown server error"));
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  // Verifiable startup contract -> the exact lines the operator checks for.
  console.log("NEXUS HostBridge");
  console.log(`Listening: http://127.0.0.1:${PORT}`);
  console.log(`Origin:    ${ALLOWED_ORIGIN}`);
  console.log("Status:    READY");
  console.log("----");
  console.log(`[nexus-bridge] node ${process.version} -> platform ${process.platform} -> workspace ${WORKSPACE}`);
  console.log(`[nexus-bridge] bind: ${HOST}:${PORT} (loopback only -> never 0.0.0.0)`);
  console.log(`[nexus-bridge] trusted scripts: ${[...TRUSTED.values()].map((s) => s.name).join(", ")}`);
  console.log("[nexus-bridge] session token is per-boot, injected only into the served page");
  console.log("[nexus-bridge] next: open " + ALLOWED_ORIGIN + "/ -> Control Plane -> re-detect");
});

/* --------------------------- graceful shutdown --------------------------- */
async function gracefulShutdown(signal) {
  if (shuttingDown) {
    console.log("[nexus-bridge] shutdown already in progress; ignoring " + signal);
    return;
  }

  shuttingDown = true;
  console.log("[nexus-bridge] " + signal + " - beginning coordinated shutdown");

  const serverClosed = new Promise((resolve) => {
    try {
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    } catch (error) {
      console.error("[nexus-bridge] HTTP close error:", error?.message || error);
      resolve();
    }
  });

  // Request cancellation, but never interpret the request itself as proof
  // that the process or its descendants have terminated.
  for (const [id, execution] of ACTIVE_EXECUTIONS) {
    if (execution && execution.state === "running" && typeof execution.cancel === "function") {
      console.log("[nexus-bridge] requesting cancellation of execution " + id);
      try {
        execution.cancel();
      } catch (error) {
        console.error("[nexus-bridge] cancellation request failed for " + id + ":", error?.message || error);
      }
    }
  }

  // Wait for execution handlers and materialization handlers to settle.
  // Unresolved executions are deliberately retained rather than treated
  // as successfully terminated.
  while (
    [...ACTIVE_EXECUTIONS.values()].some((execution) => execution?.state === "running") ||
    [...WORKSPACE_SESSIONS.values()].some(
      (session) => session?.state === "materializing" || session?.state === "cleaning"
    )
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // Remove only sessions that have no active or unresolved execution owner.
  for (const [token, session] of WORKSPACE_SESSIONS) {
    const owned = [...ACTIVE_EXECUTIONS.entries()].filter(
      ([, execution]) => execution?.workspaceToken === token
    );

    if (owned.length > 0) {
      const ids = owned.map(([id]) => id);
      console.error(
        "[nexus-bridge] PRESERVING workspace " + (session?.dir || "<unknown>") +
        " because execution termination remains unresolved: " + ids.join(", ")
      );
      continue;
    }

    if (session?.dir) {
      try {
        await fsp.rm(session.dir, { recursive: true, force: true });
        console.log("[nexus-bridge] removed workspace " + session.dir);
      } catch (error) {
        console.error(
          "[nexus-bridge] workspace cleanup failed; preserving path " +
          session.dir + ": " + (error?.message || error)
        );
      }
    }

    WORKSPACE_SESSIONS.delete(token);
  }

  await serverClosed;

  const unresolved = [...ACTIVE_EXECUTIONS.entries()]
    .filter(([, execution]) => execution?.state === "unresolved")
    .map(([id]) => id);

  if (unresolved.length > 0) {
    console.error(
      "[nexus-bridge] shutdown completed with unresolved executions: " +
      unresolved.join(", ")
    );
  } else {
    console.log("[nexus-bridge] shutdown completed without unresolved executions");
  }

  // Do not force process.exit(): allow Node to finish naturally after
  // outstanding handles and child processes have actually settled.
}

process.on("SIGINT",  () => void gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
