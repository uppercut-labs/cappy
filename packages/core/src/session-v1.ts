import { z } from "zod";
import { capabilitySetSchema } from "./capabilities.js";
import {
  SESSION_SCHEMA_VERSION,
  type Session,
  type SessionOrigin,
  type SessionState,
  adapterIdentitySchema,
  replayEnvelopeSchema,
  scenarioParametersSchema,
} from "./domain.js";

/*
 * The session file of Cappy 1.x. Cappy still reads it and never writes it.
 */

const nonEmpty: z.ZodString = z.string().min(1);
const isoTimestamp: z.ZodISODateTime = z.iso.datetime({ offset: true });

const sessionV1FieldsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: nonEmpty,
  projectId: nonEmpty,
  origin: z.enum(["scenario", "freeform"]),
  scenario: z.strictObject({ id: nonEmpty, parameters: scenarioParametersSchema.default({}) }).optional(),
  startedAt: isoTimestamp,
  endedAt: isoTimestamp.optional(),
  adapter: adapterIdentitySchema,
  gameBuild: nonEmpty.optional(),
  capabilities: capabilitySetSchema,
  replay: replayEnvelopeSchema.optional(),
  status: z.enum(["active", "completed", "failed", "cancelled"]),
  correlationId: nonEmpty,
});
type SessionV1Fields = z.output<typeof sessionV1FieldsSchema>;

/** The origin as version 2 names it, or undefined when the scenario is missing or does not belong there. */
function originOf({ origin, scenario }: SessionV1Fields): SessionOrigin | undefined {
  if (origin === "freeform") {
    return scenario === undefined ? { kind: "freeform" } : undefined;
  }
  return scenario === undefined ? undefined : { kind: "scenario", id: scenario.id, parameters: scenario.parameters };
}

/**
 * The state as version 2 names it, or undefined for a finished session without
 * its end. An end time on an active session, or a replay on one that did not
 * complete, is left out: 1.x never wrote either.
 */
function stateOf({ status, endedAt, replay }: SessionV1Fields): SessionState | undefined {
  if (status === "active") {
    return { kind: "active" };
  }
  if (endedAt === undefined) {
    return undefined;
  }
  return status === "completed" ? { kind: "completed", endedAt, ...(replay === undefined ? {} : { replay }) } : { kind: status, endedAt };
}

/** Reads a version 1 session as a version 2 one, and refuses the combinations of fields that 1.x refused. */
export const sessionV1Schema = sessionV1FieldsSchema.transform(
  (stored: SessionV1Fields, ctx: z.RefinementCtx<SessionV1Fields>): Session => {
    const origin: SessionOrigin | undefined = originOf(stored);
    if (origin === undefined) {
      const message: string =
        stored.origin === "scenario" ? "scenario sessions must identify their scenario" : "freeform sessions have no scenario";
      ctx.addIssue({ code: "custom", path: ["scenario"], message });
    }
    const state: SessionState | undefined = stateOf(stored);
    if (state === undefined) {
      ctx.addIssue({ code: "custom", path: ["endedAt"], message: "finished sessions must record endedAt" });
    }
    if (origin === undefined || state === undefined) {
      return z.NEVER;
    }
    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: stored.id,
      projectId: stored.projectId,
      origin,
      startedAt: stored.startedAt,
      state,
      adapter: stored.adapter,
      ...(stored.gameBuild === undefined ? {} : { gameBuild: stored.gameBuild }),
      capabilities: stored.capabilities,
      correlationId: stored.correlationId,
    };
  },
);
