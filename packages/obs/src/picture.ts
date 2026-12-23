/*
 * What a sampled OBS picture shows. OBS returns a screenshot as a data URL;
 * Cappy asks for BMP, whose pixels need no decoder.
 */

/** Screenshot size: small enough to sample often, large enough to keep small details. */
export const SAMPLE_SIZE = { imageWidth: 160, imageHeight: 90 } as const;
export const SAMPLE_FORMAT = "bmp" as const;

/** A channel value up to this is black: video black is 16 when read as full range. */
const BLACK_LEVEL: number = 16;
/** A picture whose channels all stay within this range is one flat colour. */
const FLAT_RANGE: number = 4;

/**
 * `black`: no pixel is lit. `flat`: one colour that is not black, such as the
 * white window a game shows while it loads. `content`: anything else.
 */
export type PictureKind = "black" | "flat" | "content";

const DATA_URL: RegExp = /^data:image\/[a-z]+;base64,/;
const HEADER_BYTES: number = 54;
/** The BITMAPINFOHEADER compression value for plain BGR or BGRX pixels. */
const UNCOMPRESSED: number = 0;

/** Classify a BMP data URL, or undefined when it is not an uncompressed 24- or 32-bit BMP. */
export function classifyPicture(imageData: string): PictureKind | undefined {
  const bytes: Buffer = Buffer.from(imageData.replace(DATA_URL, ""), "base64");
  if (bytes.length < HEADER_BYTES || bytes.toString("latin1", 0, 2) !== "BM") {
    return undefined;
  }
  const offset: number = bytes.readUInt32LE(10);
  const width: number = bytes.readInt32LE(18);
  // A negative height means the rows are stored top to bottom, which does not matter here.
  const height: number = Math.abs(bytes.readInt32LE(22));
  const bytesPerPixel: number = bytes.readUInt16LE(28) / 8;
  const stride: number = Math.ceil((width * bytesPerPixel) / 4) * 4;
  if (
    width <= 0 ||
    height === 0 ||
    (bytesPerPixel !== 3 && bytesPerPixel !== 4) ||
    bytes.readUInt32LE(30) !== UNCOMPRESSED ||
    bytes.length < offset + stride * height
  ) {
    return undefined;
  }

  const lowest: [number, number, number] = [255, 255, 255];
  const highest: [number, number, number] = [0, 0, 0];
  for (let row: number = 0; row < height; row += 1) {
    for (let column: number = 0; column < width; column += 1) {
      const pixel: number = offset + row * stride + column * bytesPerPixel;
      for (const channel of [0, 1, 2] as const) {
        const value: number = bytes.readUInt8(pixel + channel);
        lowest[channel] = Math.min(lowest[channel], value);
        highest[channel] = Math.max(highest[channel], value);
      }
    }
  }
  if (Math.max(...highest) <= BLACK_LEVEL) {
    return "black";
  }
  const isFlat: boolean = ([0, 1, 2] as const).every((channel: 0 | 1 | 2): boolean => highest[channel] - lowest[channel] <= FLAT_RANGE);
  return isFlat ? "flat" : "content";
}
