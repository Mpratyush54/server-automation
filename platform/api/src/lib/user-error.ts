/** An error whose message can be shown to people as-is (no provider or cluster detail). */
export class UserFacingError extends Error {
  readonly userFacing = true;
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/**
 * The text and HTTP status to answer for an error people may read, else null. Errors carry either
 * `userFacing` (the message is safe) or a separate `userMessage`. Checked by shape, not class, so
 * module mocks in tests do not change the answer.
 */
export function userFacing(err: unknown): { message: string; status: number } | null {
  const e = err as { userFacing?: unknown; userMessage?: unknown; message?: unknown; status?: unknown } | null;
  if (!e || typeof e !== 'object') return null;
  const status = Number(e.status) >= 400 && Number(e.status) < 600 ? Number(e.status) : 400;
  if (typeof e.userMessage === 'string' && e.userMessage) return { message: e.userMessage, status };
  if (e.userFacing === true && typeof e.message === 'string' && e.message) return { message: e.message, status };
  return null;
}
