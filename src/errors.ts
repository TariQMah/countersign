/** An error with a stable machine-readable code, used across services and the CLI. */
export class PlatformError extends Error {
  constructor(
    public readonly code: string,
    detail: string = code,
    options?: { cause?: unknown },
  ) {
    super(detail, options);
    this.name = 'PlatformError';
  }
}

export function errorCode(e: unknown): string {
  if (
    e &&
    typeof e === 'object' &&
    'code' in e &&
    typeof (e as { code: unknown }).code === 'string'
  )
    return (e as { code: string }).code;
  return 'internal_error';
}
