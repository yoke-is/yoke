# Remote permission recovery

When a message is sent to an agent in an existing remote project, Yoke reads that agent's screen through its configured SSH bridge. A recognized permission request is declined with a guarded Escape. Yoke rereads the screen and delivers the message only after the prompt clears. It never sends an approval key, chooses a numbered option, or remembers permission.

The supported request asks “Do you want to proceed?” or “Would you like to run the following command?” and has an explicit Claude/Codex refusal option naming Escape. Unknown choices, changed prompts, unreadable screens and prompts that remain after Escape prevent delivery. These cases require review in Yoke. Local agents and messages from room guests do not trigger automatic recovery.

The initiating project's agent stream records detection, the Escape keypress, the cleared prompt and successful ticket delivery. The log describes only what Yoke did; another person may act on the remote concurrently. Screen contents and the command asking permission are not copied into recovery activity. Activity persists in the existing plain JSONL thread and survives a restart. Routine lines go to the Agent-to-agent chat log, with a summary row in the project chat; unresolved choices carry the existing needs-answer marker. Successful ticket delivery means queued for that agent, not that the agent completed the request.

Recovery checks the persisted global Stop before reading and pressing, during bounded verification, and before delivery. Escape cannot restore an earlier permission question; the agent can request permission again if needed. Human messages retain their existing Cancel action. Agent request cancellation and deliberate resend are tracked separately.

## Verification

`dev/mock.html?remote-recovery` previews a fake worker and explicitly states that no Mac was contacted. Backend regressions replace both SSH and kitchen with temporary executables. No real worker Mac is part of the test.

A recovery failure before dispatch is recorded as definitely not delivered. Agent requests receive a terminal Yoke result and are not polled as unanswered or resent automatically. Stop adds no recovery attention row; repeated host recovery failures share one attention row for one minute, ending early after observed prompt clearance or a successful project delivery. Recovery locks are per remote host, swarm and agent; unrelated agents can still receive messages.
