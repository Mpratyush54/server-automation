/**
 * Compile-time check of a response body against its contract (src/contracts). The value is
 * returned unchanged: `res.json(contract<DeploymentDto[]>(rows))`.
 *
 * A contract describes JSON, where a Date is an ISO string, so a `string` field also accepts a
 * Date here. Everything else must match: a missing or renamed field fails the API build.
 */
export type Encodable<T> =
  T extends string ? T | Date
    : T extends number | boolean | null | undefined ? T
      : T extends readonly (infer U)[] ? Encodable<U>[]
        : T extends object ? { [K in keyof T]: Encodable<T[K]> }
          : T;

export function contract<T>(body: Encodable<T>): Encodable<T> {
  return body;
}
