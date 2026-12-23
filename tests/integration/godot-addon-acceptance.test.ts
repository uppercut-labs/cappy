import { execFile } from "node:child_process";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveExecutable } from "@uppercut-labs/cappy-internal-core";
import { type Harness, configure, createHarness, disposeHarness, repoRoot, runCli } from "../../packages/cli/test/support.js";

const engine: string | undefined =
  process.env["CAPPY_REAL_TOOLS"] === "1" ? await resolveExecutable("godot", { cwd: repoRoot }) : undefined;
const linuxReleaseTemplate: string | undefined = process.env["CAPPY_GODOT_RELEASE_TEMPLATE"];
const runProgram = promisify(execFile);

const SCRIPT_GATE = [
  "extends SceneTree",
  "",
  "const ADDON_SCRIPTS: Array[String] = [",
  '\t"res://addons/cappy/cappy_adapter.gd",',
  '\t"res://addons/cappy/cappy_operation.gd",',
  '\t"res://addons/cappy/cappy_replay_payload.gd",',
  '\t"res://addons/cappy/plugin.gd",',
  "]",
  "",
  "func _initialize() -> void:",
  "\tfor path: String in ADDON_SCRIPTS:",
  "\t\tvar script: Resource = load(path)",
  "\t\tif not script is GDScript:",
  '\t\t\tpush_error("Could not load " + path)',
  "\t\t\tquit(1)",
  "\t\t\treturn",
  "\t\tvar addon_script: GDScript = script",
  "\t\tif not addon_script.can_instantiate():",
  '\t\t\tpush_error("Could not instantiate " + path)',
  "\t\t\tquit(1)",
  "\t\t\treturn",
  '\tprint("CAPPY_ADDON_SCRIPT_GATE_OK")',
  "\tquit(0)",
].join("\n");

const STRICT_WARNINGS = [
  "[debug]",
  "gdscript/warnings/exclude_addons=false",
  ...[
    "untyped_declaration",
    "inferred_declaration",
    "inference_on_variant",
    "unsafe_call_argument",
    "unsafe_cast",
    "unsafe_method_access",
    "unsafe_property_access",
    "unsafe_void_return",
  ].map((warning: string): string => "gdscript/warnings/" + warning + "=2"),
].join("\n");

const RELEASE_PROBE = [
  "extends Node",
  "",
  "func _ready() -> void:",
  '\tprint("CAPPY_REGISTRATION_PROBE_DEBUG=" + str(OS.is_debug_build()))',
  "\tCappy.register_scenario(",
  '\t\t"bad_object", "Bad object", {"power": "integer"}, _prepare, _start,',
  "\t)",
  "\tCappy.register_scenario(",
  '\t\t"bad_type", "Bad type", {"power": {"type": "quaternion"}}, _prepare, _start,',
  "\t)",
  "\tCappy.register_scenario(",
  '\t\t"bad_key", "Bad key", {"power": {"type": "integer", "defualt": 7}}, _prepare, _start,',
  "\t)",
  "\tCappy.register_scenario(",
  '\t\t"bad_default", "Bad default", {"power": {"type": "integer", "default": 1.5}},',
  "\t\t_prepare, _start,",
  "\t)",
  "\tCappy.register_scenario(",
  '\t\t"good_registration", "Good registration", {"power": {"type": "integer", "default": 2}},',
  "\t\t_prepare, _start,",
  "\t)",
  "\tCappy.register_scenario(",
  '\t\t"good_registration", "Bad replacement", {"power": {"type": 42}}, _prepare, _start,',
  "\t)",
  "",
  "func _prepare(_operation: RefCounted) -> void:",
  "\tpass",
  "",
  "func _start(_operation: RefCounted) -> void:",
  "\tpass",
].join("\n");

