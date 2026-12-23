import { describe, expect, it } from "vitest";
import {
  type ReplayEnvelope,
  type Session,
  type SessionOrigin,
  type SessionState,
  type StoredSession,
  parseStoredSession,
  sessionSchema,
} from "@uppercut-labs/cappy-internal-core";

const now: string = "2026-12-22T12:00:00.000-06:00";
const replay: ReplayEnvelope = {
  path: "sessions/ses_1/replay.bin",
  bytes: 12,
  sha256: "a".repeat(64),
  format: "sim-inputs-v1",
  requiredCapabilities: ["replay"],
};

/** What every session holds, in both versions. */
const base = {
  id: "ses_1",
  projectId: "demo",
  startedAt: now,
  adapter: { name: "simulator", version: "0.1.0" },
  gameBuild: "build-1",
  capabilities: ["freeform_recording", "replay"],
  correlationId: "op_1",
};
const v1 = { ...base, schemaVersion: 1, origin: "freeform", status: "active" };
const v2 = { ...base, schemaVersion: 2, origin: { kind: "freeform" }, state: { kind: "active" } } satisfies Session;

const isRead = (value: unknown): boolean => parseStoredSession(value).kind === "read";

function read(value: unknown): Session {
  const stored: StoredSession = parseStoredSession(value);
  if (stored.kind !== "read") {
    throw new Error(`expected a readable session, got ${JSON.stringify(stored)}`);
  }
  return stored.session;
}

describe("session", () => {
  it.each<{ readonly origin: SessionOrigin; readonly state: SessionState }>([
    { origin: { kind: "freeform" }, state: { kind: "active" } },
    { origin: { kind: "freeform" }, state: { kind: "completed", endedAt: now, replay } },
    { origin: { kind: "scenario", id: "boss_intro", parameters: { difficulty: 2 } }, state: { kind: "completed", endedAt: now } },
    { origin: { kind: "scenario", id: "boss_intro", parameters: {} }, state: { kind: "failed", endedAt: now } },
    { origin: { kind: "freeform" }, state: { kind: "cancelled", endedAt: now } },
  ])("reads back what it writes: $origin.kind, $state.kind", (variant) => {
    const session: Session = { ...v2, ...variant };
    expect(sessionSchema.parse(session)).toEqual(session);
    expect(read(JSON.parse(JSON.stringify(session)))).toEqual(session);
  });

  it("cannot hold contradictory fields, in its type or in its file", () => {
    // @ts-expect-error -- an active session has not ended
    const endedWhileActive: SessionState = { kind: "active", endedAt: now };
    // @ts-expect-error -- a finished session records its end
    const finishedWithoutEnd: SessionState = { kind: "completed" };
    // @ts-expect-error -- only a completed session holds a replay
    const failedWithReplay: SessionState = { kind: "failed", endedAt: now, replay };
    for (const state of [endedWhileActive, finishedWithoutEnd, failedWithReplay]) {
      expect(isRead({ ...v2, state })).toBe(false);
    }
    // @ts-expect-error -- a scenario session identifies its scenario
    const unnamedScenario: SessionOrigin = { kind: "scenario" };
    // @ts-expect-error -- a freeform session has no scenario
    const freeformWithScenario: SessionOrigin = { kind: "freeform", id: "boss_intro", parameters: {} };
    for (const origin of [unnamedScenario, freeformWithScenario]) {
      expect(isRead({ ...v2, origin })).toBe(false);
    }
  });
});

describe("a version 1 session", () => {
  it.each([
    ["an active one", { status: "active" }, { state: { kind: "active" } }],
    ["a completed one", { status: "completed", endedAt: now }, { state: { kind: "completed", endedAt: now } }],
    ["one with a replay", { status: "completed", endedAt: now, replay }, { state: { kind: "completed", endedAt: now, replay } }],
    ["a failed one", { status: "failed", endedAt: now }, { state: { kind: "failed", endedAt: now } }],
    ["a cancelled one", { status: "cancelled", endedAt: now }, { state: { kind: "cancelled", endedAt: now } }],
    [
      "a scenario's",
      { origin: "scenario", scenario: { id: "boss_intro", parameters: { difficulty: 2 } } },
      { origin: { kind: "scenario", id: "boss_intro", parameters: { difficulty: 2 } } },
    ],
    [
      "a scenario's without parameters",
      { origin: "scenario", scenario: { id: "boss_intro" } },
      { origin: { kind: "scenario", id: "boss_intro", parameters: {} } },
    ],
  ])("reads as version 2: %s", (_name, stored, expected) => {
    expect(read({ ...v1, ...stored })).toEqual({ ...v2, ...expected });
  });

  it("leaves out a build it never had, and a replay's missing capabilities read as none", () => {
    const { gameBuild: _gameBuild, ...withoutBuild } = v1;
    expect(read(withoutBuild)).not.toHaveProperty("gameBuild");
    const { requiredCapabilities: _required, ...envelope } = replay;
    expect(read({ ...v1, status: "completed", endedAt: now, replay: envelope }).state).toMatchObject({
      replay: { requiredCapabilities: [] },
    });
  });

  it("ignores an end on an active session and a replay on one that did not complete", () => {
    expect(read({ ...v1, endedAt: now, replay }).state).toEqual({ kind: "active" });
    expect(read({ ...v1, status: "failed", endedAt: now, replay }).state).toEqual({ kind: "failed", endedAt: now });
    expect(read({ ...v1, status: "cancelled", endedAt: now, replay }).state).toEqual({ kind: "cancelled", endedAt: now });
  });

  it.each([
    ["a scenario session without its scenario", { origin: "scenario" }, "scenario sessions must identify their scenario"],
    ["a freeform session with a scenario", { scenario: { id: "boss_intro" } }, "freeform sessions have no scenario"],
    ["a finished session without its end", { status: "cancelled" }, "finished sessions must record endedAt"],
    ["an unknown field", { mood: "good" }, "mood"],
    ["an ID that is missing", { id: undefined }, "id"],
  ])("is refused as 1.x refused it: %s", (_name, stored, reason) => {
    expect(parseStoredSession({ ...v1, ...stored })).toEqual({ kind: "invalid", reason: expect.stringContaining(reason) });
  });
});

describe("a session file of another version", () => {
  it("is recognized as newer whatever it holds", () => {
    expect(parseStoredSession({ schemaVersion: 3, anything: true })).toEqual({ kind: "newer", schemaVersion: 3 });
  });

  it.each([null, "text", [], {}, { ...v2, schemaVersion: 0 }, { ...v2, schemaVersion: "3" }, { ...v1, schemaVersion: 2 }])(
    "is invalid when it is no version Cappy wrote: %j",
    (value) => {
      expect(parseStoredSession(value).kind).toBe("invalid");
    },
  );
});
