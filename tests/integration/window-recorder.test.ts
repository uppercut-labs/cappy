import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { manifestSchema } from "@uppercut-labs/cappy-internal-core";
import { repoRoot } from "../../packages/cli/test/support.js";

/*
 * Real window captures on Apple silicon macOS. They open a small window and
 * sound a quiet tone, so they are opt-in: CAPPY_WINDOW_SMOKE=1, on an unlocked
 * desktop, with FFmpeg on PATH, Swift from Xcode, and Screen Recording allowed
 * for the application the tests run in.
 *
 * The fixture turns its window white and starts the tone at the moment its
 * adapter reports FLASH, so the picture, the sound, and the timeline can be
 * compared.
 */

const recorder: string = path.join(repoRoot, "packages/window/prebuilt/cappy-window-recorder");
const cli: string = path.join(repoRoot, "packages/cli/bin/cappy.js");

function reasonToSkip(): string | undefined {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    return `needs Apple silicon macOS, and this is ${process.platform} ${process.arch}`;
  }
  if (process.env["CAPPY_WINDOW_SMOKE"] !== "1") {
    return "opens a window; set CAPPY_WINDOW_SMOKE=1 to run it";
  }
  // A checkout copied from Windows has lost the executable bit, which Cappy also restores before it starts the program.
  chmodSync(recorder, 0o755);
  const check = spawnSync(recorder, ["check"], { encoding: "utf8" });
  return check.stdout.includes('"screenRecording":true') ? undefined : "macOS does not let this process record the screen";
}
const skipReason: string | undefined = reasonToSkip();

type Run = { readonly code: number | null; readonly result: Record<string, any> };

