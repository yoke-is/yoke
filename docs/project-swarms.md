# Project swarms

Adding a project prepares a swarm in that folder, on its selected Mac. A project cannot choose another project's swarm. The same folder on the same Mac is an idempotent add; the same folder on different Macs remains two projects.

At project load, older shared routing is separated automatically. The project ID, its lead's display name and its thread stay. Beads already in the project's folder stay there; work filed in another project's bead database is not moved because it cannot be safely attributed to this project. A folder without beads is initialized using the existing setup path.

Provisioning is serialized. Projects verified in this process remain usable during transient host failures; unverified routes fail closed until the host can be checked. Healthy projects remain usable during later checks. A project whose separation fails cannot route work back to its previous shared swarm; failures are visible and setup retries are limited to once per thirty seconds. Two entries for the same folder cannot have independent bead databases: consolidate the entries or use separate folders. Legacy remote entries with a saved swarm can recover its folder. A missing folder and swarm name require an explicit folder; unrelated running swarms are never adopted. Otherwise edit the project and provide its folder; failed or missing-folder projects expose a folder field for recovery. Missing or conflicting folders must be resolved before migration can finish.

The migration command is refused while stopped and never runs for someone invited to the project. Routine status refreshes only read metadata. Existing setup prerequisites still apply: a remote Mac needs its tools, sign-in and first-run setup ready. Remote swarm startup uses the selected Mac’s logged-in desktop session, as Resume does. Remote setup does not modify its global Claude configuration.

The old sharing offer is removed. Automatic separation is logged with Undo, which moves the project back to the swarm it shared; the new swarm keeps running. A project moved back keeps sharing on later launches, and neither it nor the swarm's owner is blocked or separated again. Its chat says which project's swarm it shares, with a Give it its own swarm button that separates it again, logged with its own Undo. Adding a project still has Undo, which removes the project entry without stopping its swarm or deleting its folder.

Stop retains prior swarm references from routing repair history for projects that still exist, so changing a folder does not hide its previous swarm.

## Front desk

In a project’s Agents panel, choose an existing, dedicated agent under Front desk. Use Keep on that agent to keep it available while idle. New chat messages to its Concierge go to that agent. It answers quick questions and can hand work to a helper in the same project. Yoke shows who is queued for the request after the swarm confirms the handoff. The helper's final answer appears under the original message with the helper's name. The Front desk's receipt stays with it.

Reports, reply checks, work-order sweeps and lead timers keep their operations route. Choose Project lead in the picker to send default chat there again. An unavailable front desk is reported in chat so the owner can choose another agent or restore the lead route.
