/** An error with an HTTP status and a stable code, rendered as { error: { code, message } }. */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: readonly string[] | undefined;

  constructor(statusCode: number, code: string, message: string, details?: readonly string[]) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
