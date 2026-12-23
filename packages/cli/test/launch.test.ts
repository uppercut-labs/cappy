import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, configure, createHarness, disposeHarness, runCli, simulatorBin } from "./support.js";

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness("cappy-launch-");
  await configure(
    harness,
    {},
    {
      builds: { v2: { game: { args: [simulatorBin, "--options", JSON.stringify({ build: "2.0.0" })] } } },
      presets: { trailer: { scene: "Capture" } },
    },
  );
});

/** Give the base game and build v2 their simulator options through env instead of arguments. */
async function configureEnv(): Promise<void> {
  const configPath: string = path.join(harness.project, "cappy.config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
  config["game"]["env"] = { CAPPY_SIM_OPTIONS: JSON.stringify({ build: "from-game-env" }) };
  config["builds"] = { v2: { env: { CAPPY_SIM_OPTIONS: JSON.stringify({ build: "from-build-env" }) } } };
  await writeFile(configPath, JSON.stringify(config));
}

afterEach(async () => {
  await disposeHarness(harness);
});

const captures = async (): Promise<string[]> => readdir(path.join(harness.project, ".cappy/captures")).catch(() => []);

describe("cappy run --no-capture", () => {
  it("runs a scenario without recording, and keeps its session and timeline", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro", "-nc", "-pa", "difficulty=3"]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const data = result["data"];
    expect(data).toMatchObject({ captured: false, status: "completed", scenario: { id: "boss_intro", parameters: { difficulty: 3 } } });
    expect(data["events"].map((event: { type: string }) => event.type)).toEqual(["BOSS_APPEAR", "SPELL_CAST", "IMPACT"]);
    expect(harness.obs.requests.map((request) => request.requestType)).not.toContain("StartRecord");
    expect(await captures()).toEqual([]);
    const session = JSON.parse(
      await readFile(path.join(harness.project, ".cappy/sessions", data["sessionId"], "session.json"), "utf8"),
    ) as Record<string, any>;
    expect(session).toMatchObject({ origin: { kind: "scenario", id: "boss_intro" }, state: { kind: "completed" } });
    const timeline = JSON.parse(await readFile(path.join(harness.project, ".cappy", data["timeline"]), "utf8")) as {
      type: string;
      t: number;
    }[];
    expect(timeline.map((event) => [event.type, event.t])).toEqual([
      ["BOSS_APPEAR", 100],
      ["SPELL_CAST", 350],
      ["IMPACT", 500],
    ]);
  });

  it("needs no OBS and refuses --take", async () => {
    await configure(harness, {}, { obs: undefined });
    expect((await runCli(harness, ["run", "menu_idle", "--no-capture"])).code).toBe(0);
    const take = await runCli(harness, ["run", "menu_idle", "--no-capture", "--take", "2"]);
    expect([take.code, take.result["error"]["code"]]).toEqual([2, "USAGE_INVALID"]);
  });

  it("records a failed session when the scenario fails", async () => {
    const doomed = [
      { id: "doomed", name: "Doomed", events: [{ event: "WOBBLE", t: 10 }], fail: { code: "BOOM", message: "it fell over" } },
    ];
    const { code, result } = await runCli(harness, ["run", "doomed", "--no-capture"], { sim: { scenarios: doomed } });
    expect(code).toBe(1);
    expect(result["error"]).toMatchObject({ code: "ADAPTER_OPERATION_FAILED", details: { adapterCode: "BOOM" } });
    expect(result["data"]).toMatchObject({ captured: false, status: "failed" });
    const session = JSON.parse(
      await readFile(path.join(harness.project, ".cappy/sessions", result["data"]["sessionId"], "session.json"), "utf8"),
    ) as Record<string, any>;
    expect(session["state"]["kind"]).toBe("failed");
  });
});

describe("environment for the game", () => {
  it("passes game.env to the game and merges a build's env over it", async () => {
    await configureEnv();
    const base = await runCli(harness, ["scenarios"]);
    expect(base.result["data"]["adapter"]["build"]).toBe("from-game-env");
    const build = await runCli(harness, ["scenarios", "-b", "v2"]);
    expect(build.result["data"]["adapter"]["build"]).toBe("from-build-env");
    const captured = await runCli(harness, ["run", "boss_intro", "-b", "v2"]);
    expect(captured.code).toBe(0);
    const manifest = JSON.parse(
      await readFile(path.join(harness.project, ".cappy", captured.result["data"]["manifest"]), "utf8"),
    ) as Record<string, any>;
    expect(manifest["build"]).toMatchObject({ name: "v2", gameBuild: "from-build-env" });
  });

  it("refuses configuration that would override Cappy's own launch variables", async () => {
    await configureEnv();
    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    config["builds"]["v2"]["env"] = { CAPPY_SESSION_TOKEN: "guess", cappy_endpoint: "ws://127.0.0.1:1" };
    await writeFile(configPath, JSON.stringify(config));
    const { code, result } = await runCli(harness, ["scenarios"]);
    expect(code).toBe(3);
    expect(result["error"]["details"]["issues"].map((issue: { path: string }) => issue.path)).toEqual([
      "builds.v2.env.CAPPY_SESSION_TOKEN",
      "builds.v2.env.cappy_endpoint",
    ]);
  });
});
