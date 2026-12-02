// Phase 310: independent deployment-activation status policy.
//
// Deployment execution and traffic activation are separate lifecycles.
// release_deployment_intents owns deployment execution outcomes.
// deployment_activations owns traffic activation outcomes.
//
// Do not import these statuses into ReleaseIntentStatus.

export type DeploymentActivationStatus =
  | "ACTIVATION_REQUESTED"
  | "ACTIVATING"
  | "TRAFFIC_CUTOVER"
  | "POST_ACTIVATION_HEALTH_CHECK"
  | "ACTIVE"
  | "HEALTH_DEGRADED"
  | "ACTIVATION_FAILED"
  | "RECONCILIATION_REQUIRED"
  | "BLOCKED"
  | "CANCELLED"
  | "ROLLBACK_REQUESTED"
  | "ROLLING_BACK"
  | "TRAFFIC_RESTORED"
  | "POST_ROLLBACK_HEALTH_CHECK"
  | "ROLLBACK_COMPLETED"
  | "ROLLBACK_FAILED";

/**
 * Terminal outcomes for one activation attempt.
 *
 * ACTIVE is deliberately NOT terminal: it may become HEALTH_DEGRADED
 * or enter ROLLBACK_REQUESTED.
 *
 * BLOCKED is terminal for this attempt. A new attempt requires a new
 * activation record.
 */
export const TERMINAL_ACTIVATION_STATUSES = Object.freeze([
  "ACTIVATION_FAILED",
  "BLOCKED",
  "CANCELLED",
  "ROLLBACK_COMPLETED",
  "ROLLBACK_FAILED",
] as const satisfies readonly DeploymentActivationStatus[]);

/**
 * States eligible for supervisor recovery or explicit reconciliation.
 *
 * RECONCILIATION_REQUIRED must never be blindly replayed. The provider
 * outcome must be established before a further transition is selected.
 */
export const RECOVERABLE_ACTIVATION_STATUSES = Object.freeze([
  "ACTIVATION_REQUESTED",
  "ACTIVATING",
  "TRAFFIC_CUTOVER",
  "POST_ACTIVATION_HEALTH_CHECK",
  "ACTIVE",
  "HEALTH_DEGRADED",
  "ROLLBACK_REQUESTED",
  "ROLLING_BACK",
  "TRAFFIC_RESTORED",
  "POST_ROLLBACK_HEALTH_CHECK",
  "RECONCILIATION_REQUIRED",
] as const satisfies readonly DeploymentActivationStatus[]);

/**
 * Fail-closed states. These must not be automatically advanced.
 */
export const FAIL_CLOSED_ACTIVATION_STATUSES = Object.freeze([
  "BLOCKED",
] as const satisfies readonly DeploymentActivationStatus[]);

/**
 * Explicit legal transitions.
 *
 * HEALTH_DEGRADED -> ACTIVE is permitted by this policy only.
 * The caller/store MUST additionally require fresh positive health evidence.
 *
 * RECONCILIATION_REQUIRED transitions require explicit reconciliation
 * evidence and must not trigger blind provider-operation replay.
 */
export const LEGAL_ACTIVATION_TRANSITIONS: Readonly<
  Record<DeploymentActivationStatus, readonly DeploymentActivationStatus[]>
> = Object.freeze({
  ACTIVATION_REQUESTED: [
    "ACTIVATING",
    "BLOCKED",
    "CANCELLED",
    "RECONCILIATION_REQUIRED",
  ],

  ACTIVATING: [
    "TRAFFIC_CUTOVER",
    "ACTIVATION_FAILED",
    "RECONCILIATION_REQUIRED",
    "BLOCKED",
    "CANCELLED",
  ],

  TRAFFIC_CUTOVER: [
    "POST_ACTIVATION_HEALTH_CHECK",
    "ACTIVATION_FAILED",
    "RECONCILIATION_REQUIRED",
    "BLOCKED",
  ],

  POST_ACTIVATION_HEALTH_CHECK: [
    "ACTIVE",
    "ACTIVATION_FAILED",
    "RECONCILIATION_REQUIRED",
    "BLOCKED",
  ],

  ACTIVE: [
    "HEALTH_DEGRADED",
    "ROLLBACK_REQUESTED",
  ],

  HEALTH_DEGRADED: [
    "ACTIVE",
    "ROLLBACK_REQUESTED",
    "ACTIVATION_FAILED",
    "RECONCILIATION_REQUIRED",
  ],

  ROLLBACK_REQUESTED: [
    "ROLLING_BACK",
    "ROLLBACK_FAILED",
    "RECONCILIATION_REQUIRED",
    "BLOCKED",
  ],

  ROLLING_BACK: [
    "TRAFFIC_RESTORED",
    "ROLLBACK_FAILED",
    "RECONCILIATION_REQUIRED",
    "BLOCKED",
  ],

  TRAFFIC_RESTORED: [
    "POST_ROLLBACK_HEALTH_CHECK",
    "ROLLBACK_FAILED",
    "RECONCILIATION_REQUIRED",
  ],

  POST_ROLLBACK_HEALTH_CHECK: [
    "ROLLBACK_COMPLETED",
    "ROLLBACK_FAILED",
    "RECONCILIATION_REQUIRED",
  ],

  ACTIVATION_FAILED: [],
  BLOCKED: [],
  CANCELLED: [],
  ROLLBACK_COMPLETED: [],
  ROLLBACK_FAILED: [],

  RECONCILIATION_REQUIRED: [
    "ACTIVE",
    "ACTIVATION_FAILED",
    "ROLLBACK_COMPLETED",
    "ROLLBACK_FAILED",
    "BLOCKED",
  ],
});

const TERMINAL = new Set<string>(TERMINAL_ACTIVATION_STATUSES);
const RECOVERABLE = new Set<string>(RECOVERABLE_ACTIVATION_STATUSES);
const FAIL_CLOSED = new Set<string>(FAIL_CLOSED_ACTIVATION_STATUSES);

export const isTerminalActivationStatus = (status: string): boolean =>
  TERMINAL.has(status);

export const isRecoverableActivationStatus = (status: string): boolean =>
  RECOVERABLE.has(status);

export const isFailClosedActivationStatus = (status: string): boolean =>
  FAIL_CLOSED.has(status);

/** True only when the transition is explicitly permitted. */
export function isLegalActivationTransition(
  from: DeploymentActivationStatus,
  to: DeploymentActivationStatus,
): boolean {
  return LEGAL_ACTIVATION_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Thrown when a requested activation transition violates the policy. */
export class IllegalActivationTransitionError extends Error {
  constructor(
    public readonly from: DeploymentActivationStatus,
    public readonly to: DeploymentActivationStatus,
  ) {
    super(`illegal activation transition: ${from} -> ${to}`);
    this.name = "IllegalActivationTransitionError";
  }
}
