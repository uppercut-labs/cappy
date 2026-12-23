import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Interrupts, main } from "@uppercut-labs/cappy-internal-cli";
import { FakeObsServer, type FakeObsOptions } from "@uppercut-labs/cappy-fixture-fake-obs";
import type { HelperCommand } from "@uppercut-labs/cappy-internal-window";
import { z } from "zod";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const simulatorBin = path.join(repoRoot, "fixtures/adapter-simulator/dist/bin.js");

const envelopeBase = {
  schemaVersion: z.literal(2),
  command: z.string().min(1),
  correlationId: z.string().regex(/^op_/),
  warnings: z.array(z.string()),
};
const reportData = z.record(z.string(), z.unknown());

/** The envelope of every `--json` command and MCP tool. Strict, so a key it doesn't have, such as `ok`, fails the test. */
export const commandEnvelope = z.discriminatedUnion("kind", [
  z.strictObject({ ...envelopeBase, kind: z.literal("succeeded"), data: reportData }),
  z.strictObject({
    ...envelopeBase,
    kind: z.literal("failed"),
    error: z.looseObject({ code: z.string(), message: z.string(), operation: z.string() }),
    data: reportData.optional(),
  }),
]);
export type CommandEnvelope = z.output<typeof commandEnvelope>;

/** Read what a `--json` command printed: exactly one envelope. */
export function parseEnvelope(stdout: string): Record<string, any> {
  const result = JSON.parse(stdout) as Record<string, any>;
  commandEnvelope.parse(result);
  return result;
}

/**
 * The fake ffprobe's movie recorder support: the audio a game wrote beside its
 * frames reads as 48 kHz, and a master or lossless sequence the fake ffmpeg
 * encoded from frames reports exactly those frames, bt709-tagged.
 */
const FAKE_FFPROBE_MOVIE: string = String.raw`
if (args.includes("-select_streams")) { console.log(JSON.stringify({ streams: [{ codec_type: "audio", codec_name: "pcm_s16le", sample_rate: "48000" }] })); process.exit(0); }
let made;
try { made = JSON.parse(text.replace(/^SIZE:[^\n]*\n/, "")); } catch {}
if (made && made.derivedFrom === "frames") {
  const a = made.args;
  const rate = a[a.indexOf("-r") + 1];
  const lossless = a.includes("ffv1");
  const stream = { codec_type: "video", codec_name: lossless ? "ffv1" : "h264", width: size ? Number(size[1]) : 0, height: size ? Number(size[2]) : 0,
    pix_fmt: lossless ? "bgr0" : "yuv420p", r_frame_rate: rate + "/1", nb_read_frames: String(made.frames.length),
    color_space: "bt709", color_primaries: "bt709", color_transfer: "bt709" };
  console.log(JSON.stringify({ format: { format_name: lossless ? "matroska,webm" : "mov,mp4,m4a,3gp,3g2,mj2", duration: String(made.frames.length / Number(rate)) },
    streams: [stream].concat(a.includes("1:a") ? [{ codec_type: "audio", codec_name: "aac" }] : []) }));
  process.exit(0);
}
`;

/**
 * The fake ffmpeg's movie recorder support. Frame hashes are the SHA-256 of
 * each frame file (or of the frames a fake sequence was made from), a frame
 * whose PNG carries the text BLANK reads as a flat grey picture, and an
 * encode from frames records which frame files went in. A frame carrying
 * FAILENCODE makes the encode fail.
 */
