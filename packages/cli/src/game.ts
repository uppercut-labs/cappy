import path from "node:path";
import {
  type CappyConfig,
  type CappyError,
  type ChildExit,
  ManagedProcess,
  type MovieLaunch,
  type Result,
  type StoppedProcess,
  cappyError,
  err,
  gameArguments,
  livenessTimeout,
  ok,
  resolveExecutable,
} from "@uppercut-labs/cappy-internal-core";
import { staleAddonWarning } from "./addon.js";
import { failureOrCancel } from "./interrupts.js";
import {
  type AdapterConnection,
  AdapterServer,
  DEFAULT_HEARTBEAT,
  FRAME_RATE_ENV,
  type HeartbeatOptions,
} from "@uppercut-labs/cappy-internal-protocol";

/** A launched game with a negotiated adapter connection. */
export interface GameSession {
  readonly connection: AdapterConnection;
  readonly process: ManagedProcess;
  /**
   * Disconnect, stop the game process tree, and close the listener. The game
   * gets `graceMs` (default 2 s) to exit on its own before it is stopped. That
   * includes a game whose launcher has already ended.
   */
  close(graceMs?: number): Promise<StoppedProcess>;
}

export type LaunchOptions = {
  readonly config: CappyConfig;
  readonly projectDir: string;
  readonly env: NodeJS.ProcessEnv;
  /** Defaults to every 2 s, timing out after the configured liveness timeout. */
  readonly heartbeat?: HeartbeatOptions;
  /** Cancels the launch, and everything asked of the adapter once it has connected. A command passes its own signal on. */
  readonly signal: AbortSignal | undefined;
  /** What the error says when the signal cancels an operation. */
  readonly cancelReason: string;
  /** Non-blocking diagnostic emitted when the Godot addon completes the handshake. */
  readonly onAddonWarning?: (warning: string) => void;
  /** Launch for the movie recorder: substitute its tokens and tell the game its frame rate. */
  readonly movie?: MovieLaunch;
};

/** The adapter connected, or its connection was refused. */
type AdapterAccepted = { readonly kind: "accepted"; readonly result: Result<AdapterConnection> };
type GameExited = { readonly kind: "exited"; readonly exit: ChildExit };
type LaunchCancelled = { readonly kind: "cancelled" };
type LaunchOutcome = AdapterAccepted | GameExited | LaunchCancelled;

/**
 * The game's environment: Cappy's own, then `game.env` (with any build's
 * `env` merged in), then the variables Cappy sets for this launch, which
 * configuration cannot override.
 */
export function gameEnvironment(config: CappyConfig, env: NodeJS.ProcessEnv, launch: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  return { ...env, ...config.game.env, ...launch };
}

export function gameWorkingDirectory(config: CappyConfig, projectDir: string): string {
  return config.game.cwd === undefined ? projectDir : path.resolve(projectDir, config.game.cwd);
}

/**
 * Start the adapter listener, launch the configured game with the endpoint
 * and session token in its environment, and wait for the handshake. A
 * cancelled launch has ended the game by the time this returns.
 */