const FILE_PROBE = [
  "extends SceneTree",
  "",
  'const Operation: GDScript = preload("res://addons/cappy/cappy_operation.gd")',
  'const ReplayPayload: GDScript = preload("res://addons/cappy/cappy_replay_payload.gd")',
  'const DIRECTORY: String = "user://cappy-replays"',
  "",
  "func _initialize() -> void:",
  '\tvar missing: ReplayPayload.ReadResult = ReplayPayload.read({"kind": "file",',
  '\t\t"path": "user://missing-replay.bin", "bytes": 10, "sha256": "0".repeat(64)})',
  '\tif missing.error_code != "REPLAY_CORRUPT":',
  "\t\tquit(1)",
  "\t\treturn",
  '\tvar unknown: ReplayPayload.ReadResult = ReplayPayload.read({"kind": "missing"})',
  '\tif unknown.error_code != "REPLAY_UNSUPPORTED":',
  "\t\tquit(2)",
  "\t\treturn",
  "\tvar blocked: FileAccess = FileAccess.open(DIRECTORY, FileAccess.WRITE)",
  "\tif blocked == null:",
  "\t\tquit(3)",
  "\t\treturn",
  "\tblocked.close()",
  "\tvar payload: PackedByteArray = PackedByteArray()",
  "\tpayload.resize(1048577)",
  "\tpayload.fill(7)",
  "\tvar sent: Array[Dictionary] = []",
  '\tvar operation: Operation = Operation.new("test_write", "freeform")',
  "\toperation.message_ready.connect(sent.append)",
  '\toperation.complete({}, payload, "file-probe")',
  '\tif not operation.done or sent.size() != 1 or sent[0].get("code") != "OPERATION_FAILED":',
  "\t\tquit(4)",
  "\t\treturn",
  "\tDirAccess.remove_absolute(DIRECTORY)",
  '\tvar good: ReplayPayload.WriteResult = ReplayPayload.write("test_write", payload, "file-probe")',
  '\tif not good.problem.is_empty() or good.handoff.get("kind") != "file":',
  "\t\tquit(5)",
  "\t\treturn",
  "\tvar loaded: ReplayPayload.ReadResult = ReplayPayload.read(good.handoff)",
  "\tif not loaded.error_code.is_empty() or loaded.bytes != payload:",
  "\t\tquit(6)",
  "\t\treturn",
  '\tgood.handoff["sha256"] = "0".repeat(64)',
  '\tif ReplayPayload.read(good.handoff).error_code != "REPLAY_CORRUPT":',
  "\t\tquit(7)",
  "\t\treturn",
  '\tprint("CAPPY_REPLAY_FILE_GATE_OK")',
  "\tquit(0)",
].join("\n");

/*
 * Calls the typed public methods with loosely typed values, then with typed ones. Godot reports a
 * rejected argument as a script error and leaves only the function that made the call, so every
 * loose call has its own function. A result stays a plain Dictionary: rejecting it would leave the
 * operation open.
 */
const TYPED_CALLS: string = [
  "extends SceneTree",
  "",
  'const Adapter: GDScript = preload("res://addons/cappy/cappy_adapter.gd")',
  'const Operation: GDScript = preload("res://addons/cappy/cappy_operation.gd")',
  "",
  "func _initialize() -> void:",
  "\tvar adapter: Adapter = Adapter.new()",
  "\t_loose_parameters(adapter)",
  "\t_loose_options(adapter)",
  "\t_loose_capabilities(adapter)",
  "\t_loose_literal_without_a_static_type()",
  "\t_plain_result()",
  "\t_typed(adapter)",
  "\tadapter.free()",
  "\tquit(0)",
  "",
  "func _noop(_operation: RefCounted) -> void:",
  "\tpass",
  "",
  "func _loose_parameters(adapter: Adapter) -> void:",
  "\tvar specs: Dictionary = {}",
  '\tadapter.register_scenario("loose", "Loose", specs, _noop, _noop)',
  '\tprint("ACCEPTED_LOOSE_PARAMETERS")',
  "",
  "func _loose_options(adapter: Adapter) -> void:",
  "\tvar options: Dictionary = {}",
  '\tadapter.register_scenario("loose", "Loose", {}, _noop, _noop, options)',
  '\tprint("ACCEPTED_LOOSE_OPTIONS")',
  "",
  "func _loose_capabilities(adapter: Adapter) -> void:",
  '\tvar names: Array = ["time_scale"]',
  "\tadapter.declare_capabilities(names)",
  '\tprint("ACCEPTED_LOOSE_CAPABILITIES")',
  "",
  "func _loose_literal_without_a_static_type() -> void:",
  "\tvar adapter: Node = Adapter.new()",
  '\tadapter.call("declare_capabilities", ["time_scale"])',
  '\tprint("ACCEPTED_LOOSE_LITERAL")',
  "",
  "func _plain_result() -> void:",
  '\tvar operation: Operation = Operation.new("plain", "scenario")',
  '\tvar result: Dictionary = {"ticks": 1}',
  "\toperation.complete(result)",
  '\tprint("PLAIN_RESULT_DONE " + str(operation.done))',
  "",
  "func _typed(adapter: Adapter) -> void:",
  "\tvar specs: Dictionary[String, Variant] = {}",
  '\tvar names: Array[String] = ["time_scale"]',
  '\tadapter.register_scenario("typed", "Typed", specs, _noop, _noop)',
  "\tadapter.declare_capabilities(names)",
  '\tprint("TYPED_CALLS_DONE")',
].join("\n");

const ENGINE_TIMEOUT: number = 90_000;

/**
 * Runs Godot with its user folder inside the test project. Linux reads the XDG
 * variables, macOS reads HOME, and Windows reads APPDATA and LOCALAPPDATA.
 */