const FAKE_FFMPEG_MOVIE: string = String.raw`
const crypto = require("node:crypto");
const at = (flag) => { const index = args.indexOf(flag); return index === -1 ? undefined : args[index + 1]; };
const sequence = (pattern, start, count) => { const files = []; for (let n = start; n < start + count; n++) files.push(pattern.replace("%08d", String(n).padStart(8, "0")).replace(/%%/g, "%")); return files; };
const input = at("-i") || "";
if (args.includes("framehash")) {
  const count = Number(at("-frames:v"));
  const files = input.includes("%08d")
    ? sequence(input, Number(at("-start_number")), count)
    : JSON.parse(fs.readFileSync(input, "utf8").replace(/^SIZE:[^\n]*\n/, "")).frames.slice(0, count);
  const lines = ["#format: frame checksums", "#hash: SHA256"];
  files.forEach((file, n) => lines.push("0, " + n + ", " + n + ", 1, 9216, " + crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")));
  fs.writeFileSync(args[args.length - 1], lines.join("\n") + "\n");
  process.exit(0);
}
if (at("-vf") !== undefined && at("-vf").includes("format=gray") && at("-f") === "rawvideo") {
  const pixels = Buffer.alloc(64 * 36, 128);
  if (!fs.readFileSync(input, "latin1").includes("BLANK")) for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37) % 256;
  fs.writeFileSync(args[args.length - 1], pixels);
  process.exit(0);
}
if (input.includes("%08d")) {
  const trim = /trim=end_frame=(\d+)/.exec(at("-vf") || "");
  const files = sequence(input, Number(at("-start_number")), trim ? Number(trim[1]) : Number(at("-frames:v")));
  if (files.some((file) => fs.readFileSync(file, "latin1").includes("FAILENCODE"))) { console.error("Encoding failed!"); process.exit(1); }
  const png = fs.readFileSync(files[0]);
  fs.writeFileSync(args[args.length - 1], "SIZE:" + png.readUInt32BE(16) + "x" + png.readUInt32BE(20) + "\n" + JSON.stringify({ derivedFrom: "frames", frames: files, args }) + "\n");
  process.exit(0);
}
`;

/**
 * The fake ffmpeg's finished-video check: the log FFmpeg would write for a
 * two-second master with a moving picture and, per sound track, an audible
 * sound. Text in the master selects a failure: VIDEOBLACK is black throughout,
 * VIDEOFROZEN stands still for eight seconds, VIDEOSILENT has silent tracks,
 * VIDEOLATE is black for its first one and a half seconds,
 * and VIDEOGARBAGE logs nothing the check can read.
 */
const FAKE_FFMPEG_CHECK: string = String.raw`
if ((args[args.indexOf("-filter_complex") + 1] || "").includes("blackdetect")) {
  const master = fs.readFileSync(args[args.indexOf("-i") + 1], "latin1");
  if (master.includes("VIDEOGARBAGE")) { console.error("[Parsed_metadata_5 @ 0x1] a format nobody knows"); process.exit(0); }
  const black = master.includes("VIDEOBLACK");
  const frozen = master.includes("VIDEOFROZEN");
  const frames = frozen ? 240 : 60;
  const edge = (frame, kind) => {
    console.error("[Parsed_metadata_5 @ 0x1] frame:" + frame + "   pts:" + frame + "   pts_time:" + frame / 30);
    console.error("[Parsed_metadata_5 @ 0x1] lavfi.black_" + kind + "=" + frame / 30);
  };
  if (black) { edge(0, "start"); edge(frames, "end"); }
  if (master.includes("VIDEOLATE")) { edge(0, "start"); edge(45, "end"); }
  edge(frames + 1, "start");
  if (black || frozen) {
    console.error("[Parsed_freezedetect_7 @ 0x2] lavfi.freezedetect.freeze_start: 0");
    console.error("[Parsed_freezedetect_7 @ 0x2] lavfi.freezedetect.freeze_end: " + frames / 30);
  }
  for (const track of args[args.indexOf("-filter_complex") + 1].match(/volumedetect@a\d+/g) || []) {
    const silent = master.includes("VIDEOSILENT");
    console.error("[" + track + " @ 0x3] n_samples: 96000");
    console.error("[" + track + " @ 0x3] mean_volume: " + (silent ? "-91.0" : "-20.0") + " dB");
    console.error("[" + track + " @ 0x3] max_volume: " + (silent ? "-91.0" : "-6.0") + " dB");
  }
  process.exit(0);
}
`;

/**
 * Fake ffprobe: valid JSON for any file unless its content contains CORRUPT.
 * Content starting with SIZE:<w>x<h> reports that video size.
 */
