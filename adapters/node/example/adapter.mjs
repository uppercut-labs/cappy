#!/usr/bin/env node
/*
 * A complete Cappy adapter in Node, with no game behind it: a ball in a box,
 * stepped at a fixed 60 Hz. Cappy launches this file as the game (see
 * cappy.config.json beside it). It has every part an adapter for an emulator,
 * an offline renderer, or a tool needs:
 *
 *   - an identity, and a build that is the hash of what runs;
 *   - a scenario with parameters, and events timed by the simulation tick;
 *   - a freeform recording whose replay payload reproduces the same events;
 *   - offline frames for the movie recorder, numbered so that Cappy can trim
 *     the master to exactly the operation.
 *
 * The protocol itself (hello, heartbeat, operation state) comes from
 * @uppercut-labs/cappy-adapter.
 */
import { Buffer } from "node:buffer";
import { createHash, randomInt } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { CappyAdapterError, inlineReplay, optionValue, runAdapter } from "@uppercut-labs/cappy-adapter";

const TICK_RATE = 60;
const GRAVITY = 0.35; // pixels per tick, per tick
const REST_SPEED = 1.2; // a bounce slower than this ends at rest
const SETTLE_HOLD_TICKS = 30; // the scenario shows the ball at rest for half a second
const KICK_EVERY_TICKS = 40;
const KICK_BOUNCINESS = 0.55;
const REPLAY_FORMAT = "ball-kicks-v1";

const WIDTH = 160;
const HEIGHT = 90;
const FLOOR = 80;
const RADIUS = 5;
/** Frames this process renders before any operation. Cappy trims them away. */
const LEAD_IN_FRAMES = 2;

// ---------------------------------------------------------------------------
// The movie launch: `--movie-dir {movieDir}` in the preset's launchArgs, and
// CAPPY_FRAME_RATE from Cappy. Without them the adapter plays in real time.

const movieDir = optionValue(process.argv.slice(2), "--movie-dir");
const frameRate = Number(process.env["CAPPY_FRAME_RATE"]);
if (movieDir !== undefined && !(Number.isInteger(frameRate) && frameRate >= 1 && frameRate <= 240)) {
  process.stderr.write("cappy-node-example: --movie-dir needs CAPPY_FRAME_RATE, which the movie recorder sets\n");
  process.exit(1);
}
let framesWritten = 0;

// ---------------------------------------------------------------------------
// The simulation. Everything Cappy is told comes from its tick, never from a
// wall clock, so every run of the same input reports the same events.

/**
 * A drop from a height (`{ kind: "drop", height, bounciness }`) that ends once
 * the ball has rested, or kicks from a seed (`{ kind: "kicks", seed }`) that
 * go on until the caller stops stepping.
 */
function simulate(spec) {
  let tick = 0;
  let height = spec.kind === "drop" ? spec.height * 14 : 0;
  let speed = 0;
  let bounces = 0;
  let kicks = 0;
  let random = spec.kind === "kicks" ? spec.seed >>> 0 : 0;
  let restedAt = spec.kind === "kicks" ? 0 : undefined;
  const bounciness = spec.kind === "drop" ? spec.bounciness : KICK_BOUNCINESS;

  return {
    get tick() {
      return tick;
    },
    get height() {
      return height;
    },
    get done() {
      return spec.kind === "drop" && restedAt !== undefined && tick >= restedAt + SETTLE_HOLD_TICKS;
    },
    /** Advance one tick and return the events of the tick reached. */
    step() {
      tick += 1;
      const events = [];
      if (spec.kind === "kicks" && tick % KICK_EVERY_TICKS === 0) {
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        speed = 3 + (random % 40) / 10;
        restedAt = undefined;
        kicks += 1;
        events.push({ name: "KICK", payload: { n: kicks, speed } });
      }
      if (restedAt !== undefined) {
        return events;
      }
      speed -= GRAVITY;
      height += speed;
      if (height <= 0) {
        const impact = -speed;
        height = 0;
        if (impact * bounciness < REST_SPEED) {
          speed = 0;
          restedAt = tick;
          events.push({ name: "SETTLED", payload: { bounces } });
        } else {
          speed = impact * bounciness;
          bounces += 1;
          events.push({ name: "BOUNCE", payload: { n: bounces, speed: Math.round(impact * 100) / 100 } });
        }
      }
      return events;
    },
  };
}

