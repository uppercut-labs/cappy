/** The `code` that a filesystem or process error carries, such as `ENOENT`, if the thrown value has one. */
export function errorCode(cause: unknown): string | undefined {
  return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
}

/** The message of a thrown value, whatever was thrown. */
export function thrownMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
