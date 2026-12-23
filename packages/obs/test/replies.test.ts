import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { type ObsProbe, ObsClient, ObsRecorder, probeObs } from "@uppercut-labs/cappy-internal-obs";
import type { Result } from "@uppercut-labs/cappy-internal-core";

/** What this OBS says, however odd: the Hello message and the data of each reply. */
type Script = {
  readonly hello?: unknown;
  readonly replies?: Readonly<Record<string, unknown>>;
};

type Message = { readonly op: number; readonly d: Readonly<Record<string, unknown>> };

let server: WebSocketServer | undefined;

afterEach(async (): Promise<void> => {
  const running: WebSocketServer | undefined = server;
  server = undefined;
  if (running === undefined) {
    return;
  }
  for (const socket of running.clients) {
    socket.terminate();
  }
  await new Promise<void>((resolve: () => void): void => running.close(resolve));
});

/** A server that speaks just enough obs-websocket to answer from a script. `identified` collects each Identify. */
async function obs(script: Script, identified: Readonly<Record<string, unknown>>[] = []): Promise<string> {
  const started: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server = started;
  await new Promise<void>((resolve: () => void): WebSocketServer => started.once("listening", resolve));
  started.on("connection", (socket: WebSocket): void => {
    socket.send(JSON.stringify(script.hello ?? { op: 0, d: { obsWebSocketVersion: "5.5.0" } }));
    socket.on("message", (data: RawData): void => {
      const message: Message = JSON.parse(data.toString());
      if (message.op === 1) {
        identified.push(message.d);
        socket.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      const responseData: unknown = script.replies?.[String(message.d["requestType"])];
      socket.send(
        JSON.stringify({
          op: 7,
          d: { requestId: message.d["requestId"], requestStatus: { result: true, code: 100 }, responseData },
        }),
      );
    });
  });
  const address: ReturnType<WebSocketServer["address"]> = started.address();
  return `ws://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
}

const TIMEOUT: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number } = { env: {}, timeoutMs: 2_000 };

describe("replies from OBS", () => {
  it("lists the scenes it can read and passes over the rest", async (): Promise<void> => {
    const url: string = await obs({ replies: { GetSceneList: { scenes: [null, { sceneName: 4 }, { sceneName: "Capture" }] } } });
    const probed: Result<ObsProbe> = await probeObs({ url }, TIMEOUT);
    expect(probed).toEqual({ kind: "succeeded", value: { obsVersion: "unknown", obsWebSocketVersion: "5.5.0", scenes: ["Capture"] } });
  });

  it("reports a missing scene when the list is not a list", async (): Promise<void> => {
    const url: string = await obs({ replies: { GetSceneList: { scenes: "none" } } });
    const connected: Result<ObsRecorder> = await ObsRecorder.connect({ url }, TIMEOUT);
    if (connected.kind === "failed") throw new Error(connected.error.message);
    const prepared = await connected.value.prepare("Capture", { switchScene: false, timeoutMs: 2_000 });
    await connected.value.close();
    expect(prepared.kind === "failed" && prepared.error).toMatchObject({ code: "OBS_SCENE_MISSING", details: { available: [] } });
  });
});

describe("the handshake", () => {
  it("does not take a message without data for Hello", async (): Promise<void> => {
    const url: string = await obs({ hello: { op: 0 } });
    const connected: Result<ObsClient> = await ObsClient.connect({ url, timeoutMs: 300 });
    expect(connected.kind === "failed" && connected.error.code).toBe("OBS_UNREACHABLE");
  });

  it("still requires a password for a challenge it cannot read", async (): Promise<void> => {
    const url: string = await obs({ hello: { op: 0, d: { authentication: {} } } });
    const connected: Result<ObsClient> = await ObsClient.connect({ url, timeoutMs: 2_000 });
    expect(connected.kind === "failed" && connected.error.code).toBe("OBS_AUTH_FAILED");
  });

  it("answers a null challenge with an authentication string instead of crashing", async (): Promise<void> => {
    const identified: Readonly<Record<string, unknown>>[] = [];
    const url: string = await obs({ hello: { op: 0, d: { authentication: null } } }, identified);
    const connected: Result<ObsClient> = await ObsClient.connect({ url, password: "pw", timeoutMs: 2_000 });
    if (connected.kind === "succeeded") connected.value.close();
    expect(identified[0]?.["authentication"]).toEqual(expect.any(String));
  });
});
