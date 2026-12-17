# CAP-043 - Enforce the expected adapter and report an invalid scenario list at once

**Status:** Complete

## Goal

Two things an adapter author runs into fail with the real reason, immediately (SPEC sections 6 and 29; ADR-032).

## Scope

- `adapter.expectedAdapter` has been accepted by the configuration schema since V1 and checked by nothing. The listener now rejects a handshake whose adapter name differs, with the new code `ADAPTER_UNEXPECTED` and both names in `details`.
- A `scenarios` message that broke its schema, such as a scenario with a field the protocol does not define, was answered with an `error` to the adapter while the command that asked for the list waited out `timeouts.readyMs` and reported `OPERATION_TIMEOUT`. The request now fails at once with the `PROTOCOL_INVALID_MESSAGE` that names the field. An invalid message of another kind still leaves the request waiting for the list.
- `docs/protocol.md`, the configuration and troubleshooting references of the skill, and SPEC section 6.

## Acceptance Criteria

- An adapter with another name is rejected before any operation, and one with the expected name connects (`packages/protocol/test/protocol.test.ts`, `tests/integration/node-adapter.test.ts`).
- A hand-rolled adapter whose scenario list carries an unknown field fails `listScenarios` in well under its timeout, with the field named in the message.

## Dependencies

None.

## Completion

Completed 2026-12-17 (America/Chicago). Both were found while writing the Node example adapter: its first scenario list carried a `description` field, and `cappy scenarios` took 60 s to report a timeout that did not mention it.
