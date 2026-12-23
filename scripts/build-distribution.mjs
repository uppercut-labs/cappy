import console from "node:console";
import { copyFile, chmod, cp, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { RECORDER_NAME, nativeDir, prebuiltRecorder, recorderProblem } from "./window-recorder.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const packageDir = path.join(root, "packages/cappy");
const outputDir = path.join(packageDir, "dist");

await mkdir(outputDir, { recursive: true });
await copyFile(path.join(root, "LICENSE"), path.join(packageDir, "LICENSE"));

// The package carries the agent skill and the Godot addon, so an install from
// npm has everything and the addon always matches the CLI version.
for (const [from, to] of [
  [".agents/skills/cappy", ".agents/skills/cappy"],
  ["adapters/godot/addons/cappy", "addons/cappy"],
]) {
  await rm(path.join(packageDir, to), { recursive: true, force: true });
  await cp(path.join(root, from), path.join(packageDir, to), { recursive: true });
}
await copyFile(path.join(root, "LICENSE"), path.join(packageDir, "addons/cappy/LICENSE"));

// The macOS window recorder ships as a built program beside its sources. A build that does not match them
// is left out, and the package check then refuses the tarball.
const recorderDir = path.join(packageDir, "native/window-recorder");
await rm(recorderDir, { recursive: true, force: true });
await mkdir(recorderDir, { recursive: true });
for (const file of await readdir(nativeDir)) {
  await copyFile(path.join(nativeDir, file), path.join(recorderDir, file));
}
const problem = recorderProblem();
if (problem === undefined) {
  await copyFile(prebuiltRecorder, path.join(recorderDir, RECORDER_NAME));
  await chmod(path.join(recorderDir, RECORDER_NAME), 0o755);
} else {
  console.error(`warning: this package is incomplete and must not be released: ${problem}`);
}

await build({
  entryPoints: [path.join(root, "packages/cli/src/bin.ts")],
  outfile: path.join(outputDir, "cappy.js"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  conditions: ["source"],
  external: ["node:*", "ws", "zod", "@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/*"],
  sourcemap: false,
  legalComments: "none",
});
await chmod(path.join(outputDir, "cappy.js"), 0o755);
