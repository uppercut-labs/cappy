import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Result,
  type VideoCheck,
  parseConfig,
  resolveExecutable,
  runProcess,
  videoCheckSchema,
} from "@uppercut-labs/cappy-internal-core";
import {
  type VideoJudgement,
  type VideoMeasurement,
  checkVideo,
  isVideoCheckOn,
  judgeVideo,
  measureVideo,
  parseVideoLog,
} from "@uppercut-labs/cappy-internal-media";

/** A preset's `check` as configuration reads it. */
function presetCheck(check: unknown) {
  const parsed = parseConfig({
    schemaVersion: 1,
    project: { id: "p", name: "P" },
    game: { command: "game" },
    adapter: { port: 0 },
    presets: { a: check === undefined ? {} : { check } },
  });
  if (parsed.kind === "failed") {
    throw new Error(JSON.stringify(parsed.error.details));
  }
  return parsed.value.presets["a"]?.check;
}

/** A measured master without a sound track. */
const quiet: VideoMeasurement = {
  durationMs: 10_000,
  blackMs: 0,
  isAllBlack: false,
  blackStretches: [],
  longestStillMs: 400,
  audioTracks: 0,
};
const good: VideoMeasurement = { ...quiet, audioTracks: 1, loudest: { peakDb: -6, meanDb: -20 } };

const verdicts = (judged: VideoJudgement): string[] => [
  judged.report.black.verdict,
  judged.report.frozen.verdict,
  judged.report.sound.verdict,
];

describe("judging a measured master", () => {
  it("passes a master with a moving picture and sound, with or without a check key", () => {
    for (const check of [undefined, presetCheck({})]) {
      const judged: VideoJudgement = judgeVideo(good, check);
      expect(verdicts(judged)).toEqual(["passed", "passed", "passed"]);
      expect(judged.failure).toBeUndefined();
      expect(judged.checks.map((entry) => [entry.name, entry.passed])).toEqual([
        ["video.black", true],
        ["video.frozen", true],
        ["video.sound", true],
      ]);
      expect(videoCheckSchema.safeParse(judged.report).success).toBe(true);
    }
  });

  it("judges a preset without a check key exactly as one with an empty check", () => {
    const masters: readonly VideoMeasurement[] = [
      good,
      quiet,
      { ...good, longestStillMs: 7_200, loudest: { peakDb: -91, meanDb: -91 } },
      { ...good, isAllBlack: true, blackMs: 10_000, longestStillMs: 10_000 },
    ];
    for (const master of masters) {
      expect(judgeVideo(master, undefined)).toEqual(judgeVideo(master, presetCheck({})));
    }
    expect(judgeVideo({ ...good, longestStillMs: 7_200 }, undefined)).toMatchObject({
      report: { frozen: { verdict: "failed", longestMs: 7_200, maxMs: 5_000 } },
      failure: { code: "VIDEO_FROZEN", message: "the picture stood still for 7.2 s; the limit is 5 s" },
    });
  });

  it("fails a frozen or silent master, naming the first problem and listing all", () => {
    const judged: VideoJudgement = judgeVideo({ ...quiet, longestStillMs: 5_001 }, undefined);
    expect(judged.failure?.code).toBe("VIDEO_FROZEN");
    expect(judged.failure?.details?.["failed"]).toEqual(["VIDEO_FROZEN", "VIDEO_SILENT"]);
    expect(judged.failure?.message).toContain("no audio stream");
    expect(judged.checks.map((entry) => [entry.name, entry.passed])).toEqual([
      ["video.black", true],
      ["video.frozen", false],
      ["video.sound", false],
    ]);
  });

  it("fails a still stretch only when it is longer than maxMs", () => {
    const check = presetCheck({ frozen: { maxMs: 2_000 } });
    expect(judgeVideo({ ...good, longestStillMs: 2_000 }, check).report.frozen.verdict).toBe("passed");
    expect(judgeVideo({ ...good, longestStillMs: 2_001 }, check).report.frozen.verdict).toBe("failed");
  });

  it("reports a black master that does not move as black only", () => {
    const judged: VideoJudgement = judgeVideo({ ...good, isAllBlack: true, blackMs: 10_000, longestStillMs: 10_000 }, presetCheck({}));
    expect(verdicts(judged)).toEqual(["failed", "skipped", "passed"]);
    expect(judged.failure?.details?.["failed"]).toEqual(["VIDEO_BLACK"]);
  });

  it("turns single checks off, and then judges a still black picture as frozen", () => {
    const stillBlack: VideoMeasurement = { ...quiet, isAllBlack: true, longestStillMs: 10_000 };
    const silentOnly: VideoJudgement = judgeVideo(stillBlack, presetCheck({ black: false, frozen: false }));
    expect(verdicts(silentOnly)).toEqual(["off", "off", "failed"]);
    expect(silentOnly.report.frozen).toEqual({ verdict: "off", longestMs: 10_000 });
    const frozen: VideoJudgement = judgeVideo(stillBlack, presetCheck({ black: false, sound: false }));
    expect(verdicts(frozen)).toEqual(["off", "failed", "off"]);
    expect(isVideoCheckOn(presetCheck({ black: false, frozen: false, sound: false }))).toBe(false);
    expect(isVideoCheckOn(undefined)).toBe(true);
  });
});

