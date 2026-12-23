import { createHash, randomUUID } from "node:crypto";
import { type CappyError, type Result, cappyError, err, ok } from "@uppercut-labs/cappy-internal-core";
import WebSocket, { type RawData } from "ws";
import { z } from "zod";
import { isRecord } from "./guards.js";

/*
 * Minimal OBS WebSocket v5 client. It sends whatever request it is given; the
 * recorder decides which requests a capture may send (ADR-011, ADR-035).
 */

export const OBS_RPC_VERSION = 1 as const;

/** OBS WebSocket opcodes. */
const Op = { Hello: 0, Identify: 1, Identified: 2, Event: 5, Request: 6, RequestResponse: 7 } as const;

/** Event subscription bit for output (recording) events. */
export const OBS_EVENTS_OUTPUTS: number = 1 << 6;

const CLOSE_AUTHENTICATION_FAILED: number = 4009;
const CLOSE_UNSUPPORTED_RPC_VERSION: number = 4010;

export type ObsConnectOptions = {
  readonly url: string;
  /** Resolved from the environment by the caller; never logged or returned. */
  readonly password?: string;
  readonly timeoutMs: number;
  readonly eventSubscriptions?: number;
};

export type ObsEvent = {
  readonly eventType: string;
  readonly eventData?: Record<string, unknown>;
};

/** Every obs-websocket message: an opcode and its data. */
const frameSchema = z.object({ op: z.number(), d: z.record(z.string(), z.unknown()) });
type Frame = z.output<typeof frameSchema>;

/** The challenge in Hello. One Cappy cannot read still means a password is required. */
const authenticationSchema = z.object({ challenge: z.string().catch(""), salt: z.string().catch("") }).catch({ challenge: "", salt: "" });
type Authentication = z.output<typeof authenticationSchema>;

const OPERATION: string = "obs";

