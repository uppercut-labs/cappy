import {
  type CommandResult,
  type LoadedConfig,
  type Result,
  type Scenario,
  commandFailure,
  commandSuccess,
} from "@uppercut-labs/cappy-internal-core";
import type { NegotiatedAdapter } from "@uppercut-labs/cappy-internal-protocol";
import type { CommandContext } from "../context.js";
import { type GameSession, launchGame } from "../game.js";
import { failureOrCancel, interruptible } from "../interrupts.js";
import { loadCommandConfig } from "../project.js";

export type ScenariosReport = {
  readonly adapter: NegotiatedAdapter;
  readonly scenarios: readonly Scenario[];
};

const CANCELLED: string = "scenario discovery cancelled";

/** Launch the game, negotiate with its adapter, and list registered scenarios. Records nothing. */
export function scenarios(context: CommandContext): Promise<CommandResult<ScenariosReport>> {
  return interruptible(context, listScenarios, { stopOnEnter: false });
}

async function listScenarios(context: CommandContext): Promise<CommandResult<ScenariosReport>> {
  const warnings: string[] = [];
  const options: { correlationId: string; warnings: string[] } = { correlationId: context.correlationId, warnings };
  const loaded: Result<LoadedConfig> = await loadCommandConfig(context);
  if (loaded.kind === "failed") {
    return commandFailure("scenarios", loaded.error, options);
  }
  const { config, projectDir }: LoadedConfig = loaded.value;

  const session: Result<GameSession> = await launchGame({
    config,
    projectDir,
    env: context.env,
    signal: context.signal,
    cancelReason: CANCELLED,
    onAddonWarning: (warning: string): void => {
      warnings.push(warning);
    },
  });
  if (session.kind === "failed") {
    return commandFailure("scenarios", session.error, options);
  }
  try {
    const listed: Result<readonly Scenario[]> = await session.value.connection.listScenarios(config.timeouts.readyMs);
    if (listed.kind === "failed") {
      return commandFailure("scenarios", await failureOrCancel(listed.error, context.signal, CANCELLED), options);
    }
    return commandSuccess("scenarios", { adapter: session.value.connection.negotiated, scenarios: listed.value }, options);
  } finally {
    await session.value.close();
  }
}