describe("a picture that is black when the scenario starts", () => {
  const blackFrom = (startMs: number, endMs: number): VideoMeasurement => ({
    ...good,
    blackMs: endMs - startMs,
    blackStretches: [{ startMs, endMs }],
  });
  const scenario = (atMs: number) => ({ name: "scenario", atMs }) as const;

  it("is a warning that says for how long, and does not fail the capture", () => {
    const judged: VideoJudgement = judgeVideo(blackFrom(0, 8_150), undefined, scenario(7_113));
    expect(judged.warnings).toEqual(["the picture is black for the first 1.04 s of the scenario; its window may have opened late"]);
    expect(judged.failure).toBeUndefined();
    expect(judged.report.black).toEqual({ verdict: "passed", blackMs: 8_150, durationMs: 10_000, blackAtStartMs: 1_037 });
    expect(videoCheckSchema.safeParse(judged.report).success).toBe(true);
    expect(judgeVideo(blackFrom(0, 8_150), undefined, { name: "replay", atMs: 7_113 }).warnings[0]).toContain("of the replay;");
  });

  it("is only measured, and not warned about, up to a quarter of a second", () => {
    expect(judgeVideo(blackFrom(0, 1_250), undefined, scenario(1_000))).toMatchObject({
      warnings: [],
      report: { black: { blackAtStartMs: 250 } },
    });
    expect(judgeVideo(blackFrom(0, 1_251), undefined, scenario(1_000)).warnings).toHaveLength(1);
  });

  it.each([
    ["before the start", blackFrom(0, 900)],
    ["until the start", blackFrom(0, 1_000)],
    ["later on", blackFrom(1_001, 4_000)],
    ["never", good],
  ])("is not a picture that is black %s", (_when, measuredVideo) => {
    const judged: VideoJudgement = judgeVideo(measuredVideo, undefined, scenario(1_000));
    expect(judged.warnings).toEqual([]);
    expect(judged.report.black).not.toHaveProperty("blackAtStartMs");
  });

  it("says nothing more about a master that fails as black, or with the black check off", () => {
    const allBlack: VideoMeasurement = { ...blackFrom(0, 10_000), isAllBlack: true };
    expect(judgeVideo(allBlack, undefined, scenario(1_000))).toMatchObject({ warnings: [], failure: { code: "VIDEO_BLACK" } });
    expect(judgeVideo(blackFrom(0, 8_150), presetCheck({ black: false }), scenario(7_113)).warnings).toEqual([]);
  });
});

