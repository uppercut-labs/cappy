import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CAPPY_VERSION } from "@uppercut-labs/cappy-internal-core";

const REPOSITORY: string = "https://github.com/uppercut-labs/cappy";
const ADDON: string = "addons/cappy";
const LOCK: string = "addons/cappy.lock.json";
const GODOT_ADAPTER: string = "cappy-godot";

const versionPattern: RegExp =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const lockSchema = z.object({
  version: z.string().regex(versionPattern).optional(),
  files: z
    .record(z.string().refine(validRelativeName), z.object({ source: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
    .refine((files: Record<string, unknown>): boolean => Object.keys(files).length > 0),
});

type AddonLock = z.output<typeof lockSchema>;

type LockedFile = { readonly sha256: string; readonly source: string };
type ShippedFile = LockedFile & { readonly contents: Buffer };

/** Where the shipped addon and the licence that goes with it are. */
type AddonSource = { readonly root: string; readonly license: string };

export type AddonReport = {
  readonly projectDir: string;
  readonly version: string;
  readonly lock: string;
  readonly files: readonly string[];
  readonly changed: readonly string[];
};

export type AddonFinding = {
  readonly id: string;
  readonly status: "pass" | "warn" | "skip";
  readonly summary: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

function validRelativeName(name: string): boolean {
  return name.split("/").every((part: string): boolean => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== "." && part !== "..");
}

function fileHash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fileStat(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Check child paths without traversing a symlink, including a linked final file. */
async function localFile(root: string, relative: string): Promise<Buffer | undefined> {
  if (!validRelativeName(relative)) {
    throw new Error("not an addon-relative path: " + relative);
  }
  const parts: string[] = relative.split("/");
  let cursor: string = root;
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const entry: Stats | undefined = await fileStat(cursor);
    if (entry === undefined) {
      return undefined;
    }
    const directory: boolean = index < parts.length - 1;
    if (directory ? !entry.isDirectory() : !entry.isFile()) {
      throw new Error(relative + " is not a regular file inside the project");
    }
  }
  return await readFile(cursor);
}

function isOlderVersion(observed: string, current: string): boolean {
  const a: RegExpExecArray | null = versionPattern.exec(observed);
  const b: RegExpExecArray | null = versionPattern.exec(current);
  if (a === null || b === null) {
    return false;
  }
  for (const index of [1, 2, 3]) {
    const observedPart: bigint = BigInt(a[index] ?? "0");
    const currentPart: bigint = BigInt(b[index] ?? "0");
    if (observedPart !== currentPart) {
      return observedPart < currentPart;
    }
  }
  if (a[4] === undefined || b[4] === undefined) {
    return a[4] !== undefined && b[4] === undefined;
  }
  const observedParts: string[] = a[4].split(".");
  const currentParts: string[] = b[4].split(".");
  for (const [index, left] of observedParts.entries()) {
    const right: string | undefined = currentParts[index];
    if (right === undefined) {
      return false;
    }
    if (left !== right) {
      const numericLeft: boolean = /^\d+$/.test(left);
      const numericRight: boolean = /^\d+$/.test(right);
      if (numericLeft && numericRight) {
        return BigInt(left) < BigInt(right);
      }
      return numericLeft !== numericRight ? numericLeft : left < right;
    }
  }
  return observedParts.length < currentParts.length;
}

export function staleAddonWarning(name: string, version: string, current: string = CAPPY_VERSION): string | undefined {
  if (name !== GODOT_ADAPTER || !isOlderVersion(version, current)) {
    return undefined;
  }
  return "Godot addon " + version + " is older than Cappy " + current + ". Update it with cappy addon install.";
}

function addonVersion(cfg: Buffer | undefined): string | undefined {
  return /^version\s*=\s*"([^"\r\n]+)"\s*$/m.exec(cfg?.toString("utf8") ?? "")?.[1];
}

export async function inspectAddon(projectDir: string): Promise<readonly AddonFinding[]> {
  const findings: AddonFinding[] = [];
  try {
    const root: string | undefined = await realpath(projectDir).catch((): undefined => undefined);
    if (root === undefined || (await localFile(root, "project.godot")) === undefined) {
      return findings;
    }
    const lock: Buffer | undefined = await localFile(root, LOCK);
    const cfg: Buffer | undefined = await localFile(root, ADDON + "/plugin.cfg");
    if (cfg === undefined && lock === undefined) {
      return [{ id: "addon.version", status: "skip", summary: "Godot project has no installed Cappy addon", details: { projectDir } }];
    }

    const installed: string | undefined = addonVersion(cfg);
    let version: string | undefined = installed;
    if (lock === undefined) {
      findings.push({
        id: "addon.files",
        status: "warn",
        summary: "Godot addon has no cappy.lock.json; run cappy addon install to track its files.",
        details: { projectDir },
      });
    } else {
      const raw: unknown = JSON.parse(lock.toString("utf8"));
      const parsed: AddonLock = lockSchema.parse(raw);
      version = installed ?? parsed.version;
      const differences: string[] = [];
      for (const [relative, file] of Object.entries(parsed.files)) {
        const contents: Buffer | undefined = await localFile(root, ADDON + "/" + relative);
        if (contents === undefined || fileHash(contents) !== file.sha256) {
          differences.push(relative);
        }
      }
      if (cfg === undefined || (parsed.version !== undefined && parsed.version !== installed)) {
        if (!differences.includes("plugin.cfg")) {
          differences.push("plugin.cfg");
        }
      }
      const details: Readonly<Record<string, unknown>> = { projectDir, files: differences.sort() };
      findings.push(
        differences.length === 0
          ? { id: "addon.files", status: "pass", summary: "Godot addon files match cappy.lock.json", details }
          : {
              id: "addon.files",
              status: "warn",
              summary: "Godot addon files differ from cappy.lock.json: " + differences.join(", "),
              details,
            },
      );
    }

    const details: Readonly<Record<string, unknown>> = { projectDir, installed: version, cli: CAPPY_VERSION };
    if (version === undefined || !versionPattern.test(version)) {
      findings.push({ id: "addon.version", status: "warn", summary: "Godot addon's version could not be verified", details });
    } else {
      const warning: string | undefined = staleAddonWarning(GODOT_ADAPTER, version);
      findings.push(
        warning === undefined
          ? { id: "addon.version", status: "pass", summary: "Godot addon version " + version, details }
          : { id: "addon.version", status: "warn", summary: warning, details },
      );
    }
  } catch (error: unknown) {
    findings.push({
      id: "addon.files",
      status: "warn",
      summary: "Could not verify the Godot addon: " + (error instanceof Error ? error.message : String(error)),
      details: { projectDir },
    });
  }
  return findings;
}

export async function addonProject(base: string, relative: string, restrictToBase: boolean): Promise<string | undefined> {
  const target: string | undefined = await realpath(path.resolve(base, relative)).catch((): undefined => undefined);
  if (target === undefined) {
    return undefined;
  }
  if (restrictToBase) {
    const root: string = await realpath(base);
    const fromBase: string = path.relative(root, target);
    if (path.isAbsolute(fromBase) || fromBase === ".." || fromBase.startsWith(".." + path.sep)) {
      return undefined;
    }
  }
  const marker: Stats | undefined = await fileStat(path.join(target, "project.godot")).catch((): undefined => undefined);
  return marker?.isFile() === true ? target : undefined;
}

async function addonSource(): Promise<AddonSource> {
  // esbuild bundles this module into dist/cappy.js. tsc/vitest keep the source
  // tree layout, where the parent package is the internal CLI workspace.
  const installed: string = fileURLToPath(new URL("../addons/cappy", import.meta.url));
  if ((await fileStat(installed))?.isDirectory() === true) {
    return { root: installed, license: fileURLToPath(new URL("../LICENSE", import.meta.url)) };
  }
  return {
    root: fileURLToPath(new URL("../../../adapters/godot/addons/cappy", import.meta.url)),
    license: fileURLToPath(new URL("../../../LICENSE", import.meta.url)),
  };
}

async function collectAddonFiles(root: string, subdir: string, files: Map<string, ShippedFile>): Promise<void> {
  const entries: Dirent[] = await readdir(path.join(root, subdir), { withFileTypes: true });
  for (const entry of entries) {
    const name: string = subdir === "" ? entry.name : subdir + "/" + entry.name;
    if (!validRelativeName(name)) {
      throw new Error("unexpected path in the installed addon: " + name);
    }
    if (entry.isDirectory()) {
      await collectAddonFiles(root, name, files);
    } else if (entry.isFile()) {
      const contents: Buffer = await readFile(path.join(root, name));
      files.set(name, {
        contents,
        sha256: fileHash(contents),
        source: name === "LICENSE" ? "LICENSE" : "adapters/godot/" + ADDON + "/" + name,
      });
    } else {
      throw new Error("unexpected file type in the installed addon: " + name);
    }
  }
}

async function replaceFile(file: string, contents: Buffer): Promise<void> {
  const parent: string = path.dirname(file);
  await mkdir(parent, { recursive: true });
  const temp: string = await mkdtemp(path.join(parent, ".cappy-addon-"));
  try {
    const staged: string = path.join(temp, "next");
    await writeFile(staged, contents);
    await rename(staged, file);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function installGodotAddon(projectDir: string): Promise<AddonReport> {
  const location: AddonSource = await addonSource();
  const shipped: Map<string, ShippedFile> = new Map();
  await collectAddonFiles(location.root, "", shipped);
  if (addonVersion(shipped.get("plugin.cfg")?.contents) !== CAPPY_VERSION) {
    throw new Error("the packaged addon version does not match the Cappy CLI");
  }
  if (!shipped.has("LICENSE")) {
    const contents: Buffer = await readFile(location.license);
    shipped.set("LICENSE", { contents, sha256: fileHash(contents), source: "LICENSE" });
  }

  const files: Record<string, LockedFile> = {};
  const changes: Map<string, Buffer> = new Map();
  for (const name of [...shipped.keys()].sort()) {
    const file: ShippedFile | undefined = shipped.get(name);
    if (file === undefined) {
      continue;
    }
    const relative: string = ADDON + "/" + name;
    files[name] = { source: file.source, sha256: file.sha256 };
    const before: Buffer | undefined = await localFile(projectDir, relative);
    if (before === undefined || !before.equals(file.contents)) {
      changes.set(relative, file.contents);
    }
  }

  const lock: Buffer = Buffer.from(JSON.stringify({ repository: REPOSITORY, version: CAPPY_VERSION, files }, undefined, 2) + "\n");
  const before: Buffer | undefined = await localFile(projectDir, LOCK);
  if (before === undefined || !before.equals(lock)) {
    changes.set(LOCK, lock);
  }
  // Preflight all targets before writing. Replace files independently and put
  // the lock last; an interrupted install is visible to doctor and can rerun.
  for (const [relative, contents] of changes) {
    await replaceFile(path.join(projectDir, relative), contents);
  }
  return { projectDir, version: CAPPY_VERSION, lock: LOCK, files: Object.keys(files), changed: [...changes.keys()] };
}
