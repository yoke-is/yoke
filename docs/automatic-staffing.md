# Automatic staffing

In Settings → Automatic staffing, turn on **Add agents for ready work and retire idle agents Yoke added**. It is off on existing and new installs until you choose it. Your Autonomy setting must allow medium-risk actions. Global Stop pauses it, and guests never run it.

Yoke samples configured Macs once a minute through their existing connections. It counts **all agents in all running swarms on that Mac**, including swarms outside the project list, before adding anyone. Each Mac's budget is:

```
max(1, min(floor((RAM GiB - 8) / 4), logical cores))
```

A Mac needs at least 35% idle CPU and 20% memory headroom before another agent is added. An unreachable Mac, incomplete metrics, or an unreadable running swarm is skipped. Projects sharing a swarm are counted but not staffed: separate them first so each agent has one work queue. No swarm is opened or closed by staffing.

Only open, unassigned tasks without an open blocker count as ready. Epics, deferred tasks, retro lessons and tasks labeled `needs-you` do not. An existing idle worker covers one ready task before Yoke adds another. The largest unmet queue on an eligible Mac goes first. GitHub and runtime readiness checks are cached for five minutes to avoid polling each provider every minute; a hire checks GitHub and its runtime again before starting. Codex and Claude alternate according to their current counts on that Mac, using its signed-in runtime accounts and default models. An unavailable or signed-out runtime is skipped; if only one is ready, Yoke uses it. Saved alternative accounts are not selected by this feature. A GitHub checkout also needs that Mac's GitHub sign-in; plain folders do not.

Yoke makes at most one staffing change per pass, then waits five minutes before another change on that Mac. A new agent receives the project's normal instructions and a ticket to claim ready tasks, implement them and verify them. When more work arrives, Yoke tickets one of its own idle agents before adding another; this also waits for CPU headroom and the host cooldown. Names come from Yoke's shared name pool and avoid current names, saved aliases and project handles.

An agent Yoke added may retire after ten observed idle minutes if no task is ready, the Mac is over budget, or idle CPU is below 15%. A missed observation resets that timer. It must have no active ticket, no queued work, no blocked or paused reason, and the same ownership record. Busy agents, kept agents, other people's agents, agents you added, the Concierge and reviewers are left alone. The separate idle-retirement timer does not run or show its countdown for agents currently managed by staffing. A fresh status check before retirement refuses an agent that has picked up work.

Turning staffing off stops new picks; a runtime command already in flight can finish. Off and Keep remain available while the command runs, and its result does not turn staffing back on. The latest confirmed change appears in Settings. **Undo last staffing change** first turns automatic staffing off. Undoing an addition retires the agent only if it is still idle and unchanged. Undoing a retirement starts a new agent under the same name and runtime; it does not restore the retired conversation. A deleted or moved project, a name already reused, missing sign-in, Stop or a stricter Autonomy setting may prevent Undo.

Plain files in Yoke's app support folder record the preference and agents it added (`autoscaler.json`) and every attempted and confirmed change (`autoscaler-actions.jsonl`). A known refusal, such as an agent picking up work during a check, clears the attempt and is checked again later. A confirmed hire remains in the log and managed list even if its assignment or a local record needs a follow-up check. If a command's outcome cannot be confirmed, staffing stops rather than retrying. Check the swarm, then switch automatic staffing off and on to acknowledge the uncertain outcome. Nothing is described as added or retired until the runtime call succeeds.
