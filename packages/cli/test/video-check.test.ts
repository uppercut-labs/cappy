import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manifestSchema } from "@uppercut-labs/cappy-internal-core";
import { createLocalMcp } from "../src/mcp.js";
import { type Harness, configure, createHarness, disposeHarness, runCli } from "./support.js";

/*
 * The finished-video check (SPEC 30) in the capture pipeline, with the fake
 * OBS and media tools: text in the master the fake OBS writes selects what the
 * fake FFmpeg reports. The measurements themselves are tested with real
 * FFmpeg in the media package.
 */

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness("cappy-video-check-");
});

afterEach(async () => {
  await disposeHarness(harness);
});

/** Start a project whose OBS masters hold `marker`, with one derivative and the given preset `check`. */
async function capturing(marker: string, check?: unknown): Promise<void> {
  await harness.obs?.close();
  await configure(
    harness,
    { masterBytes: Buffer.from(marker.padEnd(2048, "m")) },
    {
      presets: {
        trailer: { scene: "Capture", derivatives: [{ kind: "mp4", role: "delivery" }], ...(check === undefined ? {} : { check }) },
      },
      defaultPreset: "trailer",
      builds: { b: { env: { BUILD: "b" } } },
    },
  );
}

/** Start a project with the given presets whose configured FFmpeg does not exist. */
async function withoutFfmpeg(presets: unknown): Promise<void> {
  await capturing("good");
  const file: string = path.join(harness.project, "cappy.config.json");
  const config: Record<string, any> = JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
  config["tools"] = { ffmpeg: "no-such-ffmpeg", ffprobe: harness.tools.ffprobe };
  config["presets"] = presets;
  await writeFile(file, JSON.stringify(config));
}

async function readJson(relative: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(path.join(harness.project, ".cappy", relative), "utf8")) as Record<string, any>;
}

const run = () => runCli(harness, ["run", "boss_intro"]);

