import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

/*
 * The simulator's offline renderer, standing in for an engine's movie
 * writer: it renders numbered PNG frames into a directory as fast as it can,
 * one frame at a time, so the movie recorder can be exercised without an
 * engine. Frames during an operation depend only on the frame's offset from
 * the operation's start, so two runs produce identical operation frames.
 */

export const FRAME_WIDTH = 64 as const;
export const FRAME_HEIGHT = 36 as const;

function chunk(type: string, data: Buffer): Buffer {
  const length: Buffer<ArrayBuffer> = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body: Buffer<ArrayBuffer> = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const checksum: Buffer<ArrayBuffer> = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

type Rgb = readonly [number, number, number];

/** Encode an 8-bit RGB PNG, with an optional tEXt comment. */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => Rgb, comment?: string): Buffer {
  const header: Buffer<ArrayBuffer> = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const raw: Buffer<ArrayBuffer> = Buffer.alloc((width * 3 + 1) * height);
  for (let y: number = 0; y < height; y += 1) {
    const row: number = y * (width * 3 + 1);
    for (let x: number = 0; x < width; x += 1) {
      raw.set(pixel(x, y), row + 1 + x * 3);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...(comment === undefined ? [] : [chunk("tEXt", Buffer.from(`Comment\0${comment}`, "latin1"))]),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A frame shown during an operation: a moving bar over a colour that changes every frame. */
export function operationFrame(offset: number, blank: boolean): Buffer {
  if (blank) {
    return encodePng(FRAME_WIDTH, FRAME_HEIGHT, (): Rgb => [0, 0, 0], "BLANK");
  }
  const bar: number = offset % FRAME_WIDTH;
  return encodePng(FRAME_WIDTH, FRAME_HEIGHT, (x: number, y: number): Rgb =>
    x === bar ? [255, 255, 255] : [(offset * 7) % 256, (y * 6) % 256, (x * 4) % 256],
  );
}

/** A frame shown outside any operation; it differs from run to run, so it must never reach a master. */
function idleFrame(frame: number): Buffer {
  const shade: number = (frame * 13 + Date.now()) % 200;
  return encodePng(FRAME_WIDTH, FRAME_HEIGHT, (x: number): Rgb => [shade, (x * 2) % 256, 30]);
}

/** Write a 16-bit mono PCM WAV of `samples` samples: a tone whose pitch follows the frame. */
function writeWav(file: string, sampleRate: number, samples: number): void {
  const data: Buffer<ArrayBuffer> = Buffer.alloc(samples * 2);
  for (let index: number = 0; index < samples; index += 1) {
    data.writeInt16LE(Math.round(Math.sin((index / sampleRate) * 2 * Math.PI * 440) * 8000), index * 2);
  }
  const header: Buffer<ArrayBuffer> = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([header, data]));
}

export type MovieOptions = {
  /** The movie file; frame n is written beside it as `frame<n as 8 digits>.png`. */
  readonly file: string;
  readonly fps: number;
  /** Real milliseconds between rendered frames. */
  readonly frameIntervalMs?: number;
  /** Render operation frames solid black, like a renderer that drew nothing. */
  readonly blank?: boolean;
  /** Write `frame.wav` (48 kHz mono) when the movie ends. */
  readonly audio?: boolean;
};

/** Renders frames on a timer and runs per-frame callbacks, like an engine's main loop. */
export class MovieClock {
  /** The frame the next render produces. */
  private next: number = 0;
  private operationStart: number | undefined;
  private isStopped: boolean = false;
  private readonly timer: NodeJS.Timeout;
  private readonly callbacks: Set<(frame: number) => void> = new Set();

  constructor(private readonly options: MovieOptions) {
    mkdirSync(path.dirname(options.file), { recursive: true });
    this.timer = setInterval((): void => this.render(), options.frameIntervalMs ?? 2);
  }

  get fps(): number {
    return this.options.fps;
  }

  /** The frame the next render will produce: the one that shows "now". */
  get currentFrame(): number {
    return this.next;
  }

  /** Start drawing operation frames from the current frame on; returns that frame. */
  beginOperation(): number {
    this.operationStart = this.next;
    return this.next;
  }

  endOperation(): void {
    this.operationStart = undefined;
  }

  /** Run `callback` for every frame from now on, before it is drawn, until it returns. */
  onFrame(callback: (frame: number) => void): () => void {
    this.callbacks.add(callback);
    return (): void => {
      this.callbacks.delete(callback);
    };
  }

  stop(): void {
    if (this.isStopped) {
      return;
    }
    this.isStopped = true;
    clearInterval(this.timer);
    if (this.options.audio === true) {
      const sampleRate: number = 48_000;
      writeWav(
        path.join(path.dirname(this.options.file), "frame.wav"),
        sampleRate,
        Math.round((this.next * sampleRate) / this.options.fps),
      );
    }
  }

  private render(): void {
    const frame: number = this.next;
    for (const callback of [...this.callbacks]) {
      callback(frame);
    }
    const image: Buffer<ArrayBufferLike> =
      this.operationStart === undefined ? idleFrame(frame) : operationFrame(frame - this.operationStart, this.options.blank === true);
    const stem: string = path.basename(this.options.file, path.extname(this.options.file));
    writeFileSync(
      path.join(path.dirname(this.options.file), `${stem}${String(frame).padStart(8, "0")}${path.extname(this.options.file)}`),
      image,
    );
    this.next = frame + 1;
  }
}
