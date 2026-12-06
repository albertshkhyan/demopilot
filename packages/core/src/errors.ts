export type DemoPilotErrorCode =
  | 'PLAN_UNSUPPORTED_PROJECT'
  | 'PLAN_NO_LAUNCH_SCRIPT'
  | 'PLAN_UNKNOWN_SCRIPT'
  | 'PLAN_NO_PORT'
  | 'PLAN_INVALID_OPTION'
  | 'PLAN_CHANGED'
  | 'APPROVAL_REJECTED'
  | 'EXECUTABLE_NOT_FOUND'
  | 'PORT_IN_USE'
  | 'PROCESS_EXITED'
  | 'STARTUP_TIMEOUT'
  | 'CAPTURE_FAILED'
  | 'UNSUPPORTED_PLATFORM'
  | 'SANDBOX_UNAVAILABLE'
  | 'SANDBOX_FAILED'
  | 'CONFIG_INVALID'
  | 'CONFIG_EXISTS'
  | 'AI_NOT_CONFIGURED'
  | 'AI_PROVIDER_FAILED'
  | 'AI_OUTPUT_INVALID'
  | 'COMPOSE_UNAVAILABLE'
  | 'COMPOSE_INVALID'
  | 'COMPOSE_FAILED'
  | 'NARRATION_UNAVAILABLE'
  | 'NARRATION_FAILED';

/** Predictable, user-facing error with a stable machine-readable code. */
export class DemoPilotError extends Error {
  constructor(
    readonly code: DemoPilotErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'DemoPilotError';
  }
}
