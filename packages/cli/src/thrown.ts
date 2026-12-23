/** The message of a thrown value, whatever was thrown. */
export function thrownMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