const FAKE_FFPROBE = `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "-hide_banner") { console.log("ffprobe version 9.9.9-fake"); process.exit(0); }
let text = "";
try { text = fs.readFileSync(args[args.length - 1], "utf8"); } catch {}
if (text.includes("CORRUPT")) { console.error("Invalid data found when processing input"); process.exit(1); }
const size = /^SIZE:(\\d+)x(\\d+)/.exec(text);
${FAKE_FFPROBE_MOVIE}
console.log(JSON.stringify({ format: { format_name: "matroska,webm", duration: "2.000" }, streams: [
  { codec_type: "video", codec_name: "h264", width: size ? Number(size[1]) : 1280, height: size ? Number(size[2]) : 720 },
  { codec_type: "audio", codec_name: "aac" } ] }));
`;

/**
 * Fake ffmpeg: writes its output file (the last argument). The derivative
 * role, which appears in the output file name, selects a failure mode:
 * fail-* exits 1, empty-* writes an empty file, missing-* writes nothing,
 * corrupt-* writes bytes the fake ffprobe rejects. Otherwise the output is
 * JSON recording the arguments, so tests can check seek times. A comparison
 * also writes SSIM/PSNR stats files: 1.0 throughout for identical inputs, a
 * dip at frame 2 otherwise, and a failure when the second input contains
 * FAILCMP. Worst-frame extraction writes each still, and fails when the
 * second input contains FAILSTILL.
 */
const FAKE_FFMPEG = `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "-hide_banner") { console.log("ffmpeg version 9.9.9-fake"); process.exit(0); }
${FAKE_FFMPEG_CHECK}
${FAKE_FFMPEG_MOVIE}
const output = args[args.length - 1];
const name = path.basename(output);
const graph = args[args.indexOf("-filter_complex") + 1] || "";
if (graph.includes("ssim=stats_file=")) {
  // A comparison: identical inputs score 1, different ones dip at frame 2.
  const inputs = args.flatMap((arg, i) => (arg === "-i" ? [fs.readFileSync(args[i + 1], "utf8")] : []));
  if (inputs[1].includes("FAILCMP")) { console.error("Comparison failed!"); process.exit(1); }
  const fps = Number(/fps=([0-9.]+)/.exec(graph)[1]);
  const frames = Math.max(3, Math.round(Number(args[args.indexOf("-t") + 1]) * fps));
  const same = inputs[0] === inputs[1];
  let ssim = "", psnr = "";
  for (let n = 1; n <= frames; n++) {
    const score = same ? 1 : n === 2 ? 0.5 : 0.99;
    ssim += "n:" + n + " Y:" + score + " U:" + score + " V:" + score + " All:" + score.toFixed(6) + " (" + (same ? "inf" : "20.0") + ")\\n";
    psnr += "n:" + n + " mse_avg:0.00 psnr_avg:" + (same ? "inf" : n === 2 ? "12.50" : "40.00") + " psnr_y:0\\n";
  }
  fs.writeFileSync(/ssim=stats_file=([^\\[]+)\\[/.exec(graph)[1], ssim);
  fs.writeFileSync(/psnr=stats_file=([^\\[]+)\\[/.exec(graph)[1], psnr);
  fs.writeFileSync(output, JSON.stringify({ derivedFrom: "comparison", args }) + "\\n");
  process.exit(0);
}
if (graph.includes("blend=all_mode=difference")) {
  // Worst-frame stills: every "-update 1 <file>" output.
  const inputs = args.flatMap((arg, i) => (arg === "-i" ? [fs.readFileSync(args[i + 1], "utf8")] : []));
  if (inputs[1].includes("FAILSTILL")) { console.error("Still extraction failed!"); process.exit(1); }
  args.forEach((arg, i) => { if (args[i - 2] === "-update") fs.writeFileSync(arg, JSON.stringify({ derivedFrom: "still", args }) + "\\n"); });
  process.exit(0);
}
if (name.startsWith(".fail-")) { console.error("Conversion failed!"); process.exit(1); }
if (name.startsWith(".empty-")) fs.writeFileSync(output, "");
else if (name.startsWith(".missing-")) {}
else if (name.startsWith(".corrupt-")) fs.writeFileSync(output, "CORRUPT\\n");
else fs.writeFileSync(output, JSON.stringify({ derivedFrom: "input", args }) + "\\n");
`;

