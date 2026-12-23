import { parseArgs } from "node:util";

/**
 * Every CLI flag with its whole-token shorthand (SPEC 11.1, ADR-016). A
 * multi-word flag's shorthand is its initials; a one-word flag's is its first
 * letter, or its first two letters when the first letter is taken.
 */
export const FLAGS = {
  json: { type: "boolean", short: "j" },
  project: { type: "string", short: "C" },
  config: { type: "string", short: "c" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  preset: { type: "string", short: "p" },
  param: { type: "string", short: "pa", multiple: true },
  take: { type: "string", short: "t" },
  capture: { type: "boolean", short: "ca" },
  "no-capture": { type: "boolean", short: "nc" },
  duration: { type: "string", short: "d" },
  "dry-run": { type: "boolean", short: "dr" },
  failed: { type: "boolean", short: "f" },
  "older-than": { type: "string", short: "ot" },
  logs: { type: "boolean", short: "l" },
  all: { type: "boolean", short: "a" },
  "min-ssim": { type: "string", short: "ms" },
  "min-frame-ssim": { type: "string", short: "mfs" },
  "max-drift-ms": { type: "string", short: "mdm" },
  "require-same-events": { type: "boolean", short: "rse" },
  build: { type: "string", short: "b" },
  format: { type: "string", short: "fo" },
  out: { type: "string", short: "o" },
  "keep-going": { type: "boolean", short: "kg" },
} as const satisfies Record<string, FlagSpec>;

export type FlagSpec = {
  readonly type: "boolean" | "string";
  readonly short: string;
  readonly multiple?: boolean;
};

/** Shorthands that predate the initials rule and are kept deliberately. */
export const SHORTHAND_EXCEPTIONS: Readonly<Record<string, string>> = { project: "C" };

export type FlagName = keyof typeof FLAGS;

const FLAG_SPECS: readonly [string, FlagSpec][] = Object.entries(FLAGS);

type ParseOptions = {
  [K in FlagName]: (typeof FLAGS)[K] extends { multiple: true }
    ? { type: (typeof FLAGS)[K]["type"]; multiple: true }
    : { type: (typeof FLAGS)[K]["type"] };
};

type ParsedFlag = { readonly type: FlagSpec["type"]; readonly multiple?: true };

/** `parseArgs` options for every flag. Shorthands are translated beforehand, so none are declared here. */
function parseOptions(): ParseOptions {
  const options: Record<string, ParsedFlag> = Object.fromEntries(
    FLAG_SPECS.map(([name, spec]: [string, FlagSpec]): [string, ParsedFlag] => [
      name,
      spec.multiple === true ? { type: spec.type, multiple: true } : { type: spec.type },
    ]),
  );
  // `Object.fromEntries` forgets which key each value came from; every flag is here, with its own type.
  return options as ParseOptions;
}

const BY_SHORT: ReadonlyMap<string, string> = new Map<string, string>(
  FLAG_SPECS.map(([name, spec]: [string, FlagSpec]): [string, string] => [spec.short, name]),
);
type FlagParsing = {
  readonly args: string[];
  readonly allowPositionals: true;
  readonly strict: true;
  readonly options: ParseOptions;
};

export type ParsedFlags = ReturnType<typeof parseArgs<FlagParsing>>;

/** Parse translated arguments; throws on a flag Cappy does not have, or one without its value. */
export function parseFlags(args: string[]): ParsedFlags {
  return parseArgs<FlagParsing>({ args, allowPositionals: true, strict: true, options: parseOptions() });
}

const SHORTHAND: RegExp = /^-[A-Za-z]+$/;

type TranslatedArguments = { readonly kind: "translated"; readonly args: string[] };
type UnknownShorthand = { readonly kind: "unknown"; readonly token: string };
export type Translation = TranslatedArguments | UnknownShorthand;

/** The flags that take a value. */
const TAKES_VALUE: ReadonlySet<string> = new Set<string>(
  FLAG_SPECS.filter(([, spec]: [string, FlagSpec]): boolean => spec.type === "string").map(([name]: [string, FlagSpec]): string => name),
);

/**
 * Replace each shorthand token with its long flag. A shorthand is always one
 * whole token (`-nc` is never `-n -c`), and an option's value is passed
 * through untouched even when it starts with `-`: such a value is joined to
 * its flag (`--preset=-x`) so strict parsing reads it as the value.
 */
export function translateShorthands(argv: readonly string[]): Translation {
  const args: string[] = [];
  for (let index: number = 0; index < argv.length; index += 1) {
    const token: string = argv[index] ?? "";
    if (token === "--") {
      args.push(...argv.slice(index));
      break;
    }
    let long: string | undefined;
    if (SHORTHAND.test(token)) {
      long = BY_SHORT.get(token.slice(1));
      if (long === undefined) {
        return { kind: "unknown", token };
      }
    } else if (token.startsWith("--") && !token.includes("=")) {
      long = token.slice(2);
    } else {
      args.push(token);
      continue;
    }
    const value: string | undefined = argv[index + 1];
    if (TAKES_VALUE.has(long) && value !== undefined) {
      args.push(value.startsWith("-") ? `--${long}=${value}` : `--${long}`, ...(value.startsWith("-") ? [] : [value]));
      index += 1;
    } else {
      args.push(`--${long}`);
    }
  }
  return { kind: "translated", args };
}
