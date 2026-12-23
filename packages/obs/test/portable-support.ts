import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { runProcess } from "@uppercut-labs/cappy-internal-core";
import type { InstallOptions, ObsRelease, PortableObsHost } from "@uppercut-labs/cappy-internal-obs";

/** The files a real release has that Cappy checks for, with stand-in contents. */
export const RELEASE_FILES: Readonly<Record<string, string>> = {
  "bin/64bit/obs64.exe": "obs",
  "core/obs-browser/obs-browser.dll": "browser",
  "core/obs-ffmpeg/obs-ffmpeg.dll": "ffmpeg",
  "core/obs-websocket/obs-websocket.dll": "websocket",
  "core/obs-x264/obs-x264.dll": "x264",
  "core/win-capture/win-capture.dll": "capture",
  "core/win-wasapi/win-wasapi.dll": "wasapi",
  "data/libobs/default.effect": "effect",
};

/** A zip with stored (uncompressed) entries. */
export function zipOf(files: Readonly<Record<string, string>>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset: number = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes: Buffer = Buffer.from(name);
    const contents: Buffer = Buffer.from(text);
    // Shared fields: version, flags, method, time, date (1 January 1980), CRC-32, sizes, name length, extra length.
    const fields: Buffer = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x21, 8);
    fields.writeUInt32LE(crc32(contents), 10);
    fields.writeUInt32LE(contents.length, 14);
    fields.writeUInt32LE(contents.length, 18);
    fields.writeUInt16LE(nameBytes.length, 22);
    const entry: Buffer = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), fields, nameBytes, contents]);
    const trailer: Buffer = Buffer.alloc(14);
    trailer.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), fields, trailer, nameBytes]));
    local.push(entry);
    offset += entry.length;
  }
  const directory: Buffer = Buffer.concat(central);
  const end: Buffer = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export type Download = { readonly server: Server; readonly url: string; hits: number };

/** Serve one body from a loopback HTTP server. */
export async function serve(body: Buffer, status: number = 200): Promise<Download> {
  const download: { server: Server; url: string; hits: number } = { server: createServer(), url: "", hits: 0 };
  download.server.on("request", (_request, response): void => {
    download.hits += 1;
    response.writeHead(status, { "content-length": body.length });
    response.end(body);
  });
  await new Promise<void>((resolve) => download.server.listen(0, "127.0.0.1", resolve));
  download.url = `http://127.0.0.1:${(download.server.address() as AddressInfo).port}/obs.zip`;
  return download;
}

export function releaseOf(body: Buffer, url: string): ObsRelease {
  return { version: "1.2.3", url, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
}

export function hostOf(home: string, release: ObsRelease): PortableObsHost {
  return { home, platform: "win32", arch: "x64", release };
}

/** Windows runs the shipped unpacker; elsewhere the system's own zip tool stands in for it. */
export function installOptions(progress: (text: string) => void = (): void => undefined): InstallOptions {
  if (process.platform === "win32") {
    return { progress };
  }
  return { progress, unpack: (zip: string, directory: string) => runProcess("unzip", ["-q", zip, "-d", directory]) };
}

/**
 * A stand-in for obs64.exe: a Node script that reads the settings Cappy wrote
 * and serves the fake OBS on their port. Only POSIX hosts can run a script
 * under that name. `silent` never answers, and `exits` closes at once.
 * `FAKE_OBS_LOADING` makes it load slowly, and `FAKE_OBS_LOCKUPS` makes that
 * many launches lock up on their first change. `FAKE_OBS_DEAF` makes it ignore
 * a request to close, as a loading OBS does. `FAKE_OBS_RECORDING` holds the
 * fake OBS's misbehaviors while it records. It counts launches in `launches`,
 * beside itself, and writes its process ID to `recording` once it records.
 */
export async function writeFakeObsProgram(directory: string, behavior: "serves" | "silent" | "exits"): Promise<void> {
  const fakeObs: string = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures/fake-obs/dist/index.js"),
  ).href;
  const program: string = `#!${process.execPath}
const fs = require("node:fs");
const root = "../../config/obs-studio/";
fs.mkdirSync(root + "logs", { recursive: true });
fs.writeFileSync(root + "logs/2026-01-01 00-00-00.txt", "started");
fs.appendFileSync("launches", ".");
const lockedUp = fs.readFileSync("launches").length <= Number(process.env.FAKE_OBS_LOCKUPS || 0);
fs.writeFileSync("launch.json", JSON.stringify({ args: process.argv.slice(2), sentinel: fs.existsSync(root + ".sentinel") }));
fs.mkdirSync(root + ".sentinel", { recursive: true });
if (${JSON.stringify(behavior)} === "exits") process.exit(3);
setInterval(() => undefined, 1000);
if (process.env.FAKE_OBS_DEAF) process.on("SIGTERM", () => undefined);
if (${JSON.stringify(behavior)} === "serves") {
  const settings = JSON.parse(fs.readFileSync(root + "plugin_config/obs-websocket/config.json", "utf8"));
  const recordDirectory = /^FilePath=(.*)$/m.exec(fs.readFileSync(root + "basic/profiles/Cappy/basic.ini", "utf8"))[1];
  const collection = JSON.parse(fs.readFileSync(root + "basic/scenes/Cappy.json", "utf8"));
  import(${JSON.stringify(fakeObs)}).then(({ FakeObsServer }) => FakeObsServer.start({
    port: settings.server_port, password: settings.server_password, recordDirectory, lockedUp,
    scenes: collection.scene_order.map((scene) => scene.name), currentScene: collection.current_program_scene,
    windows: JSON.parse(process.env.FAKE_OBS_WINDOWS || "[]"),
    ...(process.env.FAKE_OBS_LOADING ? { loading: JSON.parse(process.env.FAKE_OBS_LOADING) } : {}),
    ...(process.env.FAKE_OBS_RECORDING ? { recording: JSON.parse(process.env.FAKE_OBS_RECORDING) } : {}),
  })).then((server) => setInterval(() => {
    if (server.recording && !fs.existsSync("recording")) fs.writeFileSync("recording", String(process.pid));
  }, 20));
}
`;
  const file: string = path.join(directory, "bin/64bit/obs64.exe");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, program);
  await chmod(file, 0o755);
}
