![The Cocos Workbench: a game preview, a build pipeline and the tool switch](DETAIL.svg)

Cocos Workbench drives Cocos Creator 4 projects from inside DeepSeek Harness: one sentence from you becomes a scaffolded project, a built game and a preview you can play in.

## What it does

- **Build and run** from the right sidebar: pick a project, press Run. The panel builds, serves the output and shows it inside a phone shell you can touch.
- **Live preview**: editing an asset rebuilds and reloads the game automatically.
- **Open on your phone**: LAN mode shows a QR code; scan it to play on a real device.
- **AI tools**: `cocos_doctor`, `cocos_create`, the scene tools, `cocos_build`, `cocos_preview`, `cocos_game`, the MCP bridge and the environment tools. They are switched off until you turn them on for a workspace.

## How to use it

1. Install a Cocos CLI checkout and an engine, or ask the agent to install them (the panel has an install prompt you can paste into the conversation).
2. Open the **Cocos** tab in the right sidebar and switch the tools on for this workspace.
3. Pick a project and press Run, or start from scratch with `cocos_create`.

## Limits

- Cocos Creator 4.x only. The Cocos native modules need the Node 24 runtime that ships with DSH.
- The first engine start takes 30–40 seconds; a web-mobile build takes minutes. Builds run in the background and report back when they finish.
- `cocos_game` plays inside the workbench shell, so keep the tab visible while the agent is testing.