/** The frame a message holds, or undefined for JSON that is not one. Throws for text that is not JSON. */
function parseFrame(text: string): Frame | undefined {
  const raw: unknown = JSON.parse(text);
  const parsed = frameSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function obsError(
  code: "OBS_UNREACHABLE" | "OBS_AUTH_FAILED" | "OBS_REQUEST_FAILED",
  message: string,
  details?: Record<string, unknown>,
): CappyError {
  return cappyError(code, message, OPERATION, {
    ...(details === undefined ? {} : { details }),
    retryable: code !== "OBS_AUTH_FAILED",
  });
}

/** OBS v5 authentication string: base64(sha256(base64(sha256(password + salt)) + challenge)). */
export function obsAuthentication(password: string, salt: string, challenge: string): string {
  const secret: string = createHash("sha256")
    .update(password + salt)
    .digest("base64");
  return createHash("sha256")
    .update(secret + challenge)
    .digest("base64");
}

/** The request OBS never answered, when that is what an error reports. */
export function unansweredRequest(error: CappyError): string | undefined {
  const requestType: unknown = error.details?.["requestType"];
  return error.details?.["timedOut"] === true && typeof requestType === "string" ? requestType : undefined;
}

export class ObsClient {
  private readonly pending: Map<string, (frame: Frame["d"]) => void> = new Map();
  private readonly listeners: Set<(event: ObsEvent) => void> = new Set();
  private closeReason: CappyError | undefined;
  private readonly closeWaiters: Set<(reason: CappyError) => void> = new Set();

  private constructor(
    private readonly socket: WebSocket,
    readonly obsWebSocketVersion: string,
    readonly rpcVersion: number,
  ) {
    socket.on("message", (data: RawData): void => this.receive(data.toString()));
    socket.on("close", (code: number): void => {
      this.closeReason = obsError("OBS_UNREACHABLE", `OBS closed the connection (${code})`, { closeCode: code });
      for (const waiter of this.closeWaiters) {
        waiter(this.closeReason);
      }
      for (const resolve of this.pending.values()) {
        resolve({ requestStatus: { result: false, code: -1, comment: "connection closed" } });
      }
      this.pending.clear();
    });
  }

  /** Connect and identify, authenticating when OBS requires it. */
  static async connect(options: ObsConnectOptions): Promise<Result<ObsClient>> {
    const socket: WebSocket = new WebSocket(options.url, "obswebsocket.json");
    // Errors are always followed by "close"; an unhandled "error" would crash.
    socket.on("error", (): undefined => undefined);
    const frames: Frame[] = [];
    let wake: (() => void) | undefined;
    socket.on("message", (data: RawData): void => {
      try {
        const frame: Frame | undefined = parseFrame(data.toString());
        if (frame !== undefined) {
          frames.push(frame);
        }
      } catch {
        // Ignored: a non-JSON frame fails the handshake below by timing out.
      }
      wake?.();
    });

    let closeCode: number | undefined;
    const closed: Promise<void> = new Promise<void>((resolve: () => void): void => {
      socket.once("close", (code: number): void => {
        closeCode = code;
        resolve();
      });
    });
    const deadline: number = Date.now() + options.timeoutMs;
    const nextFrame = async (op: number): Promise<Frame | undefined> => {
      for (;;) {
        const index: number = frames.findIndex((frame: Frame): boolean => frame.op === op);
        if (index >= 0) {
          return frames.splice(index, 1)[0];
        }
        const remaining: number = deadline - Date.now();
        if (remaining <= 0 || closeCode !== undefined || socket.readyState >= WebSocket.CLOSING) {
          return undefined;
        }
        await Promise.race([
          new Promise<void>((resolve: () => void): void => {
            wake = resolve;
          }),
          closed,
          new Promise<void>((resolve: () => void): NodeJS.Timeout => setTimeout(resolve, remaining).unref()),
        ]);
      }
    };

    const fail = (error: CappyError): Result<ObsClient> => {
      socket.terminate();
      return err(error);
    };

    const hello: Frame | undefined = await nextFrame(Op.Hello);
    if (hello === undefined) {
      return fail(
        obsError("OBS_UNREACHABLE", `OBS WebSocket is not reachable at ${options.url}`, { url: options.url, timeoutMs: options.timeoutMs }),
      );
    }
    const offered: unknown = hello.d["authentication"];
    const auth: Authentication | undefined = offered === undefined ? undefined : authenticationSchema.parse(offered);
    if (auth !== undefined && (options.password === undefined || options.password === "")) {
      return fail(
        obsError("OBS_AUTH_FAILED", "OBS requires a password; set obs.passwordEnv and export that variable", { url: options.url }),
      );
    }
    socket.send(
      JSON.stringify({
        op: Op.Identify,
        d: {
          rpcVersion: OBS_RPC_VERSION,
          eventSubscriptions: options.eventSubscriptions ?? OBS_EVENTS_OUTPUTS,
          ...(auth === undefined || options.password === undefined
            ? {}
            : { authentication: obsAuthentication(options.password, auth.salt, auth.challenge) }),
        },
      }),
    );
    const identified: Frame | undefined = await nextFrame(Op.Identified);
    if (identified === undefined) {
      if (closeCode === CLOSE_AUTHENTICATION_FAILED) {
        return fail(obsError("OBS_AUTH_FAILED", "OBS rejected the WebSocket password", { url: options.url }));
      }
      if (closeCode === CLOSE_UNSUPPORTED_RPC_VERSION) {
        return fail(obsError("OBS_UNREACHABLE", "OBS does not support WebSocket RPC version 1", { url: options.url }));
      }
      return fail(obsError("OBS_UNREACHABLE", "OBS did not complete identification", { url: options.url, closeCode }));
    }
    socket.removeAllListeners("message");
    const client: ObsClient = new ObsClient(
      socket,
      String(hello.d["obsWebSocketVersion"] ?? "unknown"),
      Number(identified.d["negotiatedRpcVersion"] ?? OBS_RPC_VERSION),
    );
    // Frames that arrived between Identified and handing the socket over.
    for (const frame of frames) {
      client.dispatch(frame);
    }
    return ok(client);
  }

  /** Send a request and wait for its response. */
  async request(
    requestType: string,
    requestData?: Readonly<Record<string, unknown>>,
    timeoutMs: number = 10_000,
  ): Promise<Result<unknown>> {
    if (this.closeReason !== undefined) {
      return err(this.closeReason);
    }
    const requestId: string = randomUUID();
    const response: Promise<Frame["d"] | undefined> = new Promise((resolve: (d: Frame["d"] | undefined) => void): void => {
      const timer: NodeJS.Timeout = setTimeout((): void => {
        this.pending.delete(requestId);
        resolve(undefined);
      }, timeoutMs);
      this.pending.set(requestId, (d: Frame["d"]): void => {
        clearTimeout(timer);
        resolve(d);
      });
    });
    this.socket.send(
      JSON.stringify({ op: Op.Request, d: { requestType, requestId, ...(requestData === undefined ? {} : { requestData }) } }),
    );
    const d: Frame["d"] | undefined = await response;
    if (d === undefined) {
      return err(
        obsError("OBS_REQUEST_FAILED", `OBS did not answer ${requestType} within ${timeoutMs} ms`, { requestType, timedOut: true }),
      );
    }
    const status: Record<string, unknown> = isRecord(d["requestStatus"]) ? d["requestStatus"] : {};
    if (status["result"] !== true) {
      const comment: unknown = status["comment"];
      return err(
        obsError("OBS_REQUEST_FAILED", `OBS ${requestType} failed${comment === undefined ? "" : `: ${String(comment)}`}`, {
          requestType,
          obsCode: status["code"],
        }),
      );
    }
    return ok(d["responseData"] ?? {});
  }

  onEvent(listener: (event: ObsEvent) => void): () => void {
    this.listeners.add(listener);
    return (): boolean => this.listeners.delete(listener);
  }

  /** Resolves when the OBS connection drops. */
  get disconnected(): Promise<CappyError> {
    if (this.closeReason !== undefined) {
      return Promise.resolve(this.closeReason);
    }
    return new Promise((resolve: (reason: CappyError) => void): unknown => this.closeWaiters.add(resolve));
  }

  close(): void {
    this.socket.close(1000);
  }

  private receive(text: string): void {
    try {
      const frame: Frame | undefined = parseFrame(text);
      if (frame !== undefined) {
        this.dispatch(frame);
      }
    } catch {
      // Non-JSON frames are not part of the OBS protocol; ignore them.
    }
  }

  private dispatch(frame: Frame): void {
    if (frame.op === Op.RequestResponse) {
      const resolve: ((d: Frame["d"]) => void) | undefined = this.pending.get(String(frame.d["requestId"]));
      if (resolve !== undefined) {
        this.pending.delete(String(frame.d["requestId"]));
        resolve(frame.d);
      }
    } else if (frame.op === Op.Event) {
      const data: unknown = frame.d["eventData"];
      const event: ObsEvent = { eventType: String(frame.d["eventType"]), ...(isRecord(data) ? { eventData: data } : {}) };
      for (const listener of this.listeners) {
        listener(event);
      }
    }
  }
}
