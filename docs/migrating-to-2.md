# Migrating to Cappy 2.0

Cappy 2.0.0 changes interfaces that scripts, agents and games read or call. This page gives the old and the new form of each change and says who is affected.

## Results say `kind`

**Who is affected:** anything that reads the output of a `--json` command or the result of a tool from the local MCP server, such as a script, a CI job or an agent's own wrapper. Exit codes, error codes, the text printed without `--json`, the config file, the capture and comparison manifests, timeline exports and the adapter protocol don't change here. Adapters and games need no change for it.

In the result envelope, `kind` replaces `ok`, and `schemaVersion` is 2:

| 1.x | 2.0 |
| --- | --- |
| `"schemaVersion": 1` | `"schemaVersion": 2` |
| `"ok": true` | `"kind": "succeeded"` |
| `"ok": false` | `"kind": "failed"` |

A command that succeeded, in 1.x:

```json
{
  "schemaVersion": 1,
  "command": "run",
  "correlationId": "op_…",
  "ok": true,
  "data": { },
  "warnings": []
}
```

In 2.0:

```json
{
  "schemaVersion": 2,
  "command": "run",
  "correlationId": "op_…",
  "kind": "succeeded",
  "data": { },
  "warnings": []
}
```

A command that failed, in 1.x:

```json
{
  "schemaVersion": 1,
  "command": "replay",
  "correlationId": "op_…",
  "ok": false,
  "error": { "code": "SESSION_NOT_FOUND", "message": "…", "operation": "replay" },
  "warnings": []
}
```

In 2.0:

```json
{
  "schemaVersion": 2,
  "command": "replay",
  "correlationId": "op_…",
  "kind": "failed",
  "error": { "code": "SESSION_NOT_FOUND", "message": "…", "operation": "replay" },
  "warnings": []
}
```

- There is no `ok` key any more, so a check such as `!result.ok` is true for every 2.0 result, including those that succeeded. Search your scripts for `.ok` and change each one.
- A failed result may still carry `data`, as in 1.x.
- A cancelled command is still a failure: `"kind": "failed"` with the error code `OPERATION_CANCELLED` and exit code 130.

In JavaScript:

```js
// 1.x
if (!result.ok) throw new Error(result.error.code);

// 2.0
if (result.kind === "failed") throw new Error(result.error.code);
```

With `jq`:

```bash
# 1.x
cappy doctor --json | jq -e '.ok'

# 2.0
cappy doctor --json | jq -e '.kind == "succeeded"'
```

A script that has to work with both versions can read `schemaVersion` first, or use the exit code, which is 0 only for success in both.

### MCP tools

The tools of the local MCP server return the same envelope, as text and as `structuredContent`, so the change above applies to them. `isError` stays as it was: true when `kind` is `failed`.

In the result of `cappy_inventory`, each item's `record` also says `kind` where it said `state`, and `read` where it said `ok`:

| 1.x | 2.0 | Meaning |
| --- | --- | --- |
| `"state": "ok"` | `"kind": "read"` | Cappy read the item's manifest or session file. |
| `"state": "none"` | `"kind": "none"` | The item has no such file. |
| `"state": "unreadable"` | `"kind": "unreadable"` | The file is damaged. |

A capture's entry in 1.x:

```json
{
  "id": "cap_…",
  "kind": "capture",
  "createdAt": "2026-12-22T18:00:00.000Z",
  "record": {
    "state": "ok",
    "status": "succeeded",
    "source": { "kind": "scenario", "scenarioId": "boss_intro", "parameters": { "difficulty": 2 } },
    "take": 1,
    "sessionId": "ses_…",
    "startedAt": "2026-12-22T18:00:00.000Z"
  },
  "files": []
}
```

In 2.0:

```json
{
  "id": "cap_…",
  "kind": "capture",
  "createdAt": "2026-12-22T18:00:00.000Z",
  "record": {
    "kind": "read",
    "status": "succeeded",
    "source": { "kind": "scenario", "scenarioId": "boss_intro", "parameters": { "difficulty": 2 } },
    "take": 1,
    "sessionId": "ses_…",
    "startedAt": "2026-12-22T18:00:00.000Z"
  },
  "files": []
}
```

The item's own `kind` and the record's other fields stay as they were.

## Session files name their origin and state

**Who is affected:** anything that reads `data.session` from `cappy record` or the `cappy_record` tool, or opens `.cappy/sessions/<session-id>/session.json` itself. Adapters and games need no change, and neither does a script that only takes `data.session.id`.

You don't have to convert anything. Cappy 2.0 reads the sessions that every 1.x version recorded, and replays, cleans and lists them as before.

`session.json` is now version 2. The origin and the state are objects with a `kind`, and what belongs to one of them is inside it:

| 1.x | 2.0 |
| --- | --- |
| `"schemaVersion": 1` | `"schemaVersion": 2` |
| `"origin": "scenario"` and `"scenario": { "id", "parameters" }` | `"origin": { "kind": "scenario", "id", "parameters" }` |
| `"origin": "freeform"` | `"origin": { "kind": "freeform" }` |
| `"status": "active"` | `"state": { "kind": "active" }` |
| `"status": "completed"`, `"endedAt"`, `"replay"` | `"state": { "kind": "completed", "endedAt", "replay" }` |
| `"status": "failed"`, `"endedAt"` | `"state": { "kind": "failed", "endedAt" }` |
| `"status": "cancelled"`, `"endedAt"` | `"state": { "kind": "cancelled", "endedAt" }` |

