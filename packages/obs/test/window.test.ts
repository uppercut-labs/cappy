import { describe, expect, it } from "vitest";
import { fakeScreenshot } from "@uppercut-labs/cappy-fixture-fake-obs";
import { classifyPicture } from "../src/picture.js";
import { type ObsWindow, findWindow, matchesWindow, openWindows, parseWindowSpec, windowListSchema } from "../src/window.js";

const waitMs: number = 1_000;

function windowOf(spec: string): ObsWindow {
  const window: ObsWindow | undefined = parseWindowSpec(spec);
  if (window === undefined) throw new Error(`not a window spec: ${spec}`);
  return window;
}

describe("window specs", () => {
  it("reads title, class, and executable, with OBS's escapes undone", () => {
    expect(parseWindowSpec("Level #221#3A Caves:Engine:demo.exe")).toEqual({
      spec: "Level #221#3A Caves:Engine:demo.exe",
      title: "Level #1: Caves",
      className: "Engine",
      executable: "demo.exe",
    });
  });

  it("rejects text that is not a window", () => {
    expect(parseWindowSpec("")).toBeUndefined();
    expect(parseWindowSpec("only:two")).toBeUndefined();
  });

  it("does not take OBS's entry for a closed window as an open one", () => {
    const list = windowListSchema.parse({
      propertyItems: [
        { itemName: "[demo.exe]: Old", itemValue: "Old:Engine:demo.exe", itemEnabled: false },
        { itemName: "[demo.exe]: New", itemValue: "New:Engine:demo.exe", itemEnabled: true },
        { itemName: "A number", itemValue: 7, itemEnabled: true },
      ],
    });
    expect(openWindows(list).map((window: ObsWindow): string => window.title)).toEqual(["New"]);
  });
});

describe("window matching", () => {
  const demo: ObsWindow = windowOf("Demo Game (DEBUG):Engine:Demo.exe");

  it("matches part of the title and the whole executable and class, in any letter case", () => {
    expect(matchesWindow({ title: "demo game", waitMs }, demo)).toBe(true);
    expect(matchesWindow({ executable: "demo.EXE", class: "engine", waitMs }, demo)).toBe(true);
    expect(matchesWindow({ executable: "demo", waitMs }, demo)).toBe(false);
    expect(matchesWindow({ title: "demo game", executable: "other.exe", waitMs }, demo)).toBe(false);
  });

  it("prefers the window with exactly the configured title", () => {
    const launcher: ObsWindow = windowOf("Demo Launcher:Engine:demo.exe");
    const game: ObsWindow = windowOf("Demo:Engine:demo.exe");
    expect(findWindow({ title: "Demo", waitMs }, [launcher, game])).toBe(game);
    expect(findWindow({ executable: "demo.exe", waitMs }, [launcher, game])).toBe(launcher);
    expect(findWindow({ title: "Other", waitMs }, [launcher, game])).toBeUndefined();
  });
});

describe("picture sampling", () => {
  it("tells black, one flat colour, and a dark game with a small lit area apart", () => {
    expect(classifyPicture(fakeScreenshot("black", 160, 90))).toBe("black");
    expect(classifyPicture(fakeScreenshot("white", 160, 90))).toBe("flat");
    expect(classifyPicture(fakeScreenshot("content", 160, 90))).toBe("content");
    // An odd width has padded rows.
    expect(classifyPicture(fakeScreenshot("white", 33, 8))).toBe("flat");
  });

  it("does not guess about data that is not a BMP", () => {
    expect(classifyPicture("data:image/png;base64,iVBORw0KGgo=")).toBeUndefined();
    expect(classifyPicture(fakeScreenshot("black", 160, 90).slice(0, 400))).toBeUndefined();
  });
});
