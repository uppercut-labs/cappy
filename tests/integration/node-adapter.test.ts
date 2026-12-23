import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, configure, createHarness, disposeHarness, repoRoot, runCli } from "../../packages/cli/test/support.js";

/*
 * The Node example adapter (adapters/node/example) under the real CLI. The
 * example is written with the published @uppercut-labs/cappy-adapter client,
 * so these tests also hold that client and this controller to one protocol:
 * scenarios, freeform recording and replay, and the frame fields of the
 * movie recorder. Media tools are the fakes unless CAPPY_REAL_TOOLS=1.
 */
const exampleDir: string = path.join(repoRoot, "adapters/node/example");
const adapter: string = path.join(exampleDir, "cappy/adapter.mjs");
const MOVIE = { recorder: { kind: "movie", fps: 30, launchArgs: ["--movie-dir", "{movieDir}"] } };
/** The example draws no sound, which the finished-video check reports without failing a capture. */
const NO_SOUND: string = "the finished video has no sound: it has no audio stream";

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness("cappy-node-adapter-");
  await configure(
    harness,
    {},
    {
      project: { id: "ball-in-a-box", name: "Ball in a Box" },
      game: { command: process.execPath, args: [adapter] },
      adapter: { port: 0, expectedAdapter: "cappy-node-example" },
      obs: undefined,
      presets: { movie: MOVIE },
      defaultPreset: "movie",
    },
  );
});

afterEach(async () => {
  await disposeHarness(harness);
});

type Event = { type: string; t: number; frame?: number };
const timed = (events: Event[]) => events.map((event: Event) => [event.type, Math.round(event.t * 1000) / 1000]);

async function manifestOf(data: Record<string, any>): Promise<Record<string, any>> {
  return JSON.parse(await readFile(path.join(harness.project, ".cappy", data["manifest"]), "utf8")) as Record<string, any>;
}