export async function launchGame(options: LaunchOptions): Promise<Result<GameSession>> {
  const { config, projectDir, env }: LaunchOptions = options;
  const cancelled = (): Result<never> => err(cappyError("OPERATION_CANCELLED", "game launch cancelled", "game.launch"));
  const isCancelled = (): boolean => options.signal?.aborted === true;
  if (isCancelled()) {
    return cancelled();
  }
  const cwd: string = gameWorkingDirectory(config, projectDir);
  const args: Result<string[]> = gameArguments(config.game, options.movie);
  if (args.kind === "failed") {
    return args;
  }
  const executable: string | undefined = await resolveExecutable(config.game.command, { cwd, env });
  if (executable === undefined) {
    return err(
      cappyError("GAME_LAUNCH_FAILED", `game command "${config.game.command}" was not found`, "game.launch", {
        details: { command: config.game.command, cwd },
        retryable: false,
      }),
    );
  }

  const listening: Result<AdapterServer> = await AdapterServer.listen({
    host: config.adapter.host,
    port: config.adapter.port,
    requiredCapabilities: config.adapter.requiredCapabilities,
    ...(config.adapter.expectedAdapter === undefined ? {} : { expectedAdapter: config.adapter.expectedAdapter }),
    heartbeat: options.heartbeat ?? {
      intervalMs: DEFAULT_HEARTBEAT.intervalMs,
      timeoutMs: livenessTimeout(config, options.movie === undefined ? "obs" : "movie"),
    },
  });
  if (listening.kind === "failed") {
    return listening;
  }
  const server: AdapterServer = listening.value;
  if (isCancelled()) {
    await server.close();
    return cancelled();
  }

  let game: ManagedProcess;
  try {
    const launch: Readonly<Record<string, string>> = {
      ...server.launchEnvironment(),
      ...(options.movie === undefined ? {} : { [FRAME_RATE_ENV]: String(options.movie.fps) }),
    };
    game = ManagedProcess.start(executable, args.value, { cwd, env: gameEnvironment(config, env, launch), mayLeaveChildren: true });
  } catch (cause) {
    await server.close();
    return err(
      cappyError("GAME_LAUNCH_FAILED", `could not start "${executable}"`, "game.launch", {
        details: { command: executable, cause: String(cause) },
      }),
    );
  }

  let onAbort: () => void = (): void => undefined;
  const aborted: Promise<LaunchCancelled> = new Promise<LaunchCancelled>((resolve: (cancelled: LaunchCancelled) => void): void => {
    onAbort = (): void => resolve({ kind: "cancelled" });
  });
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (isCancelled()) {
    onAbort();
  }
  const outcome: LaunchOutcome = await Promise.race<LaunchOutcome>([
    server.accept(config.timeouts.connectMs).then((result: Result<AdapterConnection>): AdapterAccepted => ({ kind: "accepted", result })),
    game.exited.then((exit: ChildExit): GameExited => ({ kind: "exited", exit })),
    aborted,
  ]).finally((): void => options.signal?.removeEventListener("abort", onAbort));

  if (outcome.kind === "cancelled") {
    await game.stop(0);
    await server.close();
    return cancelled();
  }

  if (outcome.kind === "exited" || outcome.result.kind === "failed") {
    await game.stop(0);
    await server.close();
    if (outcome.kind === "accepted" && outcome.result.kind === "failed") {
      return outcome.result;
    }
    const exit: ChildExit = outcome.kind === "exited" ? outcome.exit : await game.exited;
    if (exit.spawnError !== undefined) {
      return err(
        cappyError("GAME_LAUNCH_FAILED", `could not start "${executable}": ${exit.spawnError}`, "game.launch", {
          details: { command: executable, spawnError: exit.spawnError },
        }),
      );
    }
    const exited: CappyError = cappyError("GAME_EXITED", "the game exited before its adapter connected", "game.launch", {
      details: { command: executable, exitCode: exit.exitCode, signal: exit.signal, stderr: exit.stderrTail.slice(-1000) },
    });
    return err(await failureOrCancel(exited, options.signal, "game launch cancelled"));
  }

  const connection: AdapterConnection = outcome.result.value;
  const warning: string | undefined = staleAddonWarning(connection.negotiated.adapter.name, connection.negotiated.adapter.version);
  if (warning !== undefined) {
    options.onAddonWarning?.(warning);
  }
  const cancelOperations = (): void => connection.cancel(options.cancelReason);
  options.signal?.addEventListener("abort", cancelOperations, { once: true });
  if (isCancelled()) {
    cancelOperations();
  }
  return ok({
    connection,
    process: game,
    async close(graceMs?: number): Promise<StoppedProcess> {
      options.signal?.removeEventListener("abort", cancelOperations);
      connection.close();
      const exit: StoppedProcess = await game.stop(graceMs);
      await server.close();
      return exit;
    },
  });
}
