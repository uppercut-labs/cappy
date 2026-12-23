import { describe, expect, it } from "vitest";
import { isScript, parseProcessOptions } from "../src/validation.js";

describe("parseProcessOptions", () => {
  it("reads every option, and keeps fields it does not know for Cappy to judge", () => {
    const options: Record<string, unknown> = {
      capabilities: ["scenarios"],
      adapter: { name: "a", version: "1" },
      game: { id: "g" },
      build: "b",
      replayPayloadBase64: "AQID",
      replayHandoff: "file",
      replayDir: ".",
      omitReplay: false,
      timeScale: 0.5,
      receivedReplayDir: ".",
      scenarios: [
        {
          id: "s",
          name: "S",
          parameters: { p: { type: "integer", required: true, default: 2, minimum: 1, maximum: 3, unknown: 1 } },
          requiredCapabilities: [],
          events: [{ event: "A", t: 1, durationMs: 2, payload: null }],
          fail: { code: "C", message: "m" },
        },
      ],
      movie: { blank: true, audio: true, frameIntervalMs: 3 },
      omitFrames: true,
      respondToPings: false,
      unknown: 1,
    };
    expect(parseProcessOptions(JSON.stringify(options))).toEqual(options);
    expect(parseProcessOptions("{}")).toEqual({});
  });

  it.each([
    "null",
    "[]",
    '{"timeScale":"1"}',
    '{"capabilities":[1]}',
    '{"adapter":{"name":"a"}}',
    '{"replayHandoff":"pigeon"}',
    '{"movie":{"blank":1}}',
    '{"scenarios":[{"id":"s"}]}',
    '{"scenarios":[{"id":"s","name":"S","parameters":{"p":{"type":"date"}}}]}',
    '{"scenarios":[{"id":"s","name":"S","events":[{"event":"A"}]}]}',
  ])("refuses %s", (text: string) => {
    expect((): unknown => parseProcessOptions(text)).toThrow(`invalid simulator options: ${text}`);
  });
});

describe("isScript", () => {
  it("accepts a list of events only", () => {
    expect(isScript([])).toBe(true);
    expect(isScript([{ event: "A", t: 0 }])).toBe(true);
    for (const value of [undefined, 3, {}, [null], [{ t: 0 }], [{ event: "A", t: "0" }], [{ event: "A", t: 0, durationMs: null }]]) {
      expect(isScript(value)).toBe(false);
    }
  });
});
