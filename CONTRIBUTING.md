# Contributing to Yoke

Thanks for your interest. Yoke is pre-release, so the codebase and the process are still taking shape.

- **Questions and ideas:** open an issue describing what you want to do or what you ran into.
- **Changes:** for anything beyond a small fix, open an issue first so we can agree on the approach. Then send a pull request against `main` with a clear description and tests where they apply.
- **AI agents:** don't launch the app (`target/debug/yoke`, `tauri dev`, `open Yoke.app`) on someone else's Mac. Each run puts a Yoke window over theirs. Check changes with `cargo test`, `npm test`, `dev/mock.html` in a headless browser, or CI. In Claude Code, `.claude/settings.json` enforces this with `scripts/no-app-window.sh`.
- **Conduct:** everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- **License:** by contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).

## Choosing a Beads task

Before claiming a task from `bd ready`, read its description and comments, then
check `bd list --status=in_progress`, active task comments, `git worktree list`,
and open pull requests for existing work and file ownership. A ready task can
still depend on an integration that has not landed. If another task owns a file
you need, record the dependency with `bd dep add` and choose independent work.

Check the task's assumptions against the current code before editing. For an
error-handling fix, trace the error from the backend to the UI and verify its
actual kind and message; a test that invents an error the backend cannot emit
does not demonstrate recovery in the app. Record mismatches in a task comment
with the file, line and observed behavior, and add any missing dependency.
