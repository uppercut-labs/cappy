import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireRunLock, liveCorrelationIds } from "@uppercut-labs/cappy-internal-cli";
import { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";

describe("run locks", () => {
  let project: string;
  let workspace: ManagedWorkspace;
  let locks: string;

  beforeEach(async (): Promise<void> => {
    project = await mkdtemp(path.join(tmpdir(), "cappy-locks-"));
    const opened = await ManagedWorkspace.open({ projectDir: project });
    if (opened.kind === "failed") {
      throw new Error(opened.error.message);
    }
    workspace = opened.value;
    locks = path.join(workspace.area("cache"), "running");
    await mkdir(locks, { recursive: true });
  });

  afterEach(async (): Promise<void> => {
    await rm(project, { recursive: true, force: true });
  });

  it("lists a running command until it releases its lock", async (): Promise<void> => {
    const release = await acquireRunLock(workspace, "op_running");
    expect(await liveCorrelationIds(workspace)).toEqual(new Set(["op_running"]));
    await release();
    expect(await liveCorrelationIds(workspace)).toEqual(new Set());
  });

  it("treats a lock that holds something else as a running command, and leaves it in place", async (): Promise<void> => {
    await writeFile(path.join(locks, "op_empty.json"), "{}");
    await writeFile(path.join(locks, "op_no_pid.json"), JSON.stringify({ correlationId: "op_no_pid", host: hostname() }));
    await writeFile(path.join(locks, "op_garbled.json"), "not JSON");
    expect(await liveCorrelationIds(workspace)).toEqual(new Set(["op_empty", "op_no_pid", "op_garbled"]));
    expect((await readdir(locks)).sort()).toEqual(["op_empty.json", "op_garbled.json", "op_no_pid.json"]);
  });
});
