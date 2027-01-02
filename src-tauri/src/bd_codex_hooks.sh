# What `bd init` writes in .codex/hooks.json: four reminders, each `bd codex-hook`. Codex stops every
# agent started in the folder to ask whether they may run, until a person answers. Agents have the
# same guidance from AGENTS.md without them.
bd_codex_hooks='{
  "hooks": {
    "PostCompact": [
      {
        "hooks": [
          {
            "command": "bd codex-hook PostCompact",
            "statusMessage": "Scheduling Beads context refresh",
            "type": "command"
          }
        ],
        "matcher": "manual|auto"
      }
    ],
    "PreCompact": [
      {
        "hooks": [
          {
            "command": "bd codex-hook PreCompact",
            "statusMessage": "Checking Beads context",
            "type": "command"
          }
        ],
        "matcher": "manual|auto"
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "command": "bd codex-hook SessionStart",
            "statusMessage": "Loading Beads context",
            "type": "command"
          }
        ],
        "matcher": "startup|resume|clear"
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "command": "bd codex-hook UserPromptSubmit",
            "statusMessage": "Refreshing Beads context",
            "type": "command"
          }
        ]
      }
    ]
  }
}'
# Remove .codex/hooks.json from this folder when it is bd's and nothing else. One with any other
# hook or wording stays, as does one behind a link, or in the home folder, whose .codex is every
# project's. Prints `removed` when it did.
drop_bd_codex_hooks() {
  [ -f .codex/hooks.json ] && [ ! -L .codex ] && [ ! -L .codex/hooks.json ] && ! [ . -ef "$HOME" ] || return 0
  printf '%s\n' "$bd_codex_hooks" | cmp -s - .codex/hooks.json || return 0
  rm -f .codex/hooks.json && echo removed
}
# Put back what drop_bd_codex_hooks removed. Prints `changed`, and writes nothing, when another file
# is there now.
restore_bd_codex_hooks() {
  if [ -e .codex/hooks.json ] || [ -L .codex/hooks.json ]; then
    printf '%s\n' "$bd_codex_hooks" | cmp -s - .codex/hooks.json || echo changed
    return 0
  fi
  mkdir -p .codex && printf '%s\n' "$bd_codex_hooks" > .codex/hooks.json
}
