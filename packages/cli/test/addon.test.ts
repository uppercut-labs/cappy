import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CAPPY_VERSION } from "@uppercut-labs/cappy-internal-core";
import { staleAddonWarning } from "../src/addon.js";
import { type Harness, configure, createHarness, disposeHarness, runCli } from "./support.js";

const lockSchema = z.object({
  version: z.literal(CAPPY_VERSION),
  files: z.record(z.string(), z.object({ source: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })),
});

let harness: Harness;

beforeEach(async (): Promise<void> => {
  harness = await createHarness("cappy-godot-install-");
});

afterEach(async (): Promise<void> => {
  await disposeHarness(harness);
});

async function godotProject(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "project.godot"), "config_version=5\n");
}

describe("Godot addon install and doctor", (): void => {
  it("installs without a capture config and writes sorted package-file hashes", async (): Promise<void> => {
    await godotProject(harness.project);
    const installed: Awaited<ReturnType<typeof runCli>> = await runCli(harness, ["addon", "install"]);
    expect(installed.code).toBe(0);
    const lockPath: string = path.join(harness.project, "addons/cappy.lock.json");
    const lock: z.infer<typeof lockSchema> = lockSchema.parse(JSON.parse(await readFile(lockPath, "utf8")));
    const names: string[] = Object.keys(lock.files);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining(["LICENSE", "cappy_adapter.gd", "cappy_operation.gd", "plugin.cfg", "plugin.gd"]));
    for (const [file, record] of Object.entries(lock.files)) {
      const contents: Buffer = await readFile(path.join(harness.project, "addons/cappy", file));
      expect(record.sha256).toBe(createHash("sha256").update(contents).digest("hex"));
    }
    expect(installed.result["data"]).toMatchObject({ lock: "addons/cappy.lock.json", version: CAPPY_VERSION, files: names });
  });

  it("does not rewrite addon files or the lock on an identical install", async (): Promise<void> => {
    const project: string = path.join(harness.project, "sample game");
    await godotProject(project);
    const cmd: string[] = ["addon", "install", "sample game"];
    const installed: Awaited<ReturnType<typeof runCli>> = await runCli(harness, cmd);
    expect(installed.code).toBe(0);
    const localNote: string = path.join(project, "addons/cappy/local-note.txt");
    await writeFile(localNote, "unmanaged\n");
    const paths: string[] = z.array(z.string()).parse(installed.result["data"]["changed"]);
    const times = async (): Promise<bigint[]> =>
      Promise.all(paths.map(async (file: string): Promise<bigint> => (await stat(path.join(project, file), { bigint: true })).mtimeNs));
    const original: bigint[] = await times();
    const repeated: Awaited<ReturnType<typeof runCli>> = await runCli(harness, cmd);
    expect(repeated.result).toMatchObject({ kind: "succeeded", data: { changed: [] } });
    expect(await times()).toEqual(original);
    expect(await readFile(localNote, "utf8")).toBe("unmanaged\n");
  });

  it("finds a changed file in a nested game and repairs it only on install", async (): Promise<void> => {
    const game: string = path.join(harness.project, "game");
    await godotProject(game);
    await configure(harness, {}, { game: { command: process.execPath, args: ["--path", "game"] } });
    expect((await runCli(harness, ["addon", "install", "game"])).code).toBe(0);
    const edited: string = path.join(game, "addons/cappy/plugin.gd");
    const pristine: string = await readFile(edited, "utf8");
    await writeFile(edited, pristine + "# user edit\n");
    const result: Awaited<ReturnType<typeof runCli>> = await runCli(harness, ["doctor"]);
    expect(result.result).toMatchObject({
      kind: "succeeded",
      data: {
        checks: expect.arrayContaining([
          expect.objectContaining({ id: "addon.files", status: "warn", details: { projectDir: game, files: ["plugin.gd"] } }),
          expect.objectContaining({ id: "addon.version", status: "pass" }),
        ]),
      },
    });
    expect(await readFile(edited, "utf8")).toContain("# user edit");
    const repaired: Awaited<ReturnType<typeof runCli>> = await runCli(harness, ["addon", "install", "game"]);
    expect(repaired.result).toMatchObject({ kind: "succeeded", data: { changed: ["addons/cappy/plugin.gd"] } });
    expect(await readFile(edited, "utf8")).toBe(pristine);
  });

  it("warns about a legacy addon version even when there is no lock", async (): Promise<void> => {
    await godotProject(harness.project);
    await configure(harness);
    await mkdir(path.join(harness.project, "addons/cappy"), { recursive: true });
    await writeFile(path.join(harness.project, "addons/cappy/plugin.cfg"), '[plugin]\nversion="0.2.0"\n');
    const result: Awaited<ReturnType<typeof runCli>> = await runCli(harness, ["doctor"]);
    expect(result.result).toMatchObject({
      kind: "succeeded",
      data: {
        checks: expect.arrayContaining([
          expect.objectContaining({ id: "addon.files", status: "warn", summary: expect.stringContaining("no cappy.lock.json") }),
          expect.objectContaining({ id: "addon.version", status: "warn", summary: expect.stringContaining("0.2.0 is older") }),
        ]),
      },
    });
  });

  it("requires a Godot project and rejects extra arguments", async (): Promise<void> => {
    expect((await runCli(harness, ["addon", "install"])).result).toMatchObject({
      kind: "failed",
      error: { code: "ADDON_PROJECT_INVALID" },
    });
    expect((await runCli(harness, ["addon", "install", ".", "extra"])).result).toMatchObject({
      kind: "failed",
      error: { code: "USAGE_INVALID" },
    });
  });
});

it("warns for older Godot releases, not new, equal, unrecognized, or non-Godot versions", (): void => {
  expect(staleAddonWarning("cappy-godot", "1.9.0", "1.10.0")).toContain("1.9.0 is older");
  expect(staleAddonWarning("cappy-godot", "1.0.0-rc.2", "1.0.0-rc.10")).toContain("1.0.0-rc.2 is older");
  expect(staleAddonWarning("cappy-godot", "1.0.0-rc.1", "1.0.0")).toContain("1.0.0-rc.1 is older");
  expect(staleAddonWarning("cappy-godot", "1.0.0+local", "1.0.0")).toBeUndefined();
  expect(staleAddonWarning("cappy-godot", "1.0.0", "1.0.0-rc.1")).toBeUndefined();
  expect(staleAddonWarning("cappy-godot", "future", "1.0.0")).toBeUndefined();
  expect(staleAddonWarning("cappy-example", "0.1.0", "1.0.0")).toBeUndefined();
});
