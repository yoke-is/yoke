(
  set -eu
  outbox="$HOME/.yoke/outbox/PROJECT_ID"
  mkdir -p "$outbox"
  request=$(mktemp "$outbox/agent.tmp.XXXXXXXX")
  cat > "$request" <<'YOKE_AGENT_JSON'
<!-- yoke:agent-chat -->
{"from":"YOUR_ROSTER_NAME","text":"@AP your request"}
YOKE_AGENT_JSON
  mv -f "$request" "$request.md"
)
