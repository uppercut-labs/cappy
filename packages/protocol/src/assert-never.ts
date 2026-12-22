/** Ends a switch over an owned union, so a variant nobody handles fails the type check. */
export function assertNever(_value: never): never {
  throw new Error("Unexpected union variant");
}