async function runEngine(binary: string, args: readonly string[], cwd: string): Promise<string> {
  const userData: string = path.join(cwd, "test-user-data");
  const userCache: string = path.join(cwd, "test-user-cache");
  await mkdir(userData, { recursive: true });
  await mkdir(userCache, { recursive: true });
  const { stdout, stderr } = await runProgram(binary, args, {
    cwd,
    timeout: ENGINE_TIMEOUT,
    env: {
      ...process.env,
      XDG_DATA_HOME: userData,
      XDG_CONFIG_HOME: path.join(cwd, "test-user-config"),
      XDG_CACHE_HOME: userCache,
      HOME: userData,
      APPDATA: userData,
      LOCALAPPDATA: userCache,
    },
  });
  return stdout + "\n" + stderr;
}

let holder: Harness;
let demo: string;

beforeEach(async (): Promise<void> => {
  holder = await createHarness("cappy-godot-addon-acceptance-");
  demo = path.join(holder.project, "demo");
  await cp(path.join(repoRoot, "fixtures/godot-demo"), demo, {
    recursive: true,
    filter: (source: string): boolean => !source.split(path.sep).includes(".godot"),
  });
  const installed: Awaited<ReturnType<typeof runCli>> = await runCli(holder, ["addon", "install", "demo"]);
  expect(installed.code, JSON.stringify(installed.result["error"])).toBe(0);
});

afterEach(async (): Promise<void> => {
  await disposeHarness(holder);
});

