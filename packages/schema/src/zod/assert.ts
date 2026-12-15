/**
 * Compile-time checks that keep Zod payload schemas aligned with the Drizzle tables.
 * `Assert<...>` fails to compile when a column is added to a table but not to its schema
 * (or vice versa), and when a validated payload could not be inserted into the table.
 */
export type Assert<T extends true> = T;
export type Extends<A, B> = [A] extends [B] ? true : false;
export type SameKeys<A, B> = [keyof A] extends [keyof B]
  ? [keyof B] extends [keyof A]
    ? true
    : false
  : false;
