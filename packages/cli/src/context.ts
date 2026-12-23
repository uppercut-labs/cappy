import type { HelperCommand } from "@uppercut-labs/cappy-internal-window";

/** Operator requests that end a long-running command. */
export interface Interrupts {
  /** Finish normally, such as stopping a freeform recording. */
  readonly stop: Promise<void>;
  /** Abort; the operation ends cancelled, never successful. */
  readonly cancel: Promise<void>;
  dispose(): void;
}

export type ListenOptions = {
  /** Whether Enter requests a stop; true unless a command has nothing to stop, and then its input is left alone. */
  readonly stopOnEnter?: boolean;
};

export type CommandFlags = Readonly<Record<string, string | boolean | readonly string[] | undefined>>;

/** What every command receives from the CLI shell. */
export type CommandContext = {
  readonly projectDir: string;
  /** Explicit config path from `--config`, relative to the project. */
  readonly configPath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly correlationId: string;
  /** Command arguments after the command name. */
  readonly positionals: readonly string[];
  readonly flags: CommandFlags;
  /** Aborts when the command is cancelled: by Ctrl+C or SIGTERM once it is `interruptible`, and by the MCP client. */
  readonly signal?: AbortSignal;
  /** Replaces the shipped window recorder program, for tests. */
  readonly windowHelper?: HelperCommand;
  /** Human progress messages; silent in JSON mode. */
  progress(text: string): void;
  /** Start listening for stop/cancel requests. */
  listenForInterrupts(options?: ListenOptions): Interrupts;
};

/** The value of a flag that takes one, such as `--preset`; undefined when it was not given. */
export function textFlag(context: Pick<CommandContext, "flags">, name: string): string | undefined {
  const value: CommandFlags[string] = context.flags[name];
  return typeof value === "string" ? value : undefined;
}

/** Output sinks and operator input, injectable so the CLI can run in-process under test. */
export interface CliIO {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  write(text: string): void;
  writeError(text: string): void;
  listenForInterrupts?(options?: ListenOptions): Interrupts;
  readonly windowHelper?: HelperCommand;
}

/** Interrupts that never fire, for non-interactive use. */
export function noInterrupts(): Interrupts {
  const never: Promise<void> = new Promise<void>((): void => undefined);
  return { stop: never, cancel: never, dispose: (): void => undefined };
}
