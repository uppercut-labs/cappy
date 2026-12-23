import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, cancelWhen, configure, createHarness, disposeHarness, runCli, simulatorBin } from "./support.js";

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness("cappy-batch-");
  await configure(
    harness,
    {},
    {
      builds: { v2: { game: { args: [simulatorBin, "--options", JSON.stringify({ build: "2.0.0" })] } } },
      presets: { trailer: { scene: "Capture" } },
    },
  );
});

afterEach(async () => {
  await disposeHarness(harness);
});

async function writeBatch(content: unknown): Promise<string> {
  await writeFile(path.join(harness.project, "jobs.json"), JSON.stringify(content));
  return "jobs.json";
}

const captures = async (): Promise<string[]> => readdir(path.join(harness.project, ".cappy/captures")).catch(() => []);

describe("cappy batch", () => {
  it("captures every job in order with its own params, preset, and build", async () => {
    const file: string = await writeBatch({
      defaults: { preset: "trailer", params: { difficulty: 1 } },
      jobs: [
        { name: "easy", scenario: "boss_intro" },
        { name: "hard", scenario: "boss_intro", params: { difficulty: 3 }, build: "v2" },
        { name: "easy again", scenario: "boss_intro" },
      ],
    });
    const { code, result } = await runCli(harness, ["batch", file, "--out", "summary.json"]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const data = result["data"];
    expect(data["counts"]).toEqual({ total: 3, succeeded: 3, failed: 0, cancelled: 0, skipped: 0 });
    expect(
      data["jobs"].map((job: Record<string, unknown>) => [job["index"], job["status"], job["preset"], job["build"] ?? null, job["take"]]),
    ).toEqual([
      [1, "succeeded", "trailer", null, 1],
      [2, "succeeded", "trailer", "v2", 1],
      [3, "succeeded", "trailer", null, 2],
    ]);
    const manifests = await Promise.all(
      data["jobs"].map(
        async (job: { manifest: string }) =>
          JSON.parse(await readFile(path.join(harness.project, ".cappy", job.manifest), "utf8")) as Record<string, any>,
      ),
    );
    expect(manifests.map((manifest) => manifest["identity"]["source"])).toEqual([
      { kind: "scenario", scenarioId: "boss_intro", parameters: { difficulty: 1 } },
      { kind: "scenario", scenarioId: "boss_intro", parameters: { difficulty: 3 } },
      { kind: "scenario", scenarioId: "boss_intro", parameters: { difficulty: 1 } },
    ]);
    expect(manifests[1]["build"]).toMatchObject({ name: "v2", gameBuild: "2.0.0" });
    // The summary file is the user's: a new file with the same report.
    const summary = JSON.parse(await readFile(path.join(harness.project, "summary.json"), "utf8")) as Record<string, any>;
    expect(summary).toMatchObject({ batchVersion: 1, counts: data["counts"] });
    const again = await runCli(harness, ["batch", file, "--out", "summary.json"]);
    expect(again.result["error"]["code"]).toBe("EXPORT_TARGET_EXISTS");
  });

  it("stops at the first failed job, or keeps going when asked", async () => {
    const file: string = await writeBatch([{ scenario: "menu_idle" }, { scenario: "no_such_scenario" }, { scenario: "menu_idle" }]);
    const stopped = await runCli(harness, ["batch", file]);
    expect(stopped.code).toBe(1);
    expect(stopped.result["error"]).toMatchObject({
      code: "BATCH_INCOMPLETE",
      details: { failed: [{ job: 2, code: "SCENARIO_NOT_FOUND" }] },
    });
    expect(stopped.result["data"]["jobs"].map((job: { status: string }) => job.status)).toEqual(["succeeded", "failed", "skipped"]);

    const kept = await runCli(harness, ["batch", file, "-kg"]);
    expect(kept.code).toBe(1);
    expect(kept.result["data"]["jobs"].map((job: { status: string }) => job.status)).toEqual(["succeeded", "failed", "succeeded"]);
    expect(kept.result["data"]["counts"]).toMatchObject({ succeeded: 2, failed: 1, skipped: 0 });
  });

  it("starts no further job when it is cancelled while a job finishes, even with --keep-going", async () => {
    const file: string = await writeBatch([{ scenario: "boss_intro" }, { scenario: "menu_idle" }]);
    // The recording has ended, so this job runs to its end.
    const interrupts = cancelWhen((): boolean => harness.obs.outputs.length > 0);
    const { code, result } = await runCli(harness, ["batch", file, "--keep-going"], { interrupts });
    expect(code).toBe(130);
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "OPERATION_CANCELLED" },
      data: { counts: { succeeded: 1, failed: 0, cancelled: 0, skipped: 1 }, jobs: [{ status: "succeeded" }, { status: "skipped" }] },
    });
    expect(await captures()).toHaveLength(1);
  });

  it("replays sessions as jobs", async () => {
    const recorded = await runCli(harness, ["record", "-d", "0.2"]);
    const sessionId: string = recorded.result["data"]["session"]["id"] as string;
    const file: string = await writeBatch({ jobs: [{ session: sessionId }, { session: sessionId, build: "v2" }] });
    const { code, result } = await runCli(harness, ["batch", file]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    expect(result["data"]["jobs"].map((job: { kind: string; take: number }) => [job.kind, job.take])).toEqual([
      ["replay", 1],
      ["replay", 2],
    ]);
  });

  it("validates the whole batch before anything launches", async () => {
    const cases: [unknown, number, string][] = [
      [{ jobs: [] }, 2, "BATCH_INVALID"],
      [[{ scenario: "a", session: "ses_x" }], 2, "BATCH_INVALID"],
      [[{ session: "ses_x", params: { a: 1 } }], 2, "BATCH_INVALID"],
      [[{ scenario: "menu_idle" }, { scenario: "menu_idle", preset: "nope" }], 2, "PRESET_NOT_FOUND"],
      [[{ scenario: "menu_idle", build: "v9" }], 2, "BUILD_NOT_FOUND"],
    ];
    for (const [content, exit, errorCode] of cases) {
      const { code, result } = await runCli(harness, ["batch", await writeBatch(content)]);
      expect([code, result["error"]["code"]], JSON.stringify(content)).toEqual([exit, errorCode]);
    }
    const missing = await runCli(harness, ["batch", "missing.json"]);
    expect([missing.code, missing.result["error"]["code"]]).toEqual([2, "BATCH_INVALID"]);
    const flag = await runCli(harness, ["batch", await writeBatch([{ scenario: "menu_idle" }]), "--preset", "trailer"]);
    expect([flag.code, flag.result["error"]["code"]]).toEqual([2, "BATCH_INVALID"]);
    expect(await captures()).toEqual([]);
    expect(existsSync(path.join(harness.project, ".cappy/sessions"))).toBe(false);
  });
});