describe("Node example adapter", () => {
  it("uses the documented path, adapter identity, scenario IDs, and parameter names", async () => {
    const configSchema = z.object({
      project: z.object({ id: z.string(), name: z.string() }),
      game: z.object({ command: z.literal("node"), args: z.tuple([z.literal("cappy/adapter.mjs")]) }),
      adapter: z.object({ expectedAdapter: z.string().regex(/^cappy-[a-z0-9][a-z0-9-]*$/), port: z.number() }),
    });
    const example: unknown = JSON.parse(await readFile(path.join(exampleDir, "cappy.config.json"), "utf8"));
    const config: z.infer<typeof configSchema> = configSchema.parse(example);
    await configure(
      harness,
      {},
      {
        project: config.project,
        game: { command: process.execPath, args: [path.resolve(exampleDir, config.game.args[0])] },
        adapter: config.adapter,
        obs: undefined,
        presets: { movie: MOVIE },
        defaultPreset: "movie",
      },
    );

    const listed: Awaited<ReturnType<typeof runCli>> = await runCli(harness, ["scenarios"]);
    expect(listed.code, JSON.stringify(listed.result["error"])).toBe(0);
    const proofSchema = z.object({
      adapter: z.object({ adapter: z.object({ name: z.string() }), build: z.string() }),
      scenarios: z.array(z.object({ id: z.string(), parameters: z.record(z.string(), z.unknown()) })),
    });
    const data: z.infer<typeof proofSchema> = proofSchema.parse(listed.result["data"]);
    expect(data.adapter.adapter.name).toBe(config.adapter.expectedAdapter);
    const digest: string = createHash("sha256")
      .update(await readFile(adapter))
      .digest("hex");
    expect(data.adapter.build).toBe("sha256:" + digest);
    expect(data.scenarios.length).toBeGreaterThan(0);
    for (const scenario of data.scenarios) {
      expect(scenario.id).toMatch(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/);
      for (const name of Object.keys(scenario.parameters)) {
        expect(name).toMatch(/^[a-z]+$/);
      }
    }
  });

  it("keeps the catalogue, Node guide, and skill style in sync", async () => {
    const paths: readonly string[] = ["adapters/README.md", "adapters/node/README.md", ".agents/skills/cappy/references/node-adapter.md"];
    const rules: string[] = [];
    for (const source of paths) {
      const text: string = (await readFile(path.join(repoRoot, source), "utf8")).replaceAll("\r\n", "\n");
      rules.push(/## Adapter style\n([\s\S]*?)\n## /.exec(text)?.[1]?.trim() ?? "");
    }
    expect(rules[0]).toContain("When moving an existing adapter");
    expect(rules).toEqual([rules[0], rules[0], rules[0]]);
  });
  it("reports its identity, a build hash, its capabilities, and its scenario", async () => {
    const { code, result } = await runCli(harness, ["scenarios"]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    expect(result["data"]["adapter"]).toMatchObject({
      adapter: { name: "cappy-node-example", version: "1.0.0" },
      game: { id: "ball-in-a-box", name: "Ball in a Box" },
      build: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      capabilities: ["deterministic_replay", "freeform_recording", "replay", "scenarios"],
    });
    expect(result["data"]["scenarios"]).toEqual([
      expect.objectContaining({
        id: "ball_drop",
        parameters: {
          height: expect.objectContaining({ type: "integer", minimum: 1, maximum: 5, default: 3 }),
          bounciness: expect.objectContaining({ type: "number", minimum: 0.3, maximum: 0.85, default: 0.6 }),
        },
        requiredCapabilities: ["scenarios"],
      }),
    ]);
  });

  it("is refused when the project expects another adapter", async () => {
    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    config["adapter"]["expectedAdapter"] = "another-adapter";
    await writeFile(configPath, JSON.stringify(config));
    const { code, result } = await runCli(harness, ["scenarios"]);
    expect(code).toBe(1);
    expect(result["error"]).toMatchObject({
      code: "ADAPTER_UNEXPECTED",
      details: { expected: "another-adapter", connected: "cappy-node-example" },
    });
  });

  it("runs the scenario with events timed by its tick, identically every time", async () => {
    const first = await runCli(harness, ["run", "ball_drop", "--no-capture"]);
    expect(first.code, JSON.stringify(first.result["error"])).toBe(0);
    const second = await runCli(harness, ["run", "ball_drop", "--no-capture"]);
    expect(first.result["data"]).toMatchObject({ captured: false, status: "completed", result: { ticks: 71 } });
    expect(timed(first.result["data"]["events"])).toEqual([
      ["DROP", 0],
      ["BOUNCE", 250],
      ["BOUNCE", 533.333],
      ["SETTLED", 683.333],
    ]);
    expect(timed(second.result["data"]["events"])).toEqual(timed(first.result["data"]["events"]));
  });

  it("refuses parameters that only the game can judge", async () => {
    const { result } = await runCli(harness, ["run", "ball_drop", "--param", "height=5", "--param", "bounciness=0.85", "--no-capture"]);
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "ADAPTER_OPERATION_FAILED", details: { adapterCode: "INVALID_PARAMETERS" } },
    });
  });

  it("records a freeform session and replays it with the same timeline", async () => {
    const recorded = await runCli(harness, ["record", "--duration", "0.9"]);
    expect(recorded.code, JSON.stringify(recorded.result["error"])).toBe(0);
    const session = recorded.result["data"]["session"];
    expect(session).toMatchObject({ state: { kind: "completed", replay: { format: "ball-kicks-v1" } } });
    const stored: Event[] = JSON.parse(
      await readFile(path.join(harness.project, ".cappy/sessions", session.id, "timeline.json"), "utf8"),
    ) as Event[];
    expect(stored.map((event: Event) => event.type).slice(0, 2)).toEqual(["KICKOFF", "KICK"]);

    const replayed = await runCli(harness, ["replay", session.id, "--no-capture"]);
    expect(replayed.code, JSON.stringify(replayed.result["error"])).toBe(0);
    expect(timed(replayed.result["data"]["events"])).toEqual(timed(stored));
  });

  it("renders offline frames that the movie recorder trims to exactly the operation", async () => {
    const { code, result } = await runCli(harness, ["run", "ball_drop"]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const data = result["data"];
    expect(data).toMatchObject({ state: "succeeded", recorder: "movie" });
    // Two lead-in frames come before the operation; 71 ticks at 60 Hz are frames 0 to 36 at 30 fps.
    expect(data["movie"]).toMatchObject({
      fps: 30,
      frameCount: 37,
      sourceFrames: { start: 2, end: 39 },
      width: 160,
      height: 90,
      audio: false,
    });

    const manifest = await manifestOf(data);
    expect(manifest["build"]["capabilities"]).toContain("frame_exact");
    expect(manifest["timing"]["sync"]).toEqual({ reference: "movie_frames", adapterOffsetMs: 0, uncertaintyMs: 0, fps: 30 });
    const game = (manifest["timing"]["timeline"] as (Event & { source: string })[]).filter((event) => event.source === "adapter");
    expect(game.map((event) => [event.type, event.frame])).toEqual([
      ["DROP", 0],
      ["BOUNCE", 8],
      ["BOUNCE", 16],
      ["SETTLED", 21],
    ]);
    expect(manifest["result"]["warnings"]).toEqual([NO_SOUND]);
  });

  it("replays a recorded session as a movie", async () => {
    const recorded = await runCli(harness, ["record", "--duration", "0.9"]);
    const session = recorded.result["data"]["session"];
    const stored: Event[] = JSON.parse(
      await readFile(path.join(harness.project, ".cappy/sessions", session.id, "timeline.json"), "utf8"),
    ) as Event[];

    const { code, result } = await runCli(harness, ["replay", session.id]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    expect(result["data"]).toMatchObject({
      captured: true,
      state: "succeeded",
      recorder: "movie",
      source: { kind: "replay", sessionId: session.id },
    });
    const manifest = await manifestOf(result["data"]);
    const game = (manifest["timing"]["timeline"] as (Event & { source: string })[]).filter((event) => event.source === "adapter");
    expect(game.map((event) => event.type)).toEqual(stored.map((event: Event) => event.type));
    expect(manifest["result"]["warnings"]).toEqual([NO_SOUND]);
  });
});

describe("minimal Node adapter in the documentation", () => {
  // Inside the repository, so the adapter resolves @uppercut-labs/cappy-adapter as a project would.
  const scratch: string = path.join(repoRoot, "node_modules/.cache/cappy-documented-adapter");

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it("is the same in the guide and the skill, and runs as printed", async () => {
    const firstScript = (text: string) => /```js\n([\s\S]*?)```/.exec(text)?.[1] ?? "";
    const guide: string = firstScript(await readFile(path.join(repoRoot, "adapters/node/README.md"), "utf8"));
    const skill: string = firstScript(await readFile(path.join(repoRoot, ".agents/skills/cappy/references/node-adapter.md"), "utf8"));
    expect(guide).not.toBe("");
    expect(skill.replace(/\r\n/g, "\n")).toBe(guide.replace(/\r\n/g, "\n"));

    // Execute the printed adapter unmodified; only its child game is a fixture.
    await mkdir(scratch, { recursive: true });
    const script: string = path.join(scratch, "cappy/adapter.mjs");
    const gameFile: string = path.join(scratch, "cappy/game.mjs");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, guide);
    await writeFile(gameFile, 'if (process.argv[2] !== "2") process.exit(2);');

    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    config["game"] = { command: process.execPath, args: [script] };
    config["adapter"] = { port: 0, expectedAdapter: "cappy-example" };
    await writeFile(configPath, JSON.stringify(config));

    const listed = await runCli(harness, ["scenarios"]);
    expect(listed.code, JSON.stringify(listed.result["error"])).toBe(0);
    expect(listed.result["data"]["adapter"]["build"]).toBe(
      "sha256:" +
        createHash("sha256")
          .update(await readFile(gameFile))
          .digest("hex"),
    );
    expect(listed.result["data"]["scenarios"]).toEqual([expect.objectContaining({ id: "title_screen" })]);
    const ran = await runCli(harness, ["run", "title_screen", "--param", "seconds=2", "--no-capture"]);
    expect(ran.code, JSON.stringify(ran.result["error"])).toBe(0);
    expect(ran.result["data"]).toMatchObject({ captured: false, status: "completed", result: { seconds: 2 } });
    expect(timed(ran.result["data"]["events"])).toEqual([["TITLE_SHOWN", 0]]);
  });
});

describe.runIf(process.env["CAPPY_REAL_TOOLS"] === "1")("Node example adapter with real FFmpeg", { timeout: 120_000 }, () => {
  it("makes byte-identical masters from two renders of one scenario", async () => {
    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    delete config["tools"];
    await writeFile(configPath, JSON.stringify(config));

    const first = await runCli(harness, ["run", "ball_drop"]);
    expect(first.code, JSON.stringify(first.result["error"])).toBe(0);
    const second = await runCli(harness, ["run", "ball_drop"]);
    expect(second.code, JSON.stringify(second.result["error"])).toBe(0);
    const [a, b] = await Promise.all([manifestOf(first.result["data"]), manifestOf(second.result["data"])]);
    expect(a["movie"]).toMatchObject({ frameCount: 37, width: 160, height: 90 });
    expect(b["movie"]["frameHashes"]["frames"]).toEqual(a["movie"]["frameHashes"]["frames"]);
    const master = (manifest: Record<string, any>) =>
      (manifest["artifacts"] as { role: string; sha256: string }[]).find((artifact) => artifact.role === "master")?.sha256;
    expect(master(a)).toBeDefined();
    expect(master(b)).toBe(master(a));
  });
});