/** Lines as the check's FFmpeg run logs them. */
function log(parts: {
  edges?: readonly (readonly ["start" | "end", number])[];
  still?: readonly (readonly [number, number])[];
  peaks?: readonly number[];
}): string {
  const edges = parts.edges ?? [["start", 61]];
  return [
    "Input #0, matroska,webm, from 'master.mkv':",
    ...edges.flatMap(([kind, frame]) => [
      `[Parsed_metadata_5 @ 0x1] frame:${frame}    pts:${frame * 33}    pts_time:${frame / 30}`,
      `[Parsed_metadata_5 @ 0x1] lavfi.black_${kind}=${frame / 30}`,
    ]),
    ...(parts.still ?? []).flatMap(([start, end]) => [
      `[Parsed_freezedetect_7 @ 0x2] lavfi.freezedetect.freeze_start: ${start}`,
      `[Parsed_freezedetect_7 @ 0x2] lavfi.freezedetect.freeze_duration: ${end - start}`,
      `[Parsed_freezedetect_7 @ 0x2] lavfi.freezedetect.freeze_end: ${end}`,
    ]),
    // FFmpeg 9 logs an empty count for an instance it sets up and discards.
    ...(parts.peaks ?? []).flatMap((peak, track) => [
      `[volumedetect@a${track} @ 0x3] n_samples: 0`,
      `[volumedetect@a${track} @ 0x4] n_samples: 96000`,
      `[volumedetect@a${track} @ 0x4] mean_volume: ${(peak - 3).toFixed(1)} dB`,
      `[volumedetect@a${track} @ 0x4] max_volume: ${peak.toFixed(1)} dB`,
    ]),
  ].join("\r\n");
}

function measured(result: Result<VideoMeasurement>): VideoMeasurement {
  if (result.kind === "failed") {
    throw new Error(`${result.error.message}: ${JSON.stringify(result.error.details)}`);
  }
  return result.value;
}

describe("reading the check's FFmpeg log", () => {
  it("measures duration, black time, the longest still stretch, and the loudest track", () => {
    const value = measured(
      parseVideoLog(
        log({
          edges: [
            ["start", 0],
            ["end", 15],
            ["start", 61],
          ],
          still: [
            [0, 0.5],
            [1, 1.75],
          ],
          peaks: [-91, -12.5],
        }),
        2,
      ),
    );
    expect(value).toEqual({
      durationMs: 2_000,
      blackMs: 500,
      isAllBlack: false,
      blackStretches: [{ startMs: 0, endMs: 500 }],
      longestStillMs: 750,
      audioTracks: 2,
      loudest: { peakDb: -12.5, meanDb: -15.5 },
    });
  });

  it("calls a master black only when its one black stretch runs from the first frame to the last", () => {
    expect(
      measured(
        parseVideoLog(
          log({
            edges: [
              ["start", 0],
              ["end", 60],
              ["start", 61],
            ],
          }),
          0,
        ),
      ).isAllBlack,
    ).toBe(true);
    // The last frame has a picture.
    expect(
      measured(
        parseVideoLog(
          log({
            edges: [
              ["start", 0],
              ["end", 59],
              ["start", 61],
            ],
          }),
          0,
        ),
      ).isAllBlack,
    ).toBe(false);
    // The first frame has one.
    expect(
      measured(
        parseVideoLog(
          log({
            edges: [
              ["start", 1],
              ["end", 60],
              ["start", 61],
            ],
          }),
          0,
        ),
      ).isAllBlack,
    ).toBe(false);
  });

  /** FFmpeg 7 gives the first frame of an MKV with AAC sound a time after zero, to make room for the encoder's delay. */
  it("counts black since the first frame as black since the start, whatever time that frame has", () => {
    const edges = [
      ["start", 0],
      ["end", 45],
      ["start", 61],
    ] as const;
    const value = measured(parseVideoLog(log({ edges }).replace(/pts_time:0\b(?!\.)/, "pts_time:0.021"), 0));
    expect(value.blackStretches).toEqual([{ startMs: 0, endMs: 1_500 }]);
    expect(value.blackMs).toBe(1_479);
    expect(judgeVideo(value, undefined, { name: "scenario", atMs: 0 }).warnings).toHaveLength(1);
  });

  it("ignores the two appended frames in a still stretch", () => {
    expect(measured(parseVideoLog(log({ still: [[0, 2.0333]] }), 0)).longestStillMs).toBe(2_000);
  });

  it("reads a sound track logged by its instance name alone, as FFmpeg 6 does", () => {
    const text: string = log({ peaks: [-91, -8] }).replaceAll("volumedetect@", "");
    expect(measured(parseVideoLog(text, 2)).loudest).toEqual({ peakDb: -8, meanDb: -11 });
  });

  it("counts a track without samples as having no level", () => {
    const value = measured(parseVideoLog(`${log({})}\n[volumedetect@a0 @ 0x3] n_samples: 0`, 1));
    expect(value.loudest).toBeUndefined();
    expect(value.audioTracks).toBe(1);
  });

  it.each([
    ["an empty log", "", 0, "blackdetect"],
    ["no appended black frame", log({ edges: [] }), 0, "blackdetect"],
    [
      "a black stretch that never ends",
      log({
        edges: [
          ["start", 0],
          ["start", 61],
        ],
      }),
      0,
      "blackdetect",
    ],
    [
      "a frame time that is not a number",
      "[Parsed_metadata_5 @ 0x1] frame:61 pts:2 pts_time:NOPTS\n[Parsed_metadata_5 @ 0x1] lavfi.black_start=x",
      0,
      "blackdetect",
    ],
    ["a still stretch without an end", `${log({})}\n[Parsed_freezedetect_7 @ 0x2] lavfi.freezedetect.freeze_start: 1`, 0, "freezedetect"],
    ["a still stretch at no time", `${log({})}\n[Parsed_freezedetect_7 @ 0x2] lavfi.freezedetect.freeze_start: nan`, 0, "freezedetect"],
    ["a missing sound track", log({ peaks: [-6] }), 2, "volumedetect"],
  ])("fails the check, never passes it, on %s", (_name, text, tracks, part) => {
    const result = parseVideoLog(text, tracks);
    expect(result).toMatchObject({ kind: "failed", error: { code: "VIDEO_CHECK_FAILED", details: { part } } });
  });
});

