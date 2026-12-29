/**
 * Turn a crash the framework caught (React ErrorBoundary / Angular ErrorHandler)
 * into an error event for `POST /api/sdk/errors`, so it shows on the Errors page.
 * The API parses `stack` into frames when `frames` is empty.
 *
 * NOTE: shared verbatim between sdk-react and sdk-angular.
 */
import type { ErrorEvent } from './error-event';

export interface CrashEventOptions {
  environment?: string;
  release?: string;
  redact: (text: string) => string;
}

export function crashErrorEvent(error: unknown, opts: CrashEventOptions): ErrorEvent & { stack?: string } {
  const err = (error && typeof error === 'object' ? error : {}) as { name?: unknown; message?: unknown; stack?: unknown };
  const message = opts.redact(String((err.message as string) || (typeof error === 'string' ? error : '') || 'Unknown error')).slice(0, 8000);
  const stack = typeof err.stack === 'string' ? opts.redact(err.stack).slice(0, 65536) : undefined;
  const eventId = (globalThis as any).crypto?.randomUUID?.();
  return {
    ...(eventId ? { eventId } : {}),
    type: String(err.name || 'Error').slice(0, 200),
    message: message || 'Unknown error',
    frames: [],
    ...(stack ? { stack } : {}),
    release: (opts.release || 'unknown').slice(0, 200),
    environment: (opts.environment || 'production').slice(0, 100),
  };
}
