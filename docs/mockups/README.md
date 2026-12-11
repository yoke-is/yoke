# Yoke v1 mockups

Static HTML and CSS for the main window of the Yoke Mac app, each rendered to a 1440×900 PNG. Chunks 2–4 build to the **chosen** direction, A. Open any `.html` file in a browser; `base.css` holds the shared brand tokens and window chrome.

Every direction shows the same morning: you ask AD (the yoke kitchen's sous, your chief of staff) about the overnight voice work, check with AP on the Pool House iMac, ask Grok via Plow, and are part-way through dictating a new request in Speak mode with Auto-send on.

## A. Quiet desk (chosen)

Light window, a native source-list sidebar of projects, one centred conversation, and a narrow right panel of the agents in the project. Chat and Board are a segmented control in the toolbar. The listening bar is a row of thin level ticks resting on the composer: grey for older frames, amber while speech is detected.

| View | HTML | PNG |
|------|------|-----|
| Chat with voice composer and listening bar | [a-chat.html](a-chat.html) | [a-chat.png](a-chat.png) |
| Board, filtered to one epic, with a task's read-only details | [a-board.html](a-board.html) | [a-board.png](a-board.png) |
| New project: empty thread, no beads yet | [a-empty.html](a-empty.html) | [a-empty.png](a-empty.png) |
| Remote project can't be reached | [a-unreachable.html](a-unreachable.html) | [a-unreachable.png](a-unreachable.png) |

**Why this one.** The v1 test is a morning of real conversations with AD and AP, so the conversation gets the middle of the window and nothing competes with it. That follows the first design principle, protect human attention: one thread, one thing to answer, the board a click away rather than always moving at the edge of your eye. It is also the closest to yoke.is (ink on white, amber only for what is live right now: an agent working, a task in progress, the mic hearing you) and the most Mac-like, since it uses the sidebar, toolbar and segmented control people already know from Mail and Notes. B's side-by-side layout is what the spec asks for when the window is wide, so A should adopt it at widths above about 1600 px. B's rake-shaped listening bar is worth trying in A once real mic levels exist.

## B. Night shift

The ink of the app icon as the whole window. Chat and board side by side, agents' status as dots in the toolbar, and the listening bar drawn as the logo's rake: five strands converge into the amber bar, whose length is the mic level.

| HTML | PNG |
|------|-----|
| [b-night-shift.html](b-night-shift.html) | [b-night-shift.png](b-night-shift.png) |

Not chosen: a dark window reads as a monitoring console, and the always-visible board pulls the eye away from the conversation.

## C. Floor

The board is the room and the conversation is a column beside it. Epics run as a strip across the top, each a row of segments (done, working, blocked, open). The listening bar is a hairline on the composer's top edge that fills with level.

| HTML | PNG |
|------|-----|
| [c-floor.html](c-floor.html) | [c-floor.png](c-floor.png) |

Not chosen: it makes Yoke a task dashboard with a chat attached, the opposite of the spec's "no dashboards of everything". The epic strip is a good idea for the board view's filter row.

## Rendering the PNGs

With Google Chrome installed:

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
  --force-device-scale-factor=1 --window-size=1440,900 --virtual-time-budget=1500 \
  --screenshot=a-chat.png "file://$PWD/a-chat.html"
```
