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

## The Godot addon has typed methods

**Who is affected:** Godot games that use the addon and pass it dictionaries or arrays built in a variable, or call it through `call()` or an untyped variable.

The addon's guide has the old and the new form of each change: [Upgrading game code from the 1.x addon](../adapters/godot/README.md#upgrading-game-code-from-the-1x-addon).
