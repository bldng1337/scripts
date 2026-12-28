// Structured failures. Every code maps to one process exit code, so agents can
// branch on `$?` without parsing text.

export const EXIT = {
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  AUTH: 3,
  NOT_FOUND: 4,
  UNAVAILABLE: 5,
  TIMEOUT: 6,
  PROVIDER: 7,
  TRANSFER: 8,
  WATCH: 9,
} as const;

export type ErrorCode = Exclude<keyof typeof EXIT, "OK">;

export class GpuError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "GpuError";
  }

  toJSON() {
    return { code: this.code, message: this.message, ...this.details };
  }
}

export const usage = (msg: string) => new GpuError("USAGE", msg);
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function asGpuError(e: unknown): GpuError {
  return e instanceof GpuError ? e : new GpuError("FAILED", message(e));
}