describe.skipIf(skipReason !== undefined)(
  `window recorder on a real window${skipReason === undefined ? "" : ` (skipped: ${skipReason})`}`,
  { timeout: 120_000 },
  () => {
    let holder: string;
    let project: string;
    let application: string;

    beforeAll(async () => {
      holder = await realpath(await mkdtemp(path.join(tmpdir(), "cappy-window-smoke-")));
      application = path.join(holder, "cappy-window-app");
      execFileSync("xcrun", [
        "swiftc",
        "-suppress-warnings",
        "-swift-version",
        "5",
        "-o",
        application,
        path.join(repoRoot, "fixtures/window-app/WindowApp.swift"),
      ]);
    }, 180_000);

    afterAll(async () => {
      await rm(holder, { recursive: true, force: true });
    });

    beforeEach(async () => {
      project = await mkdtemp(path.join(holder, "project-"));
      const window = { kind: "window", application: "cappy-window-app" };
      await writeFile(
        path.join(project, "cappy.config.json"),
        JSON.stringify({
          schemaVersion: 1,
          project: { id: "window-smoke", name: "Window Smoke" },
          game: { command: process.execPath, args: [path.join(repoRoot, "fixtures/window-app/adapter.mjs"), application] },
          adapter: { port: 0, expectedAdapter: "cappy-window-fixture" },
          presets: { window: { recorder: window, check: {} }, missing: { recorder: { ...window, title: "Another Title", waitMs: 5_000 } } },
          defaultPreset: "window",
        }),
      );
    });

    async function cappy(args: readonly string[], interruptWhen?: Promise<void>, directory: string = project): Promise<Run> {
      const child = spawn(process.execPath, [cli, ...args, "--json", "-C", directory], { stdio: ["ignore", "pipe", "inherit"] });
      let stdout: string = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      if (interruptWhen !== undefined) {
        await interruptWhen;
        child.kill("SIGINT");
      }
      return { code: await closed, result: JSON.parse(await closed.then(() => stdout)) as Record<string, any> };
    }

    /** Resolves two seconds into a recording, however long the application took to open its window. */
    async function twoSecondsRecorded(): Promise<void> {
      const captures: string = path.join(project, ".cappy/captures");
      for (;;) {
        const files: string[] = await readdir(captures, { recursive: true }).catch((): string[] => []);
        if (files.some((file: string): boolean => file.endsWith("recording.mp4"))) {
          return delay(2_000);
        }
        await delay(50);
      }
    }

    function media(tool: "ffmpeg" | "ffprobe", args: readonly string[]): string {
      const run = spawnSync(tool, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      return `${run.stdout}${run.stderr}`;
    }

    async function masterOf(result: Record<string, any>): Promise<string> {
      const manifest: unknown = JSON.parse(await readFile(path.join(project, ".cappy", result["data"]["manifest"]), "utf8"));
      expect(manifestSchema.safeParse(manifest).error).toBeUndefined();
      return path.join(project, ".cappy", result["data"]["artifacts"][0]["path"]);
    }

    /** The master's video frames, its rate, and its length in seconds, from a full decode. */
    function decoded(master: string): { readonly frames: number; readonly rate: string; readonly codec: string } {
      const [stream] = JSON.parse(
        media("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v", "-show_streams", "-of", "json", master]),
      )["streams"];
      return { frames: Number(stream["nb_read_frames"]), rate: stream["avg_frame_rate"], codec: stream["codec_name"] };
    }

    it("puts the picture, the sound, and the events of two captures in a row at the same times", async () => {
      for (const take of [1, 2]) {
        const { code, result } = await cappy(["run", "flash"]);
        expect(code, JSON.stringify(result["error"])).toBe(0);
        expect(result["data"]).toMatchObject({
          take,
          recorder: "window",
          window: { application: "cappy-window-app", title: "Cappy Window Fixture" },
        });
        const master: string = await masterOf(result);
        const video = decoded(master);
        expect(video).toMatchObject({ rate: "60/1", codec: "h264" });
        expect(video.frames).toBeGreaterThan(3 * 60 - 1);
        // The sound covers the whole picture, from the first frame to the last.
        const [sound] = JSON.parse(media("ffprobe", ["-v", "error", "-select_streams", "a", "-show_streams", "-of", "json", master]))[
          "streams"
        ];
        expect(Number(sound["start_time"])).toBeLessThan(0.05);
        expect(Number(sound["duration"])).toBeGreaterThan(video.frames / 60 - 0.1);

        const flash: number = result["data"]["timeline"].find((event: { type: string }) => event.type === "FLASH")["t"];
        const brightness: string = media("ffmpeg", [
          "-v",
          "error",
          "-i",
          master,
          "-vf",
          "crop=100:40:iw/2:ih/3,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-",
          "-f",
          "null",
          "-",
        ]);
        const white = [...brightness.matchAll(/pts_time:([\d.]+)\s+lavfi\.signalstats\.YAVG=([\d.]+)/g)].find(
          (match) => Number(match[2]) > 200,
        );
        const tone = /silence_end: ([\d.]+)/.exec(media("ffmpeg", ["-i", master, "-af", "silencedetect=n=-60dB:d=0.3", "-f", "null", "-"]));
        // A few frames pass between asking the application to change and its window showing it.
        expect(Number(white?.[1]) * 1000).toBeGreaterThan(flash - 40);
        expect(Number(white?.[1]) * 1000).toBeLessThan(flash + 150);
        expect(Number(tone?.[1]) * 1000).toBeGreaterThan(flash - 40);
        expect(Number(tone?.[1]) * 1000).toBeLessThan(flash + 250);
      }
    });

    it("records two projects at the same time without one ending the other", async () => {
      const long: Promise<Run> = cappy(["run", "flash", "--param", "seconds=9"]);
      await delay(4_000);
      const second: string = await mkdtemp(path.join(holder, "project-"));
      await writeFile(path.join(second, "cappy.config.json"), await readFile(path.join(project, "cappy.config.json"), "utf8"));
      const short: Run = await cappy(["run", "flash", "--param", "seconds=2"], undefined, second);
      expect(short.code, JSON.stringify(short.result["error"])).toBe(0);
      const { code, result } = await long;
      expect(code, JSON.stringify(result["error"])).toBe(0);
      expect(decoded(await masterOf(result)).frames).toBeGreaterThan(9 * 60 - 1);
    });

    it("records an application's own sound and not another's, and knows an application without a Dock icon", async () => {
      // Started by macOS itself, so it is an application of its own and not part of this terminal session.
      const contents: string = path.join(holder, "Sounding.app/Contents");
      await mkdir(path.join(contents, "MacOS"), { recursive: true });
      await copyFile(application, path.join(contents, "MacOS/sounding"));
      await writeFile(
        path.join(contents, "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.cappy-sounding</string><key>CFBundleExecutable</key><string>sounding</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`,
      );
      execFileSync("open", ["-n", path.dirname(contents), "--args", "--sound-for", "25"]);
      const silent = spawn(application, [], { stdio: ["pipe", "ignore", "inherit"] });
      try {
        const peakOf = async (name: string): Promise<number> => {
          const output: string = path.join(project, "sound.mp4");
          await rm(output, { force: true });
          const recording = spawn(recorder, ["record", "--application", name, "--output", output], {
            stdio: ["pipe", "ignore", "inherit"],
          });
          const closed = new Promise<void>((resolve) => recording.once("close", () => resolve()));
          await delay(5_000);
          recording.stdin.end();
          await closed;
          return Number(/max_volume: (-?[\d.]+) dB/.exec(media("ffmpeg", ["-i", output, "-af", "volumedetect", "-f", "null", "-"]))?.[1]);
        };
        expect(await peakOf("com.example.cappy-sounding")).toBeGreaterThan(-70);
        expect(await peakOf("cappy-window-app")).toBeLessThan(-70);
        // Still sounding, so the silence before was not the end of the tone.
        expect(await peakOf("com.example.cappy-sounding")).toBeGreaterThan(-70);
      } finally {
        silent.stdin.end();
      }
    });

    it("names the titles it saw when none matches", async () => {
      const { code, result } = await cappy(["run", "flash", "-p", "missing"]);
      expect(code).toBe(1);
      expect(result["error"]).toMatchObject({ code: "WINDOW_NOT_FOUND", details: { titles: ["Cappy Window Fixture"] } });
    });

    it("keeps a playable recording when the application quits in the middle", async () => {
      const { code, result } = await cappy(["run", "flash", "--param", "quit=true"]);
      expect(code).toBe(1);
      expect(result["error"]["code"]).toBe("WINDOW_NOT_FOUND");
      expect(decoded(await masterOf(result)).frames).toBeGreaterThan(60);
    });

    it("completes the recording on Ctrl+C", async () => {
      const { code, result } = await cappy(["run", "flash", "--param", "seconds=30"], twoSecondsRecorded());
      expect(code).toBe(130);
      expect(result["data"]["state"]).toBe("cancelled");
      expect(decoded(await masterOf(result)).frames).toBeGreaterThan(60);
    });
  },
);
