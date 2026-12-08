export type CreditRecoveryAction = "increase_overage_limit" | "view_plans" | "contact_support";

export interface CreditRecovery {
  creditsRequired: number;
  creditsAvailable: number | null;
  creditShortfall: number;
  recoveryAction: CreditRecoveryAction | null;
  recoveryUrl: string | null;
  provisioningState: CreditProvisioningState | null;
  provisioningDeadline: number | null;
}

export interface CreditRecoveryWire {
  credits_required?: number;
  credits_available?: number | null;
  credit_shortfall?: number;
  recovery_action?: CreditRecoveryAction | null;
  recovery_url?: string | null;
  provisioning_state?: CreditProvisioningState | null;
  provisioning_deadline?: number | null;
}

function isCreditRecoveryAction(value: unknown): value is CreditRecoveryAction {
  return (
    value === "increase_overage_limit" || value === "view_plans" || value === "contact_support"
  );
}

function isProvisioningState(value: unknown): value is CreditProvisioningState {
  return value === "ready" || value === "pending" || value === "stalled";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isOptionalProvisioningState(
  value: unknown,
): value is CreditProvisioningState | null | undefined {
  return value === undefined || value === null || isProvisioningState(value);
}

function isOptionalNullableNumber(value: unknown): value is number | null | undefined {
  return value === undefined || isNullableNumber(value);
}

export function mapCreditRecovery(raw: unknown): CreditRecovery | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const creditsRequired = Reflect.get(raw, "credits_required");
  const creditsAvailable = Reflect.get(raw, "credits_available");
  const creditShortfall = Reflect.get(raw, "credit_shortfall");
  const recoveryAction = Reflect.get(raw, "recovery_action");
  const recoveryUrl = Reflect.get(raw, "recovery_url");
  const provisioningState = Reflect.get(raw, "provisioning_state");
  const provisioningDeadline = Reflect.get(raw, "provisioning_deadline");
  if (typeof creditsRequired !== "number") return undefined;
  if (!isNullableNumber(creditsAvailable)) return undefined;
  if (typeof creditShortfall !== "number") return undefined;
  if (recoveryAction !== null && !isCreditRecoveryAction(recoveryAction)) return undefined;
  if (!isNullableString(recoveryUrl)) return undefined;
  if (!isOptionalProvisioningState(provisioningState)) return undefined;
  if (!isOptionalNullableNumber(provisioningDeadline)) return undefined;
  return {
    creditsRequired,
    creditsAvailable,
    creditShortfall,
    recoveryAction,
    recoveryUrl,
    provisioningState: provisioningState ?? null,
    provisioningDeadline: provisioningDeadline ?? null,
  };
}

export class MireloError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  /**
   * Path of the API endpoint that failed (e.g. `/v2/extend-audio/v1.6/jobs`).
   * Populated by `parseErrorResponse` for HTTP errors so callers can
   * surface diagnostics without having to instrument every call site.
   * Kept off the `message` so user-facing toasts that propagate
   * `error.message` don't leak internal paths.
   */
  readonly path: string | undefined;
  readonly recovery: CreditRecovery | undefined;

  constructor(
    message: string,
    code: string,
    httpStatus: number,
    path?: string,
    recovery?: CreditRecovery,
  ) {
    super(message);
    this.name = "MireloError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.path = path;
    this.recovery = recovery;
  }
}

export type CreditProvisioningState = "ready" | "pending" | "stalled";
export type BillingMode = "metered" | "unmetered";
