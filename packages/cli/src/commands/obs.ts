import { type CommandResult, type Result, cappyError, commandFailure, commandSuccess } from "@uppercut-labs/cappy-internal-core";
import { type PortableInstallReport, installPortableObs, portableObsHost } from "@uppercut-labs/cappy-internal-obs";
import type { CommandContext } from "../context.js";

/** `cappy obs install`: download and verify the portable OBS that `obs.portable` records with. */
export async function obs(context: CommandContext): Promise<CommandResult<PortableInstallReport>> {
  const options: { correlationId: string } = { correlationId: context.correlationId };
  if (context.positionals[0] !== "install" || context.positionals.length > 1) {
    return commandFailure("obs", cappyError("USAGE_INVALID", "usage: cappy obs install", "obs"), options);
  }
  const installed: Result<PortableInstallReport> = await installPortableObs(portableObsHost(context.env), {
    progress: (text: string): void => context.progress(text),
  });
  return installed.ok ? commandSuccess("obs", installed.value, options) : commandFailure("obs", installed.error, options);
}

export function renderObs(result: CommandResult<PortableInstallReport>): string {
  if (!result.ok) {
    return "";
  }
  const { version, directory, changed }: PortableInstallReport = result.data;
  return changed
    ? `Installed the portable OBS ${version} in ${directory}.\nThe first capture may bring up a Windows Firewall question about OBS. You can refuse it: Cappy connects from this computer only.\n` : `The portable OBS ${version} is already installed in ${directory}.\n`;
}
