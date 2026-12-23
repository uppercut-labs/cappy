import { type CommandResult, cappyError, commandFailure, commandSuccess } from "@uppercut-labs/cappy-internal-core";
import { type AddonReport, addonProject, installGodotAddon } from "../addon.js";
import type { CommandContext } from "../context.js";

export async function addon(context: CommandContext, restrictToProject: boolean = false): Promise<CommandResult<AddonReport>> {
  const options: { correlationId: string } = { correlationId: context.correlationId };
  const command: string = "addon";
  if (context.positionals[0] !== "install" || context.positionals.length > 2) {
    return commandFailure(command, cappyError("USAGE_INVALID", "usage: cappy addon install [path]", command), options);
  }
  const requested: string = context.positionals[1] ?? ".";
  try {
    const projectDir: string | undefined = await addonProject(context.projectDir, requested, restrictToProject);
    if (projectDir === undefined) {
      const message: string = restrictToProject
        ? "select a Godot project directory inside the configured MCP project"
        : "select a Godot project directory containing project.godot";
      return commandFailure(command, cappyError("ADDON_PROJECT_INVALID", message, command), options);
    }
    const report: AddonReport = await installGodotAddon(projectDir);
    return commandSuccess(command, report, options);
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : String(error);
    return commandFailure(command, cappyError("ADDON_INSTALL_FAILED", "cannot install the Godot addon: " + message, command), options);
  }
}

export function renderAddon(result: CommandResult<AddonReport>): string {
  if (result.kind === "failed") {
    return "";
  }
  if (result.data.changed.length === 0) {
    return "The Cappy " + result.data.version + " Godot addon is up to date.\n";
  }
  return (
    "Installed the Cappy " +
    result.data.version +
    " Godot addon in " +
    result.data.projectDir +
    ".\n" +
    "Verified " +
    result.data.files.length +
    " files; wrote " +
    result.data.lock +
    ".\n"
  );
}
