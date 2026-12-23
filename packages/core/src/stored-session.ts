import type { z } from "zod";
import { SESSION_SCHEMA_VERSION, type Session, sessionSchema } from "./domain.js";
import { isRecord } from "./is-record.js";
import { sessionV1Schema } from "./session-v1.js";

type ReadSession = { readonly kind: "read"; readonly session: Session };
/** Written by a later Cappy, in a form this one does not know. */
type NewerSession = { readonly kind: "newer"; readonly schemaVersion: number };
type InvalidSession = { readonly kind: "invalid"; readonly reason: string };

/** What the contents of a `session.json` are. */
export type StoredSession = ReadSession | NewerSession | InvalidSession;

/** Read the contents of a `session.json` in any version so far. A version 1 session comes back as a version 2 one. */
export function parseStoredSession(value: unknown): StoredSession {
  const version: unknown = isRecord(value) ? value["schemaVersion"] : undefined;
  if (typeof version === "number" && version > SESSION_SCHEMA_VERSION) {
    return { kind: "newer", schemaVersion: version };
  }
  const parsed: z.ZodSafeParseResult<Session> = (version === 1 ? sessionV1Schema : sessionSchema).safeParse(value);
  return parsed.success ? { kind: "read", session: parsed.data } : { kind: "invalid", reason: parsed.error.message };
}
