import {
  type CommandResult,
  type LoadedConfig,
  type Result,
  type Scenario,
  cappyError,
  commandFailure,
  commandSuccess,
  err,
} from "@uppercut-labs/cappy-internal-core";
import type { NegotiatedAdapter } from "@uppercut-labs/cappy-internal-protocol";
import type { CommandContext } from "../context.js";
import { type GameSession, launchGame } from "../game.js";
import { loadCommandConfig } from "../project.js";

export type ScenariosReport = {
  readonly adapter: NegotiatedAdapter;
  readonly scenarios: readonly Scenario[];
};

type ScenarioList = Result<readonly Scenario[]>;

/** Launch the game, negotiate with its adapter, and list registered scenarios. Records nothing. */
export async function scenarios(context: CommandContext): Promise<CommandResult<ScenariosReport>> {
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
    onAddonWarning: (warning: string): void => {
      warnings.push(warning);
    },
  });
  if (session.kind === "failed") {
    return commandFailure("scenarios", session.error, options);
  }
  let onAbort: () => void = (): void => undefined;
  const aborted: Promise<ScenarioList> = new Promise<ScenarioList>((resolve: (list: ScenarioList) => void): void => {
    onAbort = (): void => resolve(err(cappyError("OPERATION_CANCELLED", "scenario discovery cancelled", "scenarios")));
  });
  context.signal?.addEventListener("abort", onAbort, { once: true });
  if (context.signal?.aborted === true) {
    onAbort();
  }
  try {
    const listed: ScenarioList = await Promise.race([session.value.connection.listScenarios(config.timeouts.readyMs), aborted]);
    if (listed.kind === "failed") {
      return commandFailure("scenarios", listed.error, options);
    }
    return commandSuccess("scenarios", { adapter: session.value.connection.negotiated, scenarios: listed.value }, options);
  } finally {
    context.signal?.removeEventListener("abort", onAbort);
    await session.value.close();
  }
}
