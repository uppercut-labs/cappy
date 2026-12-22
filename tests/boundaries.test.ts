import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packagesDir = path.join(repoRoot, "packages");

// Build output. `.agents` and `addons` are the copies of the agent skill and the Godot addon that
// `npm run build:distribution` puts in the distribution package, which ships Godot material on purpose.
const generated: Set<string> = new Set(["node_modules", "dist", ".agents", "addons"]);

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && /\.(ts|js|mjs|cjs|json)$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file: string) => !file.split(path.sep).some((segment: string) => generated.has(segment)));
}

describe("package boundaries", () => {
  it("keeps shared TypeScript libraries free of engine-specific application glue", async () => {
    const packages = await readdir(packagesDir, { withFileTypes: true });
    expect(packages.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    // The CLI is the application edge: it installs the Godot addon and surfaces diagnostics.
    // Shared libraries still cannot incorporate any Godot-specific code.
    for (const pkg of packages.filter((entry) => entry.isDirectory() && entry.name !== "cli")) {
      for (const file of await sourceFiles(path.join(packagesDir, pkg.name))) {
        if (/godot/i.test(await readFile(file, "utf8"))) {
          offenders.push(path.relative(repoRoot, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("does not add a Godot runtime dependency to the CLI", async () => {
    const manifest: string = await readFile(path.join(packagesDir, "cli/package.json"), "utf8");
    expect(manifest).not.toMatch(/godot/i);
  });
});

describe("Godot adapter boundary", () => {
  it("keeps recorder and media tooling out of the Godot addon and demo", async () => {
    const offenders: string[] = [];
    for (const dir of ["adapters/godot", "fixtures/godot-demo"]) {
      const entries = await readdir(path.join(repoRoot, dir), { withFileTypes: true, recursive: true });
      for (const entry of entries.filter((item) => item.isFile() && /\.(gd|godot|tscn|cfg)$/.test(item.name))) {
        const file = path.join(entry.parentPath, entry.name);
        if (/\bobs\b|obs-?websocket|ffmpeg|ffprobe/i.test(await readFile(file, "utf8"))) {
          offenders.push(path.relative(repoRoot, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
