# Contributing to Yoke

Thanks for your interest. Yoke is pre-release, so the codebase and the process are still taking shape.

- **Questions and ideas:** open an issue describing what you want to do or what you ran into.
- **Changes:** for anything beyond a small fix, open an issue first so we can agree on the approach. Then send a pull request against `main` with a clear description and tests where they apply.
- **AI agents:** don't launch the app (`target/debug/yoke`, `tauri dev`, `open Yoke.app`) on someone else's Mac. Each run puts a Yoke window over theirs. Check changes with `cargo test`, `npm test`, `dev/mock.html` in a headless browser, or CI. In Claude Code, `.claude/settings.json` enforces this with `scripts/no-app-window.sh`.
- **Conduct:** everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- **License:** by contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
