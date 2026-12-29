// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
/**
 * API response contracts shared with the portal (and SDKs that read API responses).
 *
 * Rules for every file in this folder:
 *  - Type-only: no runtime code and no imports from outside this folder. The files are copied
 *    as they are into platform/portal/src/app/contracts by scripts/sync-contracts.mjs.
 *  - The shapes describe what the API sends on the wire (after JSON.stringify): dates are ISO
 *    strings, and a field is listed only when a handler really sends it.
 *  - Handlers check their bodies with `contract<T>()` (platform/api/src/lib/contract.ts), so a
 *    field removed from a response breaks the API build, and a field the portal reads that the
 *    API never sends breaks the portal build.
 */

/** An ISO 8601 timestamp (a `Date` on the API side becomes one in JSON). */
export type IsoDate = string;

/** The usual error body: `{ error }`, sometimes with a machine-readable `code`. */
export interface ErrorBody {
  error: string;
  code?: string;
}

/** `{ success: true, message }` acknowledgements. */
export interface SuccessMessage {
  success: boolean;
  message?: string;
}
