/** Reached only by a value outside the union a switch covers, so a new variant without a case fails the type check. */
export function assertNever(_value: never): never {
  throw new Error("Unexpected union variant");
}
