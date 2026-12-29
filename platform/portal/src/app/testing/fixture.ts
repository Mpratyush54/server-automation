/**
 * Test data typed by an API contract (src/app/contracts). Every field is optional, so a test
 * only writes what it needs, but each name and type must exist in the contract: a mock cannot
 * use a field the API never sends.
 */
export type Fixture<T> =
  T extends readonly (infer U)[] ? Fixture<U>[]
    : T extends object ? { [K in keyof T]?: Fixture<T[K]> }
      : T;

export function asContract<T>(value: Fixture<T>): T {
  return value as T;
}
