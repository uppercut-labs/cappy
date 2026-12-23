import { z } from "zod";
import { timelineEventSchema, timelineExportSchema } from "./domain.js";

const SCHEMA_BASE_URL: string = "https://github.com/uppercut-labs/cappy/blob/main/docs/schemas";

type JsonSchemaDocument = Record<string, unknown>;

function describeSchema(schema: z.ZodType, file: string, title: string): JsonSchemaDocument {
  const { $schema, ...rest }: JsonSchemaDocument = z.toJSONSchema(schema, { target: "draft-7" });
  return { $schema, $id: `${SCHEMA_BASE_URL}/${file}`, title, ...rest };
}

/**
 * The JSON Schemas Cappy publishes in `docs/schemas/` (draft-07), keyed by
 * file name. They are generated from the runtime schemas, so they cannot
 * drift from what Cappy accepts; `npm run schemas` rewrites the files.
 */
export function publishedSchemas(): Record<string, JsonSchemaDocument> {
  return {
    "timeline-event.schema.json": describeSchema(timelineEventSchema, "timeline-event.schema.json", "Cappy timeline event"),
    "timeline-export.schema.json": describeSchema(timelineExportSchema, "timeline-export.schema.json", "Cappy timeline export"),
  };
}
