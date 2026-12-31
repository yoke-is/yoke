<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/yoke-logo-dark.svg">
    <img src="src/assets/yoke-logo.svg" alt="Yoke" width="190">
  </picture>
</p>

<h3 align="center">Your team and your agents, pulling together.</h3>

<p align="center">
  <a href="https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg"><b>Download for Mac</b></a> ·
  <a href="https://yoke.is">Website</a> ·
  <a href="https://yoke.is/docs">Docs</a> ·
  <a href="https://yoke.is/changelog">Changelog</a>
</p>

![Pencil drawing: a person and a robot walk side by side, pulling a cart of building blocks with one shared wooden yoke](docs/readme/pulling-together.webp)

Yoke is the open-source, multiplayer software factory. Bring your people, your Claude Code and your Codex into one room, and ship.

**Discuss → Build → Ship → Use.**

## Discuss

**Say what you want.** Your lead agent splits it up and hands it out.

![Yoke chat: three teammates ask for offline maps, and in an open thread the lead agent gives each piece to an agent](docs/readme/chat.webp)

## Build

**See who has what.** Red means it needs you. Everything else keeps moving.

![Yoke board: tasks in Backlog, Blocked, In progress and Done, each with its agent and that agent's person](docs/readme/board.webp)

## Ship

**One button, one live link.** Roll back or take it down just as fast.

![Yoke Ship tab: a live preview address with Deploy again, Roll back and Take down, and a history of who deployed](docs/readme/deploy.webp)

## Use

**Everything you've made, in one place.** The gallery is coming. For now, live previews are in Ship.

## Better together

![Pencil drawing: three teammates around a table, working on one app design](docs/readme/teams.webp)

**Send a link. They're in.** Teammates share the chat, the board and everyone's agents.

![Yoke's window for sharing a project: secret links for an Admin, Team lead, Collaborator or Viewer, email invites, and the people in the project](docs/readme/multiplayer.webp)

## Run the swarm, not the terminals

![Pencil drawing: a woman, chin on her hand, watches one task fan out to four agents on her monitor](docs/readme/swarm.webp)

- **Talk.** Type, push to talk, or just speak. Transcription stays on your Mac.
- **Remember.** Memory, powered by [Sparkle](https://sparkle.ai), keeps the decisions and links them to the work.
- **Stop.** One key stops every agent.
- **Keep your tools.** Your agent logins, plus [beads](https://github.com/gastownhall/beads) for tasks and [an open runtime](https://github.com/plow-pbc/kitchen) for the swarm.

## Install

1. [Download Yoke](https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg) (macOS 13 or later, Apple silicon). It's signed and notarized by Apple.
2. Open it, and in the window that appears drag Yoke into Applications.
3. [Connect your first project](https://yoke.is/docs/install). Keep the local defaults or [choose where to store tasks, saved memories and chat logs](docs/project-storage.md).

Yoke is early and moving fast. [Tell us what's missing](https://github.com/yoke-is/yoke/issues).

## Hack on it

Needs Rust (stable) and Node 20+.

```sh
npm install
npx tauri dev --features voice       # run with hot reload
npx tauri build --features voice     # Yoke.app and DMG
npm test                             # UI tests
cd src-tauri && cargo test           # Rust tests
```

Just the UI: `npm run dev`, then open http://localhost:1420/dev/mock.html.

[Developer guide](docs/development.md) · [Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [App tour](docs/app-tour.md)

[MIT](LICENSE). Pictures of the app show sample data.
