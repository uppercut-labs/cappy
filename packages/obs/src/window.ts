import type { WindowTarget } from "@uppercut-labs/cappy-internal-core";
import { z } from "zod";

/*
 * Windows as OBS on Windows names them. The `window` setting of its window,
 * game, and application audio captures is "title:class:executable", with "#"
 * written as "#22" and ":" as "#3A" inside each part.
 */

export type ObsWindow = {
  /** The value OBS's `window` setting takes. */
  readonly spec: string;
  readonly title: string;
  readonly className: string;
  readonly executable: string;
};

/** The reply to GetInputPropertiesListPropertyItems for a `window` property. */
export const windowListSchema = z.object({
  propertyItems: z.array(z.object({ itemValue: z.unknown(), itemEnabled: z.boolean().default(true) })),
});

function decodePart(part: string): string {
  return part.replaceAll("#3A", ":").replaceAll("#22", "#");
}

/** Read a window setting, or undefined when the text is not one. */
export function parseWindowSpec(spec: string): ObsWindow | undefined {
  const parts: readonly string[] = spec.split(":");
  const [title, className, executable]: readonly (string | undefined)[] = parts;
  if (parts.length !== 3 || title === undefined || className === undefined || executable === undefined) {
    return undefined;
  }
  return { spec, title: decodePart(title), className: decodePart(className), executable: decodePart(executable) };
}

type PropertyItem = z.output<typeof windowListSchema>["propertyItems"][number];

/**
 * The windows that are open. OBS keeps a closed window that is still selected
 * in the list as a disabled item, so disabled items are not open windows.
 */
export function openWindows(list: z.output<typeof windowListSchema>): readonly ObsWindow[] {
  return list.propertyItems.flatMap((item: PropertyItem): readonly ObsWindow[] => {
    const window: ObsWindow | undefined =
      item.itemEnabled && typeof item.itemValue === "string" ? parseWindowSpec(item.itemValue) : undefined;
    return window === undefined ? [] : [window];
  });
}

function equalsIgnoringCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function titleMatches(target: WindowTarget, window: ObsWindow): boolean {
  return target.title === undefined || window.title.toLowerCase().includes(target.title.toLowerCase());
}

/** Whether a window has every field the target names. */
export function matchesWindow(target: WindowTarget, window: ObsWindow): boolean {
  return (
    titleMatches(target, window) &&
    (target.executable === undefined || equalsIgnoringCase(target.executable, window.executable)) &&
    (target.class === undefined || equalsIgnoringCase(target.class, window.className))
  );
}

/** The window to record: one whose title is exactly the target's when there is one, or the first that matches. */
export function findWindow(target: WindowTarget, windows: readonly ObsWindow[]): ObsWindow | undefined {
  const matches: readonly ObsWindow[] = windows.filter((window: ObsWindow): boolean => matchesWindow(target, window));
  const { title }: WindowTarget = target;
  const exact: ObsWindow | undefined =
    title === undefined ? undefined : matches.find((window: ObsWindow): boolean => equalsIgnoringCase(title, window.title));
  return exact ?? matches[0];
}

/** The target as configured, for messages. */
export function describeTarget(target: WindowTarget): string {
  const fields: readonly (readonly [string, string | undefined])[] = [
    ["title", target.title],
    ["executable", target.executable],
    ["class", target.class],
  ];
  return fields
    .flatMap(([name, value]: readonly [string, string | undefined]): readonly string[] =>
      value === undefined ? [] : [`${name} "${value}"`],
    )
    .join(", ");
}
