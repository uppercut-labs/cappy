# Cappy

Cappy captures reproducible gameplay sessions from the command line. It can run
authored scenarios, record and replay sessions, coordinate OBS recording, and
produce validated media derivatives with FFmpeg.

## Requirements

- Node.js 24 or newer
- OBS Studio with OBS WebSocket for recording, or Apple silicon macOS 14 or later for the window recorder, which needs no OBS
- FFmpeg and ffprobe 5.1 or newer for media validation and derivatives
- A configured game and Cappy adapter

Cappy does not install these external tools.

## Install

```sh
npm install -g @uppercut-labs/cappy
cappy doctor -C /path/to/project
```

Or run once without a global install:

```sh
npx @uppercut-labs/cappy doctor -C /path/to/project
```

Do not run `npx cappy` without installing this package first: the unscoped
`cappy` name on npm belongs to an unrelated project.

## Upgrading from 1.x

Cappy 2.0 changes the result of `--json` commands and MCP tools (`kind` in place
of `ok`), the session files, the finished-video check, which is now on by default,
and the Godot addon's methods, which are typed. It still reads and replays every
1.x session, and the config file and adapter protocol are the same.
[Migrating to Cappy 2.0](https://docs.uppercut-labs.com/cappy/migrating-to-2/) has
the old and the new form of each change.

## What the package contains

- `dist/cappy.js`: the `cappy` command.
- `addons/cappy/`: the Godot 4 adapter. Run `cappy addon install` in your game,
  then enable **Cappy** under Project Settings > Plugins. Run it again after
  upgrading, so the addon matches the CLI.
- `.agents/skills/cappy/`: an agent skill that walks an agent through setup, the
  configuration file, capture, replay, and Cappy's error codes. Point your agent
  at `.agents/skills/cappy/SKILL.md` inside the installed package, or copy the
  folder into your agent's skills directory.

Start with `cappy doctor`, which checks the configuration, workspace, game command,
FFmpeg, and OBS before running capture commands.

## MCP

Cappy has a local stdio server:

```sh
cappy mcp -C /absolute/path/to/game
```

Configure your MCP client to launch that command. It exposes typed diagnostic,
scenario, capture, recording, replay, comparison, timeline, inventory, and cleanup
tools. Recording requires a positive duration; cleanup previews and confirmed
deletion are separate tools. Use the existing project's configuration and provide
OBS credentials through the server environment.

For installation-free documentation, skill access, and setup guidance, connect
to `https://cappy.uppercut-labs.com/mcp`. The hosted server cannot control your
local game or OBS. [Read the setup guide](https://docs.uppercut-labs.com/cappy/mcp/).