/**
 * Write a fake media tool as a Node script plus an executable launcher:
 * a `.cmd` file on Windows (exercising Cappy's cmd.exe path) and a shell
 * script elsewhere. Returns the launcher path.
 */
export async function writeFakeTool(directory: string, tool: "ffmpeg" | "ffprobe"): Promise<string> {
  const script = path.join(directory, `fake-${tool}.cjs`);
  await writeFile(script, tool === "ffmpeg" ? FAKE_FFMPEG : FAKE_FFPROBE);
  if (process.platform === "win32") {
    const launcher = path.join(directory, `fake-${tool}.cmd`);
    await writeFile(launcher, `@"${process.execPath}" "${script}" %*\r\n`);
    return launcher;
  }
  const launcher = path.join(directory, `fake-${tool}`);
  await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(launcher, 0o755);
  return launcher;
}

export interface Harness {
  readonly project: string;
  readonly obsOutput: string;
  obs: FakeObsServer;
  readonly tools: { readonly ffmpeg: string; readonly ffprobe: string };
}

export async function createHarness(prefix: string): Promise<Harness> {
  const project = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const obsOutput = path.join(project, "obs-recordings");
  await mkdir(obsOutput);
  const tools = { ffmpeg: await writeFakeTool(project, "ffmpeg"), ffprobe: await writeFakeTool(project, "ffprobe") };
  return { project, obsOutput, obs: undefined as unknown as FakeObsServer, tools };
}

export async function disposeHarness(harness: Harness): Promise<void> {
  await harness.obs?.close();
  await rm(harness.project, { recursive: true, force: true });
}

/** Start the fake OBS and write a project config that uses the simulator and fake media tools. */
export async function configure(harness: Harness, obsOptions: FakeObsOptions = {}, config: Record<string, unknown> = {}): Promise<void> {
  harness.obs = await FakeObsServer.start({
    recordDirectory: harness.obsOutput,
    scenes: ["Gameplay", "Capture"],
    masterBytes: Buffer.from("m".repeat(2048)),
    ...obsOptions,
  });
  await writeFile(
    path.join(harness.project, "cappy.config.json"),
    JSON.stringify({
      schemaVersion: 1,
      project: { id: "sim", name: "Simulator Project" },
      game: { command: process.execPath, args: [simulatorBin] },
      adapter: { port: 0 },
      obs: { url: harness.obs.url, scene: "Capture" },
      tools: harness.tools,
      presets: { trailer: { scene: "Capture" } },
      timeouts: { connectMs: 5_000, readyMs: 5_000, obsMs: 1_000, processMs: 60_000 },
      ...config,
    }),
  );
}

/** Interrupts whose cancel, like a Ctrl+C, comes once something has happened, or `laterMs` after that. */
export function cancelWhen(happened: () => boolean, laterMs: number = 0): () => Interrupts {
  return (): Interrupts => {
    let poll: NodeJS.Timeout | undefined;
    const cancel: Promise<void> = new Promise<void>((resolve: () => void): void => {
      poll = setInterval((): void => {
        if (happened()) {
          clearInterval(poll);
          setTimeout(resolve, laterMs);
        }
      }, 10);
    });
    return { stop: new Promise<void>(() => undefined), cancel, dispose: (): void => clearInterval(poll) };
  };
}

export async function runCli(
  harness: Harness,
  args: string[],
  options: { sim?: Record<string, unknown>; interrupts?: () => Interrupts; env?: NodeJS.ProcessEnv; windowHelper?: HelperCommand } = {},
): Promise<{ code: number; result: Record<string, any> }> {
  let stdout = "";
  const code = await main([...args, "--json", "-C", harness.project], {
    cwd: repoRoot,
    env: { ...process.env, ...options.env, CAPPY_SIM_OPTIONS: JSON.stringify(options.sim ?? {}) },
    write: (text) => {
      stdout += text;
    },
    writeError: () => undefined,
    ...(options.interrupts === undefined ? {} : { listenForInterrupts: options.interrupts }),
    ...(options.windowHelper === undefined ? {} : { windowHelper: options.windowHelper }),
  });
  return { code, result: parseEnvelope(stdout) };
}
