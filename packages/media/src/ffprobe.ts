import { z } from "zod";

/*
 * The parts of an `ffprobe -print_format json` report that Cappy reads. A field
 * of an unexpected type is read as absent, and a stream that is not an object as
 * a stream with no fields, so one odd entry does not spoil the report.
 */

const text = z.string().optional().catch(undefined);
const pixels = z.number().optional().catch(undefined);
/** ffprobe writes these numbers as strings. */
const numeric = z.union([z.string(), z.number()]).optional().catch(undefined);

const streamSchema = z
  .object({
    codec_type: text,
    codec_name: text,
    width: pixels,
    height: pixels,
    pix_fmt: text,
    r_frame_rate: text,
    avg_frame_rate: text,
    nb_read_frames: numeric,
    sample_rate: numeric,
    color_space: text,
    color_primaries: text,
    color_transfer: text,
  })
  .catch({});

const formatSchema = z.object({ format_name: text, duration: numeric }).catch({});

const reportSchema = z
  .object({
    format: formatSchema.optional(),
    streams: z.array(streamSchema).optional().catch(undefined),
  })
  .catch({});

export type FfprobeReport = z.output<typeof reportSchema>;
export type FfprobeStream = z.output<typeof streamSchema>;

/** The report ffprobe printed, or undefined when the output is not JSON. */
export function parseFfprobeReport(output: string): FfprobeReport | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(output);
  } catch {
    return undefined;
  }
  return reportSchema.parse(raw);
}
