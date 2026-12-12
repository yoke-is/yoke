@AGENTS.md

## Claude Code only
- Use plan mode for anything touching more than one module.
- `.claude/settings.json` holds the rules that must always hold: the no-app-window hook, permissions, and a `cargo check` before you stop when the branch changed Rust code. The deny list is best-effort text matching, not a sandbox: the AGENTS.md rule that irreversible steps ask still holds for every spelling. Don't work around a refusal; report it.

## Compact instructions
When compacting, keep: the current bd issue ID and its acceptance criteria, the approved plan, failing test output, the list of changed files, and any decision a person made this session in their own words. Drop exploratory file reads.
