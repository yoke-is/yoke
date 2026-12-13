# Local agent activity in project chat

With **Show agent chats** checked, the project chat includes local cook tickets,
reports, and observed roster changes in the same collapsed stream as agent
messages. A report carrying `<!-- yoke:needs-answer -->` stays visible when the
checkbox is off. Expanding a row shows its full original text.

The host reads its configured local project's `kitchen status --full`, then uses
that response's `--since` cursor on later polls. No tickets are sent and no agents
are hired or stopped by capture. Remote projects keep their existing transport.
Kitchen's full record IDs and kitchen identity form stable audit IDs. Chat records
are appended before the cursor and roster checkpoint advance; a failed checkpoint
write or expired supervisor cursor replays the source without duplicating records.
Audit rows do not become requests or enter reply-file polling, guest rooms, or
phone broadcasts.

Kitchen retains ticket/report history but has no historical hire/clock-out ledger.
The initial roster establishes a baseline. Later successful observations record
new ready executions and executions that leave the roster, with their observation
time explicitly described in the row. Resuming an existing execution is not a hire.
A hire and clock-out entirely between observations cannot be recovered, and capture
does not invent events for agents already present on first import. Ticket/report
timestamps come from the source when available; legacy records without a source
time explicitly say the shown time is their first observation.

These are additive `agent_chat` records with optional
`activity: ticket | report | hired | clocked_out`; old transport records without
activity continue to load. The cursor and roster checkpoint are local JSON in
`threads/agent-audit/<project>.json` beside the append-only project chat.
