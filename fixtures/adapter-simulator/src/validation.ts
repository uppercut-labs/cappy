import type { ParameterSpec, ScriptedEvent, SimulatedScenario, SimulatorProcessOptions } from "./simulator.js";

/*
 * Checks for the JSON the simulator reads: its options and its own replay
 * payloads. They look at the fields the simulator uses and leave any other
 * alone, so a test can send Cappy a scenario Cappy has to refuse.
 */

type Check<T> = (value: unknown) => value is T;

/** One check for every field of `T`; leaving a field out fails the type check. */
type FieldChecks<T> = { readonly [Field in keyof T]-?: Check<Exclude<T[Field], undefined>> };

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isAnything(_value: unknown): _value is unknown {
  return true;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isListOf<T>(value: unknown, isItem: Check<T>): value is readonly T[] {
  return Array.isArray(value) && value.every((item: unknown): boolean => isItem(item));
}

function isStringList(value: unknown): value is readonly string[] {
  return isListOf(value, isString);
}

/** Whether `value` is an object with every required field, and with no checked field of the wrong type. */
function hasFields(
  value: unknown,
  checks: Readonly<Record<string, (field: unknown) => boolean>>,
  required: readonly string[] = [],
): value is Readonly<Record<string, unknown>> {
  return (
    isRecord(value) &&
    required.every((name: string): boolean => name in value) &&
    Object.entries(checks).every(
      ([name, isValid]: [string, (field: unknown) => boolean]): boolean => !(name in value) || isValid(value[name]),
    )
  );
}

const SCRIPTED_EVENT_FIELDS = {
  event: isString,
  t: isNumber,
  durationMs: isNumber,
  payload: isAnything,
} satisfies FieldChecks<ScriptedEvent>;

function isScriptedEvent(value: unknown): value is ScriptedEvent {
  return hasFields(value, SCRIPTED_EVENT_FIELDS, ["event", "t"]);
}

export function isScript(value: unknown): value is readonly ScriptedEvent[] {
  return isListOf(value, isScriptedEvent);
}

const PARAMETER_SPEC_FIELDS = {
  type: (value: unknown): value is ParameterSpec["type"] =>
    value === "string" || value === "number" || value === "integer" || value === "boolean",
  required: isBoolean,
  default: (value: unknown): value is string | number | boolean => isString(value) || isNumber(value) || isBoolean(value),
  minimum: isNumber,
  maximum: isNumber,
} satisfies FieldChecks<ParameterSpec>;

function isParameterSpec(value: unknown): value is ParameterSpec {
  return hasFields(value, PARAMETER_SPEC_FIELDS, ["type"]);
}

const SCENARIO_FIELDS = {
  id: isString,
  name: isString,
  parameters: (value: unknown): value is Readonly<Record<string, ParameterSpec>> =>
    isRecord(value) && Object.values(value).every((spec: unknown): boolean => isParameterSpec(spec)),
  requiredCapabilities: isStringList,
  events: isScript,
  fail: (value: unknown): value is NonNullable<SimulatedScenario["fail"]> =>
    hasFields(value, { code: isString, message: isString }, ["code", "message"]),
} satisfies FieldChecks<SimulatedScenario>;

function isSimulatedScenario(value: unknown): value is SimulatedScenario {
  return hasFields(value, SCENARIO_FIELDS, ["id", "name"]);
}

const PROCESS_OPTION_FIELDS = {
  capabilities: isStringList,
  adapter: (value: unknown): value is NonNullable<SimulatorProcessOptions["adapter"]> =>
    hasFields(value, { name: isString, version: isString }, ["name", "version"]),
  game: (value: unknown): value is NonNullable<SimulatorProcessOptions["game"]> =>
    hasFields(value, { id: isString, name: isString }, ["id"]),
  build: isString,
  replayPayloadBase64: isString,
  replayHandoff: (value: unknown): value is "inline" | "file" => value === "inline" || value === "file",
  replayDir: isString,
  omitReplay: isBoolean,
  timeScale: isNumber,
  receivedReplayDir: isString,
  scenarios: (value: unknown): value is readonly SimulatedScenario[] => isListOf(value, isSimulatedScenario),
  movie: (value: unknown): value is NonNullable<SimulatorProcessOptions["movie"]> =>
    hasFields(value, { blank: isBoolean, audio: isBoolean, frameIntervalMs: isNumber }),
  omitFrames: isBoolean,
  respondToPings: isBoolean,
  neverReady: isBoolean,
  onInterrupt: (value: unknown): value is "disconnect" | "fail" => value === "disconnect" || value === "fail",
} satisfies FieldChecks<SimulatorProcessOptions>;

function isProcessOptions(value: unknown): value is SimulatorProcessOptions {
  return hasFields(value, PROCESS_OPTION_FIELDS);
}

/** The options in a JSON text. Throws on a text that is not JSON, and on an option of the wrong type. */
export function parseProcessOptions(text: string): SimulatorProcessOptions {
  const options: unknown = JSON.parse(text);
  if (!isProcessOptions(options)) {
    throw new Error(`invalid simulator options: ${text}`);
  }
  return options;
}
