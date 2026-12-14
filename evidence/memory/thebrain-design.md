# TheBrain research against the merged Memory map

13 December 2026 · Research/reference only · Main reference **cc962795**; the map merged in #333 (**fc10a0dc**) and became the animated thought map in #360 (**0c40220b**). The accepted design in closed draft #307 is historical, not a second implementation plan.

## What to carry forward

TheBrain’s **thought** is a named content or organizing unit. Its **plex** centers the active thought and shows relationships relative to that focus: broader parents above, narrower children below, peer-like jumps to the left, and siblings sharing a parent to the right. Multiple parents reuse one thought rather than duplicate its content. Selecting a neighbor changes the center and the visible neighborhood. These are authored graph relationships, not a single folder hierarchy. [Official relationship guide](https://help.thebrain.com/androidphone/thoughtrelationships.html)

Navigation and authorship are distinct. TheBrain’s mapped links also refocus the plex; its past-thought list, pins and search offer other routes through the same information. Yoke should preserve that continuity without treating navigation as a relationship edit. [Official navigation guide](https://www.thebrain.com/blog/navigating-beyond-the-plex)

The current TheBrain 15 page also advertises AI-created content and suggested links. That is an existing vendor capability, not a reason to build another AI graph generator in Yoke. This research adopts the navigation pattern, not proprietary code or an AI integration. [Current product page](https://www.thebrain.com/products/thebrain/thebrain15)

## Yoke’s current reference, not a replacement

Current `src/memoryMapLogic.ts` defines a project overview with **Rules, Decisions, Preferences, People, Work in flight and Memories**. Recorded task ancestry/references, exact source-chat references and attribution supply edges. Grouping by wording is explicitly a browsing hint, not a new semantic fact. `src/components/memoryMap.ts` supplies project/group/item focus, Back, bounded neighborhoods and pages; `src/components/memoryView.ts` retains the vertical timeline with explicit **All history / In this context** scope and destination routing.

Keep that overview as the entry point. Refocus on a category, then a memory or its recorded context; Back should retrace exploration. A memory pill opens the memory, a task/epic pill opens Board, and a source-message pill opens the corresponding Chat record. Timeline scope must remain explicit: a focused map must not silently hide unrelated history.

TheBrain’s parent/child/jump vocabulary is useful for explaining its product, but Yoke’s recorded-context edges must not be relabeled as authored semantic links. A shared task does not prove causality, containment or supersession. Arbitrary memory-to-memory link editing remains outside this research ticket. Yoke’s vertical history is its own presentation choice, not a claim about TheBrain’s calendar.

## Reference mock and decision

[Open the reference mock](merged-reference-mock.html). It annotates a screenshot of the shipped map ([merged-memory-map.png](merged-memory-map.png), dev mock with the Hooli fixture) with the TheBrain idea each part already covers. It is not another map implementation. Preserve the compact grouped thoughts, labeled curves, focus pane and readable provenance.

**Decision:** keep the accepted, merged map as the baseline. Evaluate future changes by whether a person can identify why two records are connected, refocus without losing their place, and reach the original task/chat evidence. No app code, persistence, provider defaults or provisioning changes are proposed here. The old #307 line “approve before the product build” is stale: the decision comment accepts the research and #333 already shipped the map.