const tickTime = (tick) => (tick * 1000) / TICK_RATE;

// ---------------------------------------------------------------------------
// Offline frames: 8-bit RGB PNGs, written as fast as they render.

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

/** The box, with the ball `ballHeight` pixels above the floor, or without it. */
function renderFrame(ballHeight) {
  const stride = WIDTH * 3 + 1;
  const raw = Buffer.alloc(stride * HEIGHT);
  const ballY = FLOOR - RADIUS - (ballHeight ?? 0);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const onBall = ballHeight !== undefined && (x - WIDTH / 2) ** 2 + (y - ballY) ** 2 <= RADIUS ** 2;
      const color = onBall ? [242, 193, 78] : y === FLOOR ? [107, 92, 165] : [20, 18, 28];
      raw.set(color, y * stride + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Write the next movie frame. */
function writeFrame(ballHeight) {
  writeFileSync(path.join(movieDir, `frame${String(framesWritten).padStart(8, "0")}.png`), renderFrame(ballHeight));
  framesWritten += 1;
}

// ---------------------------------------------------------------------------
// Playing a simulation for Cappy, in real time or as offline frames. Both
// report `started`, then `opening` at time zero, then each event as its tick
// comes up, with the time that tick stands for. They end when the simulation
// is done, when `untilTick` has played, or when `stop()` is called, and
// `finished` resolves with what `completed` carries.

function playRealTime(context, simulation, opening, untilTick) {
  context.started();
  context.event(opening.name, 0, opening.payload);
  const startedAt = performance.now();
  let finish;
  const finished = new Promise((resolve) => {
    finish = resolve;
  });
  const advance = () => {
    const due = Math.min(Math.floor(((performance.now() - startedAt) * TICK_RATE) / 1000), untilTick ?? Infinity);
    while (simulation.tick < due && !simulation.done) {
      for (const event of simulation.step()) {
        context.event(event.name, tickTime(simulation.tick), event.payload);
      }
    }
    return simulation.done || simulation.tick === untilTick;
  };
  const end = () => {
    clearInterval(timer);
    finish({ result: { ticks: simulation.tick } });
  };
  const timer = setInterval(() => {
    if (advance()) {
      end();
    }
  }, 4);
  // The operation's signal aborts however it ends, so nothing keeps running after a cancel or a disconnect.
  context.signal.addEventListener("abort", end, { once: true });
  return {
    finished,
    stop() {
      advance();
      end();
    },
  };
}

/**
 * Offline: render every frame, however long a frame takes. Frame k of the
 * operation shows the tick at time k / frameRate, an event carries the first
 * frame that shows it, and the last frame shows the state the operation ended
 * in. `completed` carries the first frame after the operation, so Cappy keeps
 * exactly the frames in between.
 */
function playAsMovie(context, simulation, opening, untilTick) {
  const firstFrame = framesWritten;
  let stopRequested = false;
  context.started({ frame: firstFrame });
  context.event(opening.name, 0, opening.payload, { fields: { frame: firstFrame } });
  const render = async () => {
    for (let k = 0; !context.signal.aborted; k += 1) {
      const frameTick = Math.floor((k * TICK_RATE) / frameRate);
      while (simulation.tick < frameTick && !simulation.done && simulation.tick !== untilTick) {
        for (const event of simulation.step()) {
          context.event(event.name, tickTime(simulation.tick), event.payload, { fields: { frame: firstFrame + k } });
        }
      }
      writeFrame(simulation.height);
      if (simulation.done || simulation.tick === untilTick || stopRequested) {
        break;
      }
      // Let the connection answer Cappy's pings between frames.
      await nextTurn();
    }
    return { result: { ticks: simulation.tick }, fields: { frame: framesWritten } };
  };
  return {
    finished: render(),
    stop() {
      stopRequested = true;
    },
  };
}

const play = movieDir === undefined ? playRealTime : playAsMovie;

// ---------------------------------------------------------------------------
// What Cappy can ask for.

const scenarios = [
  {
    id: "ball_drop",
    name: "Ball drop",
    parameters: {
      height: { type: "integer", minimum: 1, maximum: 5, default: 3, description: "Drop height, in steps of 14 pixels." },
      bounciness: { type: "number", minimum: 0.3, maximum: 0.85, default: 0.6, description: "Share of its speed the ball keeps on a bounce." },
    },
    requiredCapabilities: ["scenarios"],
  },
];

/** Cappy has already checked the parameters against the specs above; a throw here refuses what only the game can judge. */
function prepareScenario({ parameters }) {
  const height = Number(parameters["height"] ?? 3);
  const bounciness = Number(parameters["bounciness"] ?? 0.6);
  if (height === 5 && bounciness > 0.8) {
    throw new CappyAdapterError("INVALID_PARAMETERS", "a drop from height 5 needs a bounciness of 0.8 or less");
  }
  const simulation = simulate({ kind: "drop", height, bounciness });
  return {
    start: (context) => play(context, simulation, { name: "DROP", payload: { height } }).finished,
  };
}

/** A freeform recording: kicks from a fresh seed until Cappy says stop. The seed and the length are the replay. */
function startRecording(_request, context) {
  const seed = randomInt(2 ** 32);
  const playing = playRealTime(context, simulate({ kind: "kicks", seed }), { name: "KICKOFF", payload: { seed } });
  return {
    async stop() {
      playing.stop();
      const { result } = await playing.finished;
      return { result, replay: inlineReplay(Buffer.from(JSON.stringify({ seed, ticks: result.ticks })), REPLAY_FORMAT) };
    },
  };
}

function prepareReplay({ bytes, handoff }) {
  if (handoff.format !== REPLAY_FORMAT) {
    throw new CappyAdapterError("REPLAY_UNSUPPORTED", `this adapter plays ${REPLAY_FORMAT}, not ${handoff.format ?? "an unnamed format"}`);
  }
  let recorded;
  try {
    recorded = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new CappyAdapterError("REPLAY_CORRUPT", "the replay payload is not JSON");
  }
  if (!Number.isInteger(recorded?.seed) || !Number.isInteger(recorded?.ticks) || recorded.ticks < 0) {
    throw new CappyAdapterError("REPLAY_CORRUPT", "the replay payload needs a whole-number seed and ticks");
  }
  const simulation = simulate({ kind: "kicks", seed: recorded.seed });
  let playing;
  return {
    start(context) {
      playing = play(context, simulation, { name: "KICKOFF", payload: { seed: recorded.seed } }, recorded.ticks);
      return playing.finished;
    },
    // Cappy may end a running replay early; it then completes with what has played.
    stop() {
      playing?.stop();
    },
  };
}

// ---------------------------------------------------------------------------

if (movieDir !== undefined) {
  mkdirSync(movieDir, { recursive: true });
  for (let frame = 0; frame < LEAD_IN_FRAMES; frame += 1) {
    writeFrame(undefined);
  }
}

process.exit(
  await runAdapter({
    adapter: { name: "cappy-node-example", version: "1.0.0" },
    game: { id: "ball-in-a-box", name: "Ball in a Box" },
    // The build is the hash of the file that runs, as an adapter for a ROM or an ELF would hash that.
    build: `sha256:${createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex")}`,
    capabilities: ["scenarios", "freeform_recording", "replay", "deterministic_replay", ...(movieDir === undefined ? [] : ["frame_exact"])],
    scenarios,
    handler: { prepareScenario, startRecording, prepareReplay },
  }),
);
