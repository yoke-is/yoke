# Local agent activity in project chat

The monitor icon to the right of the **Agents in** heading opens the
**Agent-to-agent chat log**, a side panel beside the current view that lists local
agent tickets, reports, observed roster changes and agent messages like a log file:
one line each, newest at the top. So does the project's row under **Agent
conversations** in the sidebar. A remote agent's project keeps its own log, and once
its agents have talked an icon for it sits to the right of the **Remote** heading.

A pill in a line opens what it names: a pull request on GitHub, a task beside the chat
(closing the task brings the log back) or an agent's live screen. Pressing the rest of
the line shows its full original text. The log draws the newest 200 lines; Show earlier
under them adds 200 more at a time, and once you scroll down new lines arrive above
without moving what you are reading. Drag its inner edge to resize it; its X or Escape
closes it. A report carrying
`<!-- yoke:needs-answer -->` also stays in the project chat until the viewer answers
it, or until its agent marks it settled with `<!-- yoke:resolved msg-<id> -->`. The swarm runtime's acknowledgment flag means the lead agent received the report, not that a person answered.
Questions answered in Yoke follow its normal resolution rules; an old marked
report answered only elsewhere remains unconfirmed until its agent marks it, rather than silently hidden.

The Owner reads its configured project's `kitchen status --full`, then uses
that response's `--since` cursor on later polls. The swarm runtime returns the complete
agent roster on incremental reads; the cursor filters only tickets and reports. No tickets are sent and no agents
are started or stopped by capture. Every project is also read about every 30 seconds while
Yoke is open and not stopped (five minutes after a failed read), so the log fills when nobody has a message waiting. A project on another Mac is read the same way, with
`kitchen status --full` over the existing SSH connection, at most once every 30 seconds
while Yoke is open and never while everything is stopped (Stop also ends a read in flight); after a failed read (the
Mac is asleep or out of reach, or its swarm runtime is too old for full status) Yoke leaves
it alone for five minutes, and a failure other than reaching the Mac shows as one line in the project's chat until a read works. External handoffs are excluded
from local lead-agent/agent attribution, including later reports for externally originated tickets.
The runtime's full record IDs and swarm identity form stable audit IDs. Chat records
are appended before the cursor and roster checkpoint advance; a failed checkpoint
write or expired supervisor cursor replays the source without duplicating records.
Audit rows do not become requests or enter reply-file polling, the rooms you share with invited people, or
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
