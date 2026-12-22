# Window recorder

`cappy-window-recorder` records one application window and its application's sound on Apple silicon macOS 14 or later. Cappy starts it for presets with `"recorder": { "kind": "window" }`. It is written in Swift with Apple's frameworks only, and the npm package carries the built program beside these sources.

## Build

```bash
npm run build:window-recorder
```

This needs Apple silicon macOS and Xcode's Swift compiler. It compiles the Swift files in this folder, signs the program ad hoc, and writes it to `packages/window/prebuilt/`, which is committed. The program holds the SHA-256 of its sources, so any platform can tell whether the two match: `node scripts/window-recorder.mjs --check` compares them, and so do the tests and the package check.

## Commands

| Command | Output |
| --- | --- |
| `version` | `{"kind":"version","protocolVersion":1,"sourceSha256":"…"}` |
| `check` | `{"kind":"check","protocolVersion":1,"screenRecording":true}`. Looks the Screen Recording permission up without asking for it. |
| `record` | Records until it is told to stop, and prints the lines below. |

`record` takes `--application` (name or bundle identifier) and `--output` (an absolute path that does not exist yet), and optionally `--title`, `--game-group` (a process group whose windows come first), `--wait-ms`, `--fps`, and `--audio`. Wrong arguments exit 2 with the usage on standard error.

## Protocol

Every line on standard output is one JSON object with a `kind`:

| `kind` | When | Fields |
| --- | --- | --- |
| `started` | The first frame is in the file. | `window` (`application`, `bundleIdentifier`, `title`), `width`, `height` |
| `clock` | The answer to a `clock` line on standard input. | `sinceFirstFrameMs`, the time since the first frame at that moment |
| `stopped` | The recording is over and the file is complete. The last line. | `reason` (`requested`, `window-closed`, `failed`), `message`, `frames`; with 0 frames there is no file |
| `error` | The recording could not start. The last line. | `code` (`window-not-found`, `screen-recording-denied`, `failed`), `message`, `applications` or `titles` that were on screen |

The recording stops when standard input closes, on SIGTERM or SIGINT, when the window closes, or when the parent process is gone. Every one of these completes the file before the program exits, so a recording survives Cappy being killed. Run by hand with standard input at its end (`< /dev/null`), it stops at once.

## How it records

- The stream is a display with every other window left out, cropped to the window, and it follows the window when it moves. A stream of the window alone gets about one frame a second while other windows cover it.
- ScreenCaptureKit sends a frame when the window changes. Each frame goes into the nearest slot of a constant frame rate, and an empty slot repeats the frame before it.
- The file starts once both a picture and sound have arrived, because the sound of a stream can begin most of a second after its picture.
- Two processes of one program file are one client to macOS, and when either leaves ScreenCaptureKit, the other's stream ends with error -3805. Cappy therefore runs a copy of the program from each capture's scratch folder. Do the same when you start it another way while a recording may be running.
- The master's size is the window's size in pixels when the recording starts, once the window has kept its size for 0.4 s.
