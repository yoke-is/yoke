# Project swarms

Adding a project prepares a swarm in that folder, on its selected Mac. A project cannot choose another project's swarm. The same folder on the same Mac is an idempotent add; the same folder on different Macs remains two projects.

At project load, older shared routing is separated automatically. The project ID, its lead's display name and its thread stay. Beads already in the project's folder stay there; work filed in another project's bead database is not moved because it cannot be safely attributed to this project. A folder without beads is initialized using the existing setup path.

Provisioning is serialized. Projects verified in this process remain usable during transient Mac failures; unverified routes fail closed until the Mac can be checked. Healthy projects remain usable during later checks. A project whose separation fails cannot route work back to its previous shared swarm; failures are visible and setup retries are limited to once per thirty seconds. Two entries for the same folder cannot have independent bead databases: consolidate the entries or use separate folders. Legacy remote entries with a saved swarm can recover its folder. A missing folder and swarm name require an explicit folder; unrelated running swarms are never adopted. Otherwise edit the project and provide its folder; failed or missing-folder projects expose a folder field for recovery. Missing or conflicting folders must be resolved before migration can finish.

The migration command is refused while stopped and never runs for someone invited to the project. Routine status refreshes only read metadata. Existing setup prerequisites still apply: a remote Mac needs its tools, sign-in and first-run setup ready. Remote swarm startup uses the selected Mac’s logged-in desktop session, as Resume does. Remote setup does not modify its global Claude configuration.

The old sharing offer is removed. Automatic separation is logged with Undo, which moves the project back to the swarm it shared; the new swarm keeps running. A project moved back keeps sharing on later launches, and neither it nor the swarm's owner is blocked or separated again. Its chat says which project's swarm it shares, with a Give it its own swarm button that separates it again, logged with its own Undo. Adding a project still has Undo, which removes the project entry without stopping its swarm or deleting its folder.

Stop retains prior swarm references from routing repair history for projects that still exist, so changing a folder does not hide its previous swarm.

## Swarms that share a tracker

Agents take their next task with a command Yoke puts in their messages. It claims the task under the agent's name and runs `bd` in the agent's current folder. When swarms on several Macs share one tracker, or a swarm's folder holds no tracker, set them on the Mac the agents run on, in the plain file `~/.yoke/claims/SWARM`, named after the swarm. The first line goes before the agent's name. The second is the full path of the folder that holds the tracker. The third is this Mac's name in `mac:` labels, and the fourth is the GitHub repository a bare pull request number such as `#12` is in:

```
imac-
/Users/me/projects
imac
acme/app
```

An agent called `wren` in that swarm then claims as `imac-wren`. With the third line set, it passes over a task whose `mac:` labels, or those of a bead above it, name only other Macs (`mac:mini`); without it those labels change nothing. Without the fourth, the repository is the GitHub origin of the agent's current folder.

The command also passes over a task whose title or description says to wait for a pull request that is still open, such as "Start once PR #12 has merged", and says which one. It asks GitHub through the Mac's own `gh`. When GitHub can't be read, it says so and passes over every task that says to wait for a pull request. A Mac without `gh`, and a bare number with no repository to look it up in, hold no task back.

Leave a line empty to keep that part as it is. The next claim reads the file, so nothing needs a restart. If the file can't be read or the folder can't be opened, no task is claimed. The scheduled checks that look for ready work don't use the first, second or fourth line, and count a task that waits for a pull request as ready. The daily clearing of build output reads the tracker named there too, and a mistyped path stops it for every project on that Mac: see [What goes](build-cleanup.md#what-goes).

## Concierge

A person's chat in a project goes to its project lead, the Concierge, whose row in the Agents panel is labelled concierge. The Owner can rename it from that row. A Front desk agent chosen in an earlier version still takes chat that names no agent first; the Agents panel says so, and Send them to the Concierge sends it to the lead again. Reports, work-order sweeps and lead timers keep their operations route.