describe("finished-video check", () => {
  it("records each check's verdict and measurements in a successful manifest", async () => {
    await capturing("good");
    const { code, result } = await run();
    expect(code, JSON.stringify(result["error"])).toBe(0);
    expect(result["warnings"]).toEqual([]);
    const manifest = await readJson(result["data"]["manifest"]);
    expect(manifest["videoCheck"]).toEqual({
      black: { verdict: "passed", blackMs: 0, durationMs: 2_000 },
      frozen: { verdict: "passed", longestMs: 0, maxMs: 5_000 },
      sound: { verdict: "passed", tracks: 1, peakDb: -6, meanDb: -20, silentAtDb: -70 },
    });
    expect(manifest["result"]["checks"].map((check: { name: string }) => check.name)).toEqual(
      expect.arrayContaining(["video.black", "video.frozen", "video.sound", "derivative.delivery"]),
    );
    expect(manifest["tooling"]["ffmpeg"]).toEqual({ version: "9.9.9-fake" });
  });

  it("warns when the scenario starts on a black picture, in the result and in the manifest", async () => {
    await capturing("VIDEOLATE");
    const { code, result } = await run();
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const manifest = await readJson(result["data"]["manifest"]);
    const started = manifest["timing"]["timeline"].find((event: { type: string }) => event.type === "SCENARIO_STARTED");
    const { black } = manifest["videoCheck"];
    expect(black).toMatchObject({ verdict: "passed", blackMs: 1_500, durationMs: 2_000 });
    expect(Math.abs(black["blackAtStartMs"] - (1_500 - started["t"]))).toBeLessThanOrEqual(1);
    const seconds: number = Number((black["blackAtStartMs"] / 1000).toFixed(2));
    const warning: string = `the picture is black for the first ${seconds} s of the scenario; its window may have opened late`;
    expect(result["warnings"]).toEqual([warning]);
    expect(manifest).toMatchObject({ status: "succeeded", result: { warnings: [warning] } });
  });

  it("fails a black master by default, keeping the master and making nothing from it", async () => {
    await capturing("VIDEOBLACK");
    const { code, result } = await run();
    expect(code).toBe(1);
    expect(result).toMatchObject({ kind: "failed", error: { code: "VIDEO_BLACK", retryable: false }, data: { state: "failed" } });
    const manifest = await readJson(result["data"]["manifest"]);
    expect(manifest).toMatchObject({
      status: "failed",
      result: { error: { code: "VIDEO_BLACK" } },
      videoCheck: { black: { verdict: "failed", blackMs: 2_000, durationMs: 2_000 }, frozen: { verdict: "skipped" } },
    });
    expect(manifest["result"]["checks"]).toContainEqual(expect.objectContaining({ name: "video.black", passed: false }));
    expect(manifest["artifacts"].map((artifact: { role: string }) => artifact.role)).toEqual(["master"]);
    expect(existsSync(path.join(harness.project, ".cappy", manifest["artifacts"][0]["path"]))).toBe(true);
    expect((await readJson(`sessions/${manifest["identity"]["sessionId"]}/session.json`))["state"]["kind"]).toBe("failed");
  });

  it.each([
    ["VIDEOFROZEN", "frozen", "VIDEO_FROZEN", "stood still for 8 s"],
    ["VIDEOSILENT", "sound", "VIDEO_SILENT", "no sound"],
  ])("fails on %s with no check key, as with an empty one, and passes with that check off", async (marker, name, code, message) => {
    for (const check of [undefined, {}]) {
      await capturing(marker, check);
      const failed = await run();
      expect(failed.code).toBe(1);
      expect(failed.result).toMatchObject({ warnings: [], error: { code, message: expect.stringContaining(message) } });
      const manifest = await readJson(failed.result["data"]["manifest"]);
      expect(manifest).toMatchObject({ status: "failed", videoCheck: { [name]: { verdict: "failed" } } });
      expect(manifest["artifacts"].map((artifact: { role: string }) => artifact.role)).toEqual(["master"]);
    }

    await capturing(marker, { [name]: false });
    const off = await run();
    expect(off.code, JSON.stringify(off.result["error"])).toBe(0);
    expect((await readJson(off.result["data"]["manifest"]))["videoCheck"][name]["verdict"]).toBe("off");
  });

  it("checks the masters of the built-in default preset too", async () => {
    await capturing("VIDEOSILENT");
    const file: string = path.join(harness.project, "cappy.config.json");
    const { defaultPreset, presets, ...config } = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    expect([defaultPreset, presets]).not.toContain(undefined);
    await writeFile(file, JSON.stringify(config));
    const { code, result } = await run();
    expect(code).toBe(1);
    expect(result).toMatchObject({ error: { code: "VIDEO_SILENT" }, data: { preset: "default" } });
  });

  it("keeps the 1.x result for a preset that leaves only the black check on", async () => {
    const check = { black: true, frozen: false, sound: false };
    await capturing("VIDEOSILENT", check);
    expect((await run()).code).toBe(0);
    await capturing("VIDEOBLACK", check);
    expect((await run()).result["error"]["code"]).toBe("VIDEO_BLACK");
  });

  it("gives a preset without a check key the fingerprint it had in 1.x", async () => {
    await capturing("good");
    const manifest = await readJson((await run()).result["data"]["manifest"]);
    const written = {
      derivatives: [{ kind: "mp4", options: {}, required: true, role: "delivery" }],
      presentation: {},
      requiredCapabilities: [],
      scene: "Capture",
    };
    expect(manifest["tooling"]["preset"]["fingerprint"]).toBe(createHash("sha256").update(JSON.stringify(written)).digest("hex"));
  });

  it("fails the capture when the check's output cannot be read", async () => {
    await capturing("VIDEOGARBAGE");
    const { code, result } = await run();
    expect(code).toBe(1);
    expect(result["error"]["code"]).toBe("VIDEO_CHECK_FAILED");
    const manifest = await readJson(result["data"]["manifest"]);
    expect(manifest["status"]).toBe("failed");
    expect(manifest["videoCheck"]).toBeUndefined();
    expect(manifest["result"]["checks"]).toContainEqual(expect.objectContaining({ name: "video.check", passed: false }));
  });

  it("runs nothing, and needs no FFmpeg, when every check is off", async () => {
    await withoutFfmpeg({ trailer: { scene: "Capture", check: { black: false, frozen: false, sound: false } } });
    const { code, result } = await run();
    expect(code, JSON.stringify(result["error"])).toBe(0);
    expect((await readJson(result["data"]["manifest"]))["videoCheck"]).toBeUndefined();
  });

  it("needs FFmpeg before the game launches when the preset has no check key", async () => {
    await withoutFfmpeg({ trailer: { scene: "Capture" } });
    const { code, result } = await run();
    expect(code).toBe(4);
    expect(result["error"]["code"]).toBe("TOOL_NOT_FOUND");
    expect(harness.obs.requests.map((request) => request.requestType)).not.toContain("StartRecord");
  });

  it("fails a replay capture the same way", async () => {
    await capturing("VIDEOBLACK");
    const recorded = await runCli(harness, ["record", "--duration", "0.2"]);
    const sessionId: string = recorded.result["data"]["session"]["id"] as string;
    const { code, result } = await runCli(harness, ["replay", sessionId]);
    expect(code).toBe(1);
    expect(result).toMatchObject({ kind: "failed", error: { code: "VIDEO_BLACK" }, data: { captured: true, state: "failed" } });
    expect((await readJson(`sessions/${sessionId}/session.json`))["state"]["kind"]).toBe("completed");
  });

  it("stops compare-builds at the capture that fails, with no comparison", async () => {
    await capturing("VIDEOBLACK");
    const { code, result } = await runCli(harness, ["compare-builds", "boss_intro", "base", "b"]);
    expect(code).toBe(1);
    expect(result).toMatchObject({ kind: "failed", error: { code: "VIDEO_BLACK" }, data: { a: { state: "failed" } } });
    expect(result["data"]["comparison"]).toBeUndefined();
  });

  it("counts a failed check as a failed batch job", async () => {
    await capturing("VIDEOBLACK");
    await writeFile(path.join(harness.project, "batch.json"), JSON.stringify([{ scenario: "boss_intro" }]));
    const { code, result } = await runCli(harness, ["batch", "batch.json"]);
    expect(code).toBe(1);
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "BATCH_INCOMPLETE" },
      data: { jobs: [{ status: "failed", exitCode: 1, error: { code: "VIDEO_BLACK" } }] },
    });
  });

  it("returns the failure from the MCP run tool", async () => {
    await capturing("VIDEOBLACK");
    const local = createLocalMcp({ projectDir: harness.project, env: process.env });
    const client = new Client({ name: "cappy-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await local.server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = CallToolResultSchema.parse(await client.callTool({ name: "cappy_run", arguments: { scenario: "boss_intro" } }));
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ kind: "failed", error: { code: "VIDEO_BLACK" }, data: { state: "failed" } });
    } finally {
      await local.close();
      await client.close();
    }
  });

  it("compares captures whose manifests predate the check", async () => {
    await capturing("good");
    const first = await run();
    const second = await run();
    for (const data of [first.result["data"], second.result["data"]]) {
      const file: string = path.join(harness.project, ".cappy", data["manifest"]);
      const { videoCheck, ...older } = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      expect(videoCheck).toBeDefined();
      expect(manifestSchema.safeParse(older).success).toBe(true);
      await writeFile(file, JSON.stringify(older));
    }
    const { code, result } = await runCli(harness, ["compare", first.result["data"]["captureId"], second.result["data"]["captureId"]]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
  });
});
