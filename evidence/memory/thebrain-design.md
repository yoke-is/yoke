# A focused Memory map, with history below

Design review · 13 December 2026 · **Prototype only; approve before the product build.**

## What TheBrain establishes

A **thought** is a named unit that can hold content or organize other thoughts. The **plex** shows the active thought and its neighborhood. Parents sit above, children below, jumps beside it; siblings share a parent. Parent/child is normally used for broader/narrower context, while a jump connects peers without containment. One thought can have several parents without duplicating its content. Selecting another thought makes it the center and changes which relationships surround it. These are graph relationships, not a single folder tree. [TheBrain relationship guide](https://help.thebrain.com/androidphone/thoughtrelationships.html)

Refocusing is navigation, not editing the graph. The same navigation works from mapped links beside notes; search, pins and a recently visited list provide other routes back. [TheBrain navigation guide](https://www.thebrain.com/blog/navigating-beyond-the-plex)

TheBrain 15 retains the plex and alternative views. Its July 2026 release notes describe the events timeline as a separate, zoomable strip **below the plex**, with calendar navigation and rescheduling. That is an events/calendar surface, not evidence that chronology defines graph links. Yoke's **vertical memory history** is our proposed adaptation, rather than a copy of that calendar. [Version 15](https://www.thebrain.com/products/thebrain/thebrain15), [15.0.578 release notes](https://forums.thebrain.com/post/thebrain-15-0-578-13868263)

## Proposed Yoke interaction

Keep the existing Memory tab and app chrome. Above the history, center one memory, decision, action, task, epic or source message. Show its **recorded task context above**, **source chat to the left**, and **other items sharing that task or message to the right**. Clicking any node refocuses the neighborhood; Back retraces visits. Unlike a whole-project hairball, the map explains the currently selected thought. The selected card carries its complete text, attribution and a memory pill.

Use solid lines for task references and epic membership; dashed lines for source-message provenance. Existing `Item.beads`, `Item.message`, saved `said` metadata and bead `parent` fields support these relationships. Shared-context neighbors are derived, not assertions that one memory caused, superseded or contains another. For the build, propose explicit parent/child/jump links between stable memory IDs, with multiple parents and attribution per link. Creating or changing a link is a user action; the preview does not fabricate or persist those edges. Do not infer that relation from matching words or nearby dates.

Below the map, use a **vertical, newest-first timeline**, with author/via attribution, Saved versus Found origin, and memory/task/epic/chat pills on each row. Refocusing highlights and scrolls to the matching history row. All history remains available; only the explicit “In this context” filter narrows it. An unlinked memory still belongs in history. In the product build, pills should open the corresponding real Memory, Board or Chat record without losing navigation history.

## Review artifact and boundary

Open `/dev/mock.html?hooli=1&memory-prototype=1&update=none`. The preview reuses `dev/memoryFixture.ts` through the existing `memoryItems`/`savedItems` transformations: Hooli's moments, saved memories, task references, authors and timestamps. Start at the saved crawl-rate cap, refocus on `task-44`, try a source chat, then Back; compare All history with In this context. The proposed `mem-…` labels are display-only; no stored keys are renamed.

The screenshot is [thebrain-prototype.png](thebrain-prototype.png). All prototype behavior lives in `dev/`; no production Memory code, persistence, Sparkle requests, defaults or key provisioning changes are included. Preview pills refocus locally; cross-tab routing is a later build deliverable. **Approval requested:** does the neighborhood map above the vertical history match DROdio's intended Memory experience? Approve this layout and relation vocabulary before implementation.
