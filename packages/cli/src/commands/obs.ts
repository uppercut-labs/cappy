import {
  type CappyError,
  type CommandResult,
  type Result,
  cappyError,
  commandFailure,
  commandSuccess,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import {
  type PortableInstallReport,
  type PortableObs,
  type PortableObsHost,
  installPortableObs,
  portableObsHost,
  startPortableObs,
} from "@uppercut-labs/cappy-internal-obs";
import type { CommandContext } from "../context.js";
import { interruptible } from "../interrupts.js";

/**
 * `cappy obs install`: download and verify the portable OBS that `obs.portable`
 * records with, and start it once. That shows it works here, and brings up
 * Windows Firewall's question now, not in the middle of a first capture.
 */
export async function obs(context: CommandContext): Promise<CommandResult<PortableInstallReport>> {
  const options: { readonly correlationId: string } = { correlationId: context.correlationId };
  if (context.positionals[0] !== "install" || context.positionals.length > 1) {
    return commandFailure("obs", cappyError("USAGE_INVALID", "usage: cappy obs install", "obs"), options);
  }
  const host: PortableObsHost = portableObsHost(context.env);
  const installed: Result<PortableInstallReport> = await installPortableObs(host, {
    progress: (text: string): void => context.progress(text),
  });
  if (installed.kind === "failed") {
    return commandFailure("obs", installed.error, options);
  }
  const { changed, directory }: PortableInstallReport = installed.value;
  if (changed) {
    context.progress(
      "Starting it once to check it. Windows Firewall may ask about OBS. You can refuse: Cappy connects from this computer only.\n",
    );
    const checked: Result<void> = await interruptible(
      context,
      (listening: CommandContext): Promise<Result<void>> => startOnce(host, listening),
      { stopOnEnter: false },
    );
    if (checked.kind === "failed") {
      const { code, message, details }: CappyError = checked.error;
      const failure: string = `OBS is installed in ${directory} but did not start: ${message}`;
      return commandFailure("obs", cappyError(code, failure, "obs", details === undefined ? {} : { details }), options);
    }
  }
  return commandSuccess("obs", installed.value, options);
}

/** Start the portable OBS and close it again. */
async function startOnce(host: PortableObsHost, context: CommandContext): Promise<Result<void>> {
  const started: Result<PortableObs> = await startPortableObs(host, { env: context.env, signal: context.signal });
  if (started.kind === "failed") {
    return started;
  }
  await started.value.stop();
  return ok(undefined);
}

export function renderObs(result: CommandResult<PortableInstallReport>): string {
  if (result.kind === "failed") {
    return "";
  }
  const { version, directory, changed }: PortableInstallReport = result.data;
  return changed
    ? `Installed the portable OBS ${version} in ${directory}. It starts and answers.\n`
    : `The portable OBS ${version} is already installed in ${directory}.\n`;
}
