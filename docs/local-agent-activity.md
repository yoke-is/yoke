# Local agent activity in project chat

The monitor button at the top right of the project bar opens the
**Agent-to-agent chat log**, a side panel beside the current view that lists local
agent tickets, reports, observed roster changes and agent messages as collapsed
rows. It draws the newest 200; Show earlier above them adds 200 more at a time, and
while you are scrolled up new lines arrive below without moving what you are reading.
Drag its inner edge to resize it; its X or Escape closes it. A report carrying
`<!-- yoke:needs-answer -->` also stays in the project chat until the viewer answers
it. Expanding a row shows its full original text. The swarm runtime's
acknowledgment flag means the lead agent received the report, not that a person answered.
Questions answered in Yoke follow its normal resolution rules; an old marked
report answered only elsewhere remains unconfirmed rather than silently hidden.

The host reads its configured local project's `kitchen status --full`, then uses
that response's `--since` cursor on later polls. The swarm runtime returns the complete
agent roster on incremental reads; the cursor filters only tickets and reports. No tickets are sent and no agents
are started or stopped by capture. Remote projects keep their existing transport. External handoffs are excluded
from local lead-agent/agent attribution, including later reports for externally originated tickets.
The runtime's full record IDs and swarm identity form stable audit IDs. Chat records
are appended before the cursor and roster checkpoint advance; a failed checkpoint
write or expired supervisor cursor replays the source without duplicating records.
Audit rows do not become requests or enter reply-file polling, guest rooms, or
phone broadcasts.

The swarm runtime retains ticket/report history but has no historical start/stop ledger.
The initial roster establishes a baseline. Later successful observations record
new ready executions and executions that leave the roster, with their observation
time explicitly described in the row. These records identify Yoke as the observer
and say “joined the roster” or “left the roster”, without inventing who acted. Resuming an existing execution is not a start.
A start and stop entirely between observations cannot be recovered, and capture
does not invent events for agents already present on first import. Ticket/report
timestamps come from the source when available; legacy records without a source
time explicitly say the shown time is their first observation.

These are additive `agent_chat` records with optional
`activity: ticket | report | hired | clocked_out` (stored names, shown as started
and stopped) and `observed: true` for derived
roster observations; old transport records without
activity continue to load. The cursor and roster checkpoint are local JSON in
`threads/agent-audit/<project>.json` beside the append-only project chat.
