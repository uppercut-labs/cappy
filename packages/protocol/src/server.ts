import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  type AdapterIdentity,
  CAPPY_VERSION,
  type CappyError,
  type Result,
  cappyError,
  err,
  missingCapabilities,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import WebSocket, { type RawData, WebSocketServer } from "ws";
import { z } from "zod";
import { AdapterConnection, DEFAULT_HEARTBEAT, type HeartbeatOptions } from "./connection.js";
import {
  type ControllerMessage,
  type HelloMessage,
  MAX_MESSAGE_BYTES,
  SUPPORTED_PROTOCOL,
  helloSchema,
  negotiateVersion,
} from "./messages.js";

export const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;

/** Environment variables a launched game reads to find and authenticate to Cappy. */
export const ENDPOINT_ENV = "CAPPY_ENDPOINT" as const;
export const TOKEN_ENV = "CAPPY_SESSION_TOKEN" as const;
/** Set only for the movie recorder: the fixed frame rate the game renders at (SPEC 12.1). */
export const FRAME_RATE_ENV = "CAPPY_FRAME_RATE" as const;

export type AdapterServerOptions = {
  /** Loopback host to bind. Defaults to 127.0.0.1; anything else is refused. */
  readonly host?: string;
  /** Port to bind; 0 picks a free port. */
  readonly port: number;
  /** Per-launch session token. Generated when omitted. */
  readonly token?: string;
  /** Capabilities the adapter must advertise for the handshake to succeed. */
  readonly requiredCapabilities?: readonly string[];
  /** The adapter name the handshake must report. Any adapter is accepted when omitted. */
  readonly expectedAdapter?: string;
  readonly handshakeTimeoutMs?: number;
  readonly heartbeat?: HeartbeatOptions;
  readonly controller?: AdapterIdentity;
};

type AcceptWaiter = (result: Result<AdapterConnection>) => void;

/** The two fields that tell this launch's game from a stray, read before the whole hello is checked. */
const helloClaimSchema = z.object({ type: z.literal("hello"), token: z.string() });

const OPERATION = "protocol.listen" as const;