const ffmpeg = process.env["CAPPY_REAL_TOOLS"] === "1" ? await resolveExecutable("ffmpeg", { cwd: process.cwd() }) : undefined;
const ffprobe = process.env["CAPPY_REAL_TOOLS"] === "1" ? await resolveExecutable("ffprobe", { cwd: process.cwd() }) : undefined;

describe.runIf(ffmpeg !== undefined && ffprobe !== undefined)("checking generated clips with real FFmpeg", { timeout: 120_000 }, () => {
  const tools = { ffmpeg: ffmpeg ?? "ffmpeg", ffprobe: ffprobe ?? "ffprobe" };
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "cappy-video-check-"));
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function generate(name: string, args: readonly string[]): Promise<string> {
    const file: string = path.join(directory, name);
    const run = await runProcess(tools.ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args, file], {
      timeoutMs: 60_000,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    return file;
  }

  const lavfi = (source: string): string[] => ["-f", "lavfi", "-i", source];
  const moving = (seconds: number): string[] => lavfi(`testsrc2=size=640x360:rate=30:duration=${seconds}`);
  const black = (seconds: number): string[] => lavfi(`color=c=black:size=640x360:rate=30:duration=${seconds}`);
  const tone: string[] = lavfi("sine=frequency=440:sample_rate=48000");
  const silence: string[] = lavfi("anullsrc=r=48000:cl=stereo");
  const encode: string[] = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"];
  const still = async (seconds: number): Promise<string[]> => {
    const picture: string = await generate("picture.png", [...moving(1), "-frames:v", "1"]);
    return ["-loop", "1", "-framerate", "30", "-t", String(seconds), "-i", picture];
  };

  const measure = async (file: string): Promise<VideoMeasurement> => measured(await measureVideo(tools, file, 60_000));
  const judge = async (file: string, check: unknown): Promise<VideoJudgement> => {
    const result = await checkVideo(presetCheck(check), tools, file, 60_000);
    if (result.kind === "failed" || result.value === undefined) {
      throw new Error(JSON.stringify(result));
    }
    return result.value;
  };

  it("passes a good clip", async () => {
    const file: string = await generate("good.mkv", [...moving(7), ...tone, ...encode]);
    const value = await measure(file);
    expect(value).toMatchObject({ isAllBlack: false, blackMs: 0, longestStillMs: 0, audioTracks: 1 });
    expect(Math.abs(value.durationMs - 7_000)).toBeLessThan(50);
    expect(verdicts(await judge(file, {}))).toEqual(["passed", "passed", "passed"]);
  });

  it.each([
    ["limited range", "tv", "yuv420p"],
    ["full range", "pc", "yuvj420p"],
  ])("fails a clip that is black throughout (%s), as black only", async (_name, range, pixels) => {
    const file: string = await generate(`black-${range}.mkv`, [
      ...black(6),
      ...tone,
      "-vf",
      `scale=out_range=${range},format=${pixels}`,
      "-c:v",
      "libx264",
      "-color_range",
      range,
      "-c:a",
      "aac",
      "-shortest",
    ]);
    const value = await measure(file);
    expect(value.isAllBlack).toBe(true);
    expect(value.blackMs).toBe(value.durationMs);
    const judged: VideoJudgement = await judge(file, {});
    expect(verdicts(judged)).toEqual(["failed", "skipped", "passed"]);
    expect(judged.failure?.code).toBe("VIDEO_BLACK");
  });

  it("fails a short black clip without sound, like a recording of an empty scene", async () => {
    const file: string = await generate("empty-scene.mkv", [
      ...lavfi("color=c=black:size=1280x720:rate=60"),
      "-frames:v",
      "143",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
    ]);
    expect((await judge(file, undefined)).failure?.code).toBe("VIDEO_BLACK");
  });

  it("passes a clip that starts black and then shows a picture, and one that ends black", async () => {
    const concat = (first: string[], second: string[]): string[] => [
      ...first,
      ...second,
      ...tone,
      "-filter_complex",
      "[0:v][1:v]concat=n=2:v=1:a=0[v]",
      "-map",
      "[v]",
      "-map",
      "2:a",
      ...encode,
    ];
    const startsBlack = await measure(await generate("starts-black.mkv", concat(black(3), moving(3))));
    expect(startsBlack.isAllBlack).toBe(false);
    expect(Math.abs(startsBlack.blackMs - 3_000)).toBeLessThan(50);
    expect(startsBlack.blackStretches).toMatchObject([{ startMs: 0 }]);
    expect(Math.abs((startsBlack.blackStretches[0]?.endMs ?? 0) - 3_000)).toBeLessThan(50);
    const endsBlack = await measure(await generate("ends-black.mkv", concat(moving(3), black(3))));
    expect(endsBlack.isAllBlack).toBe(false);
    expect(Math.abs(endsBlack.blackMs - 3_000)).toBeLessThan(50);
  });

  /** Windows draws a thin grey line around a window, and OBS records it with the window. */
  it("calls a black window black in spite of the thin border around it", async () => {
    const border = (more: string): string[] => ["-vf", `drawbox=x=0:y=0:w=iw:h=ih:color=0x2f2f2f:t=2${more}`];
    const file: string = await generate("black-window.mkv", [...black(3), ...tone, ...border(""), ...encode]);
    expect((await judge(file, undefined)).failure?.code).toBe("VIDEO_BLACK");
    const late: string = await generate("late-window.mkv", [
      ...black(3),
      ...tone,
      ...border(",drawbox=x=200:y=100:w=200:h=100:color=orange:t=fill:enable='gte(t,1.5)'"),
      ...encode,
    ]);
    const { blackStretches } = await measure(late);
    expect(blackStretches).toHaveLength(1);
    expect(Math.abs((blackStretches[0]?.endMs ?? 0) - 1_500)).toBeLessThan(60);
  });

  it("does not call a dark scene with one small light black", async () => {
    const file: string = await generate("dark.mkv", [
      ...lavfi("color=c=0x080808:size=640x360:rate=30:duration=2"),
      "-vf",
      "drawbox=x=300:y=100:w=6:h=6:color=0x808080:t=fill",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
    ]);
    expect((await measure(file)).isAllBlack).toBe(false);
  });

  it("fails a still picture longer than the limit, and passes one shorter than it", async () => {
    const long: string = await generate("frozen.mkv", [...(await still(8)), ...tone, ...encode]);
    const value = await measure(long);
    expect(Math.abs(value.longestStillMs - 8_000)).toBeLessThan(50);
    expect((await judge(long, {})).failure?.code).toBe("VIDEO_FROZEN");
    expect(await judge(long, undefined)).toEqual(await judge(long, {}));
    const short: string = await generate("short.mkv", [...(await still(4)), ...tone, ...encode]);
    expect(verdicts(await judge(short, {}))).toEqual(["passed", "passed", "passed"]);
  });

  it("finds a stretch that freezes in the middle of a moving picture", async () => {
    const picture: string[] = await still(6);
    const file: string = await generate("frozen-middle.mkv", [
      ...moving(2),
      ...picture,
      ...moving(2),
      "-filter_complex",
      "[0:v]setsar=1[a];[1:v]setsar=1,format=yuv420p[b];[2:v]setsar=1[c];[a][b][c]concat=n=3:v=1:a=0[v]",
      "-map",
      "[v]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
    ]);
    const value = await measure(file);
    expect(Math.abs(value.longestStillMs - 6_000)).toBeLessThan(150);
  });

  it("does not call a small object moving on a flat screen frozen", async () => {
    const file: string = await generate("dot.mkv", [
      ...lavfi("color=c=0x4c4c4c:size=960x540:rate=60:duration=7"),
      ...lavfi("color=c=0xf28c33:size=20x20:rate=60"),
      "-filter_complex",
      "[0:v][1:v]overlay=x='100+mod(n*4,700)':y=300:shortest=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
    ]);
    expect((await measure(file)).longestStillMs).toBeLessThan(500);
  });

  it("still finds a freeze through a lossy encoder's keyframes", async () => {
    const file: string = await generate("frozen-lossy.mkv", [
      ...(await still(8)),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "35",
      "-g",
      "60",
      "-pix_fmt",
      "yuv420p",
    ]);
    expect((await measure(file)).longestStillMs).toBeGreaterThan(5_000);
  });

  it.each([
    ["a silent audio track", "silent.mp4", [...silence], 1],
    ["no audio stream", "mute.mp4", [], 0],
  ])("treats %s as no sound, with or without a check key", async (_name, file, audio, tracks) => {
    const made: string = await generate(file, [...moving(3), ...audio, ...encode]);
    const value = await measure(made);
    expect(value.audioTracks).toBe(tracks);
    expect(verdicts(await judge(made, undefined))).toEqual(["passed", "passed", "failed"]);
    expect((await judge(made, {})).failure?.code).toBe("VIDEO_SILENT");
    const off: VideoJudgement = await judge(made, { sound: false });
    expect(off.failure).toBeUndefined();
  });

  it("passes sound on any of several audio tracks", async () => {
    const file: string = await generate("two-tracks.mkv", [
      ...moving(3),
      ...silence,
      ...tone,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-map",
      "2:a",
      ...encode,
    ]);
    const judged: VideoJudgement = await judge(file, {});
    expect(judged.report.sound).toMatchObject({ verdict: "passed", tracks: 2 });
  });

  it("reports the measured values in the manifest entry's shape", async () => {
    const report: VideoCheck = (await judge(path.join(directory, "good.mkv"), {})).report;
    expect(videoCheckSchema.parse(report)).toEqual(report);
    expect(report.sound.peakDb).toBeLessThan(0);
  });

  it("fails, never passes, a file FFmpeg cannot read", async () => {
    const result = await measureVideo(tools, path.join(directory, "missing.mkv"), 60_000);
    expect(result).toMatchObject({ kind: "failed", error: { code: "VIDEO_CHECK_FAILED" } });
  });
});
