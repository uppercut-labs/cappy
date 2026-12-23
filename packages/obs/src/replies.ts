import { z } from "zod";

/*
 * The replies Cappy reads from OBS without requiring anything of them. A field
 * that is missing or of an unexpected type reads as absent, so an OBS that
 * leaves one out is still recorded with.
 */

const text = z.string().optional().catch(undefined);

export const versionReplySchema = z.object({ obsVersion: text, obsWebSocketVersion: text, platform: text }).catch({});

const sceneSchema = z.object({ sceneName: text }).catch({});
export const sceneListReplySchema = z
  .object({ scenes: z.array(sceneSchema).optional().catch(undefined), currentProgramSceneName: text })
  .catch({});

export const recordStatusReplySchema = z.object({ outputActive: z.boolean().optional().catch(undefined) }).catch({});

export const stopRecordReplySchema = z.object({ outputPath: text }).catch({});

/** The names of the scenes a GetSceneList reply lists. */
export function sceneNames(reply: z.output<typeof sceneListReplySchema>): string[] {
  return (reply.scenes ?? []).flatMap((scene: z.output<typeof sceneSchema>): string[] =>
    scene.sceneName === undefined ? [] : [scene.sceneName],
  );
}