function send(socket: WebSocket, message: ControllerMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function tokensMatch(expected: string, received: string): boolean {
  const expectedBytes: Buffer = Buffer.from(expected);
  const receivedBytes: Buffer = Buffer.from(received);
  return expectedBytes.length === receivedBytes.length && timingSafeEqual(expectedBytes, receivedBytes);
}

export function newSessionToken(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Loopback WebSocket listener that accepts exactly one authenticated,
 * version-compatible adapter connection.
 */
export class AdapterServer {
  private outcome: Result<AdapterConnection> | undefined;
  private readonly waiters: AcceptWaiter[] = [];

  /**
   * WebSocket URL the adapter connects to. Fixed while the server listens, so
   * it stays readable after `close()` (a late connect timeout still reports it).
   */
  readonly endpoint: string;
  readonly port: number;

  private constructor(
    private readonly server: WebSocketServer,
    readonly token: string,
    private readonly options: AdapterServerOptions,
  ) {
    const bound: AddressInfo | string | null = server.address();
    if (bound === null || typeof bound === "string") {
      throw new Error("the adapter listener has no TCP address");
    }
    const { address, family, port }: AddressInfo = bound;
    this.port = port;
    this.endpoint = family === "IPv6" ? `ws://[${address}]:${port}` : `ws://${address}:${port}`;
    server.on("connection", (socket: WebSocket): void => {
      this.handshake(socket);
    });
  }

  static async listen(options: AdapterServerOptions): Promise<Result<AdapterServer>> {
    const host: string = options.host ?? "127.0.0.1";
    if (!LOOPBACK_HOSTS.some((allowed: string): boolean => allowed === host)) {
      return err(
        cappyError("LISTENER_NOT_LOOPBACK", `refusing to listen on non-loopback host "${host}"`, OPERATION, {
          details: { host, allowed: [...LOOPBACK_HOSTS] },
          retryable: false,
        }),
      );
    }
    const server: WebSocketServer = new WebSocketServer({ host, port: options.port, maxPayload: MAX_MESSAGE_BYTES });
    const listening: Result<true> = await new Promise<Result<true>>((resolve: (result: Result<true>) => void): void => {
      server.once("listening", (): void => resolve(ok(true)));
      server.once("error", (cause: NodeJS.ErrnoException): void => {
        resolve(
          err(
            cappyError("LISTENER_FAILED", `could not listen on ${host}:${options.port}`, OPERATION, {
              details: { host, port: options.port, cause: cause.code ?? cause.message },
              retryable: cause.code === "EADDRINUSE",
            }),
          ),
        );
      });
    });
    if (listening.kind === "failed") {
      server.close();
      return listening;
    }
    return ok(new AdapterServer(server, options.token ?? newSessionToken(), { ...options, host }));
  }

  /** Environment to pass to a launched game process. */
  launchEnvironment(): Record<string, string> {
    return { [ENDPOINT_ENV]: this.endpoint, [TOKEN_ENV]: this.token };
  }

  /** Wait for the adapter to connect and complete the handshake. */
  accept(timeoutMs: number): Promise<Result<AdapterConnection>> {
    if (this.outcome !== undefined) {
      return Promise.resolve(this.outcome);
    }
    return new Promise<Result<AdapterConnection>>((resolve: AcceptWaiter): void => {
      const timer: NodeJS.Timeout = setTimeout((): void => {
        resolve(
          err(
            cappyError("ADAPTER_CONNECT_TIMEOUT", `no game adapter connected within ${timeoutMs} ms`, OPERATION, {
              details: { endpoint: this.endpoint, timeoutMs },
              retryable: true,
            }),
          ),
        );
      }, timeoutMs);
      // The listener keeps Cappy waiting. Once it has closed, nobody needs the timeout.
      timer.unref();
      this.waiters.push((result: Result<AdapterConnection>): void => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  async close(): Promise<void> {
    if (this.outcome?.kind === "succeeded") {
      this.outcome.value.close();
    }
    for (const client of this.server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve: () => void): void => {
      this.server.close((): void => resolve());
    });
  }

  private settle(result: Result<AdapterConnection>): void {
    if (this.outcome !== undefined) {
      return;
    }
    this.outcome = result;
    for (const waiter of this.waiters.splice(0)) {
      waiter(result);
    }
  }

  private fail(socket: WebSocket, error: CappyError): void {
    send(socket, { type: "reject", code: error.code, message: error.message });
    socket.close(1008, error.code);
    this.settle(err(error));
  }

  private handshake(socket: WebSocket): void {
    // Errors are always followed by "close"; an unhandled "error" would crash.
    socket.on("error", (): undefined => undefined);
    if (this.outcome !== undefined) {
      send(socket, { type: "reject", code: "OPERATION_BUSY", message: "Cappy already has an adapter connection" });
      socket.close(1013, "busy");
      return;
    }
    const timer: NodeJS.Timeout = setTimeout((): void => socket.terminate(), this.options.handshakeTimeoutMs ?? 10_000);
    socket.once("close", (): void => clearTimeout(timer));

    socket.once("message", (data: RawData, isBinary: boolean): void => {
      clearTimeout(timer);
      let raw: unknown;
      try {
        raw = isBinary ? undefined : JSON.parse(data.toString());
      } catch {
        raw = undefined;
      }
      const claim: z.ZodSafeParseResult<z.output<typeof helloClaimSchema>> = helloClaimSchema.safeParse(raw);

      // Connections that do not present this launch's token are strays, not
      // our game: turn them away and keep waiting.
      if (!claim.success || !tokensMatch(this.token, claim.data.token)) {
        send(socket, { type: "reject", code: "PROTOCOL_UNAUTHENTICATED", message: "unknown session token" });
        socket.close(1008, "unauthenticated");
        return;
      }

      const hello: z.ZodSafeParseResult<HelloMessage> = helloSchema.safeParse(raw);
      if (!hello.success) {
        const issue: z.core.$ZodIssue | undefined = hello.error.issues[0];
        this.fail(
          socket,
          cappyError("PROTOCOL_INVALID_MESSAGE", `invalid hello: ${issue?.message ?? "schema violation"}`, OPERATION, {
            details: { path: issue?.path.join(".") ?? "" },
          }),
        );
        return;
      }

      const version: number | undefined = negotiateVersion(hello.data.protocol);
      if (version === undefined) {
        this.fail(
          socket,
          cappyError(
            "PROTOCOL_VERSION_INCOMPATIBLE",
            `adapter speaks protocol ${hello.data.protocol.min}-${hello.data.protocol.max}; Cappy supports ${SUPPORTED_PROTOCOL.min}-${SUPPORTED_PROTOCOL.max}`,
            OPERATION,
            { details: { adapter: hello.data.protocol, supported: SUPPORTED_PROTOCOL }, retryable: false },
          ),
        );
        return;
      }

      const expected: string | undefined = this.options.expectedAdapter;
      if (expected !== undefined && hello.data.adapter.name !== expected) {
        this.fail(
          socket,
          cappyError(
            "ADAPTER_UNEXPECTED",
            `adapter "${hello.data.adapter.name}" connected, but the project expects "${expected}"`,
            OPERATION,
            {
              details: { expected, connected: hello.data.adapter.name },
              retryable: false,
            },
          ),
        );
        return;
      }

      const missing: string[] = missingCapabilities(hello.data.capabilities, this.options.requiredCapabilities ?? []);
      if (missing.length > 0) {
        this.fail(
          socket,
          cappyError("CAPABILITY_MISSING", `adapter lacks required capabilities: ${missing.join(", ")}`, OPERATION, {
            details: { missing, advertised: hello.data.capabilities },
            retryable: false,
          }),
        );
        return;
      }

      send(socket, {
        type: "welcome",
        protocol: version,
        controller: this.options.controller ?? { name: "cappy", version: CAPPY_VERSION },
      });
      const { id, name }: HelloMessage["game"] = hello.data.game;
      const connection: AdapterConnection = new AdapterConnection(
        socket,
        {
          protocolVersion: version,
          adapter: hello.data.adapter,
          // An adapter that sends no name leaves the key out.
          game: name === undefined ? { id } : { id, name },
          ...(hello.data.build === undefined ? {} : { build: hello.data.build }),
          capabilities: hello.data.capabilities,
        },
        this.options.heartbeat ?? DEFAULT_HEARTBEAT,
      );
      this.settle(ok(connection));
    });
  }
}