Every other field stays where it was. `replay` is there only when the session has a stored replay, as in 1.x.

A recording that completed, in 1.x:

```json
{
  "schemaVersion": 1,
  "id": "ses_…",
  "projectId": "my-game",
  "origin": "freeform",
  "startedAt": "2026-12-22T18:00:00.000Z",
  "endedAt": "2026-12-22T18:00:10.000Z",
  "adapter": { "name": "my-adapter", "version": "1.0.0" },
  "gameBuild": "build-1",
  "capabilities": ["freeform_recording", "replay"],
  "replay": {
    "path": "sessions/ses_…/replay.bin",
    "bytes": 147,
    "sha256": "…",
    "format": "my-replay-v1",
    "requiredCapabilities": ["replay"]
  },
  "status": "completed",
  "correlationId": "op_…"
}
```

In 2.0:

```json
{
  "schemaVersion": 2,
  "id": "ses_…",
  "projectId": "my-game",
  "origin": { "kind": "freeform" },
  "startedAt": "2026-12-22T18:00:00.000Z",
  "state": {
    "kind": "completed",
    "endedAt": "2026-12-22T18:00:10.000Z",
    "replay": {
      "path": "sessions/ses_…/replay.bin",
      "bytes": 147,
      "sha256": "…",
      "format": "my-replay-v1",
      "requiredCapabilities": ["replay"]
    }
  },
  "adapter": { "name": "my-adapter", "version": "1.0.0" },
  "gameBuild": "build-1",
  "capabilities": ["freeform_recording", "replay"],
  "correlationId": "op_…"
}
```

The session of a scenario that failed, in 1.x (the fields that differ):

```json
{
  "schemaVersion": 1,
  "origin": "scenario",
  "scenario": { "id": "boss_intro", "parameters": { "difficulty": 2 } },
  "endedAt": "2026-12-22T18:00:10.000Z",
  "status": "failed"
}
```

In 2.0:

```json
{
  "schemaVersion": 2,
  "origin": { "kind": "scenario", "id": "boss_intro", "parameters": { "difficulty": 2 } },
  "state": { "kind": "failed", "endedAt": "2026-12-22T18:00:10.000Z" }
}
```

### `cappy record`

`cappy record` is the only command whose `data` holds a whole session. `data.session` is the version 2 session, in a result that succeeded and in one that failed or was cancelled. `replayable`, `events`, `log` and `master` stay.

A cancelled recording, in 1.x:

```json
{
  "schemaVersion": 1,
  "command": "record",
  "correlationId": "op_…",
  "ok": false,
  "error": { "code": "OPERATION_CANCELLED", "message": "…", "operation": "…" },
  "warnings": [],
  "data": {
    "session": {
      "schemaVersion": 1,
      "id": "ses_…",
      "projectId": "my-game",
      "origin": "freeform",
      "startedAt": "2026-12-22T18:00:00.000Z",
      "endedAt": "2026-12-22T18:00:10.000Z",
      "adapter": { "name": "my-adapter", "version": "1.0.0" },
      "capabilities": ["freeform_recording", "replay"],
      "status": "cancelled",
      "correlationId": "op_…"
    },
    "replayable": false,
    "events": 3,
    "log": "logs/op_….jsonl"
  }
}
```

In 2.0:

```json
{
  "schemaVersion": 2,
  "command": "record",
  "correlationId": "op_…",
  "kind": "failed",
  "error": { "code": "OPERATION_CANCELLED", "message": "…", "operation": "…" },
  "warnings": [],
  "data": {
    "session": {
      "schemaVersion": 2,
      "id": "ses_…",
      "projectId": "my-game",
      "origin": { "kind": "freeform" },
      "startedAt": "2026-12-22T18:00:00.000Z",
      "state": { "kind": "cancelled", "endedAt": "2026-12-22T18:00:10.000Z" },
      "adapter": { "name": "my-adapter", "version": "1.0.0" },
      "capabilities": ["freeform_recording", "replay"],
      "correlationId": "op_…"
    },
    "replayable": false,
    "events": 3,
    "log": "logs/op_….jsonl"
  }
}
```

In JavaScript:

```js
// 1.x
const replay = session.status === "completed" ? session.replay : undefined;

// 2.0
const replay = session.state.kind === "completed" ? session.state.replay : undefined;
```

`run --no-capture` still reports `data.status`, `replay` still names the state in `error.details.status`, and the records of `cappy_inventory` still hold a session's `status` and `origin` as text, whichever version wrote the file.

### Sessions recorded by 1.x

- Reading an old session never changes its file. Cappy writes one only when it marks a session left active by an interrupted command as failed, and then it writes version 2.
- An old session still needs the adapter it was recorded with, and a different game build still gives a warning.
- Cappy 1.x can't read a version 2 session, and refuses to replay it with `SESSION_INVALID`. If you go back to 1.x, the sessions it recorded still replay; those recorded with 2.0 don't.
- From 2.0 on, a session file written by a later version of Cappy fails with `SESSION_INVALID` and a message that says so.

## The Godot addon has typed methods

**Who is affected:** Godot games that use the addon and pass it dictionaries or arrays built in a variable, or call it through `call()` or an untyped variable.

The addon's guide has the old and the new form of each change: [Upgrading game code from the 1.x addon](../adapters/godot/README.md#upgrading-game-code-from-the-1x-addon).
