import { assertNever } from "./assert-never.js";
import type { Scenario, ScenarioParameters } from "./domain.js";
import { cappyError } from "./errors.js";
import { type Result, err, ok } from "./result.js";

type ParameterSpec = Scenario["parameters"][string];
type ParameterValue = ScenarioParameters[string];

type ParsedParameter = {
  readonly kind: "parsed";
  readonly value: ParameterValue;
};

type RefusedParameter = {
  readonly kind: "refused";
  readonly problem: string;
};

type ParameterParse = ParsedParameter | RefusedParameter;

function refused(name: string, requirement: string): RefusedParameter {
  return { kind: "refused", problem: `parameter "${name}" must be ${requirement}` };
}

/** Read the text given for a parameter as the parameter's type. */
function parseParameterType(name: string, spec: ParameterSpec, text: string): ParameterParse {
  switch (spec.type) {
    case "boolean":
      return text === "true" || text === "false" ? { kind: "parsed", value: text === "true" } : refused(name, "true or false");
    case "integer":
    case "number": {
      const parsed: number = Number(text);
      if (text.trim() === "" || !Number.isFinite(parsed) || (spec.type === "integer" && !Number.isInteger(parsed))) {
        return refused(name, spec.type === "integer" ? "an integer" : "a number");
      }
      return { kind: "parsed", value: parsed };
    }
    case "string":
      return { kind: "parsed", value: text };
    default:
      return assertNever(spec.type);
  }
}

/** Read the text given for a parameter, and check it against the parameter's enum and range. */
function parseParameter(name: string, spec: ParameterSpec, text: string): ParameterParse {
  const typed: ParameterParse = parseParameterType(name, spec, text);
  if (typed.kind === "refused") {
    return typed;
  }
  const value: ParameterValue = typed.value;
  // An enum lists strings and numbers only, so no boolean is ever in one.
  if (spec.enum !== undefined && (typeof value === "boolean" || !spec.enum.includes(value))) {
    return refused(name, `one of ${spec.enum.join(", ")}`);
  }
  if (
    typeof value === "number" &&
    ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum))
  ) {
    return refused(name, `within ${spec.minimum ?? "-∞"}..${spec.maximum ?? "∞"}`);
  }
  return typed;
}

/**
 * Parse `key=value` strings (from the CLI) against a scenario's parameter
 * schema, apply defaults, and validate types, enums, ranges, and required
 * parameters. Unknown parameters are rejected.
 */
export function resolveScenarioParameters(scenario: Scenario, assignments: readonly string[]): Result<ScenarioParameters> {
  const problems: string[] = [];
  const raw: Map<string, string> = new Map<string, string>();
  for (const assignment of assignments) {
    const separator: number = assignment.indexOf("=");
    if (separator <= 0) {
      problems.push(`"${assignment}" is not key=value`);
      continue;
    }
    raw.set(assignment.slice(0, separator), assignment.slice(separator + 1));
  }

  const resolved: ScenarioParameters = {};
  for (const name of raw.keys()) {
    if (!Object.hasOwn(scenario.parameters, name)) {
      problems.push(`unknown parameter "${name}"`);
    }
  }
  for (const [name, spec] of Object.entries(scenario.parameters)) {
    const text: string | undefined = raw.get(name);
    if (text === undefined) {
      if (spec.default !== undefined) {
        resolved[name] = spec.default;
      } else if (spec.required) {
        problems.push(`missing required parameter "${name}"`);
      }
      continue;
    }
    const parsed: ParameterParse = parseParameter(name, spec, text);
    if (parsed.kind === "refused") {
      problems.push(parsed.problem);
      continue;
    }
    resolved[name] = parsed.value;
  }

  if (problems.length > 0) {
    return err(
      cappyError("PARAMETER_INVALID", `invalid parameters for scenario "${scenario.id}": ${problems.join("; ")}`, "scenario.parameters", {
        details: { scenario: scenario.id, problems },
        retryable: false,
      }),
    );
  }
  return ok(resolved);
}