it("keeps addon GDScript lines short, protects release validation, and names only the two public classes", async (): Promise<void> => {
  const root: string = path.join(repoRoot, "adapters/godot/addons/cappy");
  const classNames: string[] = [];
  for (const name of await readdir(root)) {
    if (!name.endsWith(".gd")) {
      continue;
    }
    const text: string = await readFile(path.join(root, name), "utf8");
    const lines: string[] = text.split("\n");
    const overlong: number[] = lines.flatMap((line: string, index: number): number[] => (line.length >= 100 ? [index + 1] : []));
    expect(overlong, name).toEqual([]);
    classNames.push(...[...text.matchAll(/^class_name\s+(\w+)/gm)].map((match: RegExpMatchArray): string => `${name}: ${match[1]}`));
    expect(text, name).not.toMatch(/\bassert\(/);
  }
  // Godot rejects a class named like the Autoload, so the adapter's class is not "Cappy".
  expect(classNames.sort()).toEqual(["cappy_adapter.gd: CappyAdapter", "cappy_operation.gd: CappyOperation"]);
});

describe.runIf(engine !== undefined)("Godot addon runtime gates", { timeout: 180_000 }, (): void => {
  const godot: string = engine ?? "godot";

  it("loads all addon scripts under the guide's GDScript warnings", async (): Promise<void> => {
    const version: string = await runEngine(godot, ["--version"], holder.project);
    expect(version).toMatch(/^4\.7\.2\.stable\./);
    const project: string = path.join(demo, "project.godot");
    await writeFile(project, (await readFile(project, "utf8")) + "\n" + STRICT_WARNINGS + "\n");
    await writeFile(path.join(demo, "check_addon.gd"), SCRIPT_GATE + "\n");
    const output: string = await runEngine(godot, ["--headless", "--path", demo, "--script", "res://check_addon.gd"], holder.project);
    expect(output).not.toMatch(/Parse Error|SCRIPT ERROR/);
    expect(output).toContain("CAPPY_ADDON_SCRIPT_GATE_OK");
  });

  it("rejects loosely typed arguments to the public methods and accepts typed ones", async (): Promise<void> => {
    await writeFile(path.join(demo, "check_types.gd"), TYPED_CALLS + "\n");
    const output: string = await runEngine(godot, ["--headless", "--path", demo, "--script", "res://check_types.gd"], holder.project);
    expect(output).not.toMatch(/Parse Error/);
    expect(output).not.toContain("ACCEPTED_LOOSE");
    expect(output.match(/SCRIPT ERROR: Invalid type in function '(register_scenario|declare_capabilities)[^']*'/g)).toHaveLength(4);
    expect(output).toContain("TYPED_CALLS_DONE");
    expect(output).toContain("PLAIN_RESULT_DONE true");
  });

  it("runs a game that names CappyAdapter and CappyOperation without preloading them", async (): Promise<void> => {
    const script: string = path.join(demo, "main.gd");
    const source: string = await readFile(script, "utf8");
    const preload: string = 'const Operation := preload("res://addons/cappy/cappy_operation.gd")\n';
    expect(source).toContain(preload);
    const named: string = source
      .replace(preload, "")
      .replace(/\bOperation\b(?=\s*(=|\)|$))/gm, "CappyOperation")
      .replace("func _validate_orb(parameters: Dictionary)", "func _validate_orb(parameters: Dictionary[String, Variant])")
      .replace("func _ready() -> void:\n", "func _ready() -> void:\n\tvar adapter: CappyAdapter = Cappy\n\tprint(adapter.is_active())\n");
    await writeFile(script, named);
    // Godot lists global class names when it imports the project.
    const imported: string = await runEngine(godot, ["--headless", "--path", demo, "--import"], holder.project);
    expect(imported).not.toMatch(/Parse Error|SCRIPT ERROR/);
    await configure(holder, {}, { game: { command: godot, args: ["--headless", "--path", demo] }, timeouts: { connectMs: 30_000 } });
    const ran: Awaited<ReturnType<typeof runCli>> = await runCli(holder, ["run", "orb_launch", "--param", "power=4"]);
    expect(ran.code, JSON.stringify(ran.result["error"])).toBe(0);
    expect(ran.result["data"]["events"].at(-1)["type"]).toBe("SETTLED");
  });

  it("reports missing and unwritable replay files without null dereferences and round-trips a file handoff", async (): Promise<void> => {
    await writeFile(path.join(demo, "check_replay_file.gd"), FILE_PROBE + "\n");
    const output: string = await runEngine(godot, ["--headless", "--path", demo, "--script", "res://check_replay_file.gd"], holder.project);
    expect(output).not.toMatch(/Parse Error|SCRIPT ERROR/);
    expect(output).toContain("CAPPY_REPLAY_FILE_GATE_OK");
  });

  it.runIf(process.platform === "linux" && linuxReleaseTemplate !== undefined)(
    "exports an actual release: bad specs fail by name and valid scenarios still register",
    async (): Promise<void> => {
      const project: string = path.join(demo, "project.godot");
      const before: string = await readFile(project, "utf8");
      const autoload: string = 'Cappy="*res://addons/cappy/cappy_adapter.gd"\n';
      expect(before).toContain(autoload);
      await writeFile(project, before.replace(autoload, autoload + 'RegistrationProbe="*res://registration_probe.gd"\n'));
      await writeFile(path.join(demo, "registration_probe.gd"), RELEASE_PROBE + "\n");
      const build: string = path.join(holder.project, "release");
      const binary: string = path.join(build, "demo.x86_64");
      await mkdir(build);
      await writeFile(
        path.join(demo, "export_presets.cfg"),
        [
          "[preset.0]",
          'name="Linux"',
          'platform="Linux"',
          "runnable=true",
          'export_filter="all_resources"',
          "",
          "[preset.0.options]",
          'binary_format/architecture="x86_64"',
          'custom_template/release="' + linuxReleaseTemplate + '"',
          "",
        ].join("\n"),
      );
      const imported: string = await runEngine(godot, ["--headless", "--path", demo, "--import"], holder.project);
      expect(imported).not.toMatch(/Parse Error|SCRIPT ERROR/);
      const exported: string = await runEngine(godot, ["--headless", "--path", demo, "--export-release", "Linux", binary], holder.project);
      expect(exported).not.toMatch(/Parse Error|SCRIPT ERROR/);
      await writeFile(path.join(build, "override.cfg"), "[cappy]\n\nallow_release_builds=true\n");

      const output: string = await runEngine(binary, ["--headless", "--quit-after", "5"], build);
      expect(output).toContain("CAPPY_REGISTRATION_PROBE_DEBUG=false");
      expect(output).not.toMatch(/Parse Error|SCRIPT ERROR/);
      expect(output).toContain("CAPPY_PARAMETER_SPEC_INVALID: scenario bad_object: parameter power must be an object");
      expect(output).toContain("CAPPY_PARAMETER_SPEC_INVALID: scenario bad_type: parameter power needs a valid type");
      expect(output).toContain("CAPPY_PARAMETER_SPEC_INVALID: scenario bad_key: parameter power has unknown key defualt");
      expect(output).toContain("CAPPY_PARAMETER_SPEC_INVALID: scenario bad_default: parameter power has an invalid default");
      expect(output).toContain("CAPPY_PARAMETER_SPEC_INVALID: scenario good_registration");

      await configure(
        holder,
        {},
        {
          game: { command: binary, cwd: build, args: ["--headless"] },
          adapter: { port: 0, expectedAdapter: "cappy-godot" },
        },
      );
      const listed: Awaited<ReturnType<typeof runCli>> = await runCli(holder, ["scenarios"]);
      expect(listed.code, JSON.stringify(listed.result["error"])).toBe(0);
      expect(listed.result["data"]["scenarios"]).toEqual([
        expect.objectContaining({ id: "good_registration", name: "Good registration" }),
        expect.objectContaining({ id: "orb_launch" }),
      ]);
    },
  );
});
