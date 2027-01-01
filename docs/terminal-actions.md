# What goes into a terminal, and whether it runs

Yoke touches two kinds of terminal:

- **The person's own terminal**: the drawer under the chat (`src/components/terminalDrawer.ts`), a
  shell on this Mac that Yoke opens with `terminal_open` and writes to with `terminal_write`.
- **An agent's terminal**: the agent's session inside its swarm, on this Mac or over ssh. Yoke reaches
  it only through the `kitchen` CLI (`type`, `press`, `ticket`, `peek`, `attach`).

Each action that puts text into one of them is one of two things:

- **Paste-only**: the text lands at the prompt and nothing presses Return. The person reads it and
  runs it, or doesn't.
- **Runs**: Yoke sends Return (or a key) itself. This is allowed only where the text is built by
  Yoke's core or the click itself is the confirmation, and only where it can't land on the wrong
  screen.

## The person's terminal (the drawer)

| Action | Where | Text comes from | Behaviour |
|---|---|---|---|
| Run in terminal (the button after a shell code block in chat) | `runButton` → `runInTerminal` | the code block, written by an agent or a person | **Paste-only.** Goes into the project's plain shell tab (never into an agent's tab), as a paste: bracketed when the shell supports it. The note says "Pasted. Press Return to run it." |
| Open an agent's terminal (live view's terminal button) | `liveView.ts` `popOut` → `attachInTerminal` | `agent_attach_command`, built by the core: `kitchen attach --kitchen NAME -- COOK`, every word quoted, wrapped in `ssh -t` for a remote swarm | **Runs.** Gets a new tab named after the agent; the line plus `\r` goes in through `terminal_write`. That tab is marked `attach` and no later paste goes into it, since it now shows the agent and its input box would take a paste as a message. |
| Keys the person types in the drawer | `term.onData` → `terminal_write` | the person | Their own keystrokes, unchanged. |

Neither button shows in a project this Mac joined: the drawer is only for the projects it hosts (`isGuestIn`).

Both go through `pasteFor` (`src/terminalLogic.ts`), which strips control and format characters
and, when the shell hasn't turned on bracketed paste, refuses a block with several lines or a tab:
the shell would run or complete it before the person pressed Return. The attach line is also
refused if it is empty or has a control character.

## An agent's terminal (through the swarm runtime)

| Action | Command | Behaviour |
|---|---|---|
| Type a line (live view's box) | `agent_type` → `agents::type_line` | **Runs.** `kitchen type` one line (no line breaks, length-capped), then `kitchen press Enter`. Both only while the expected text is on screen (`--expect`). No retry, so a line is never typed twice. |
| Press Enter (after a typed line's Enter failed) | `agent_press` → `agents::press_enter` | **Runs.** Presses Enter only while the typed line's tail is on screen. |
| Answer a numbered prompt (Mac, or the phone's `answer`) | `agent_answer` → `agents::answer_click` → `answer_prompt`; `control.rs` for the phone | **Runs.** Reads the screen again, presses the option's number only if the same prompt is still up and its anchor line is on screen. Where the menu says "enter confirm" (Codex's hooks menu), Return follows only while the chosen option is the highlighted one, and the answer counts once the prompt has left the screen. The person's click is the confirmation. |
| Send a chat message | `chat_send` → `kitchen ticket` on the Owner’s Mac (an invited person's goes to the Owner through the room) | Not a terminal write from Yoke: the swarm runtime queues a ticket and delivers it. |

The phone can't type or press keys of its own (`control.rs` refuses `type` and `press`), and people
invited to a room can't send `agent_type` either.

`agent_type`, `agent_press`, `agent_answer` and `chat_send` are refused while everything is stopped
(`stop.rs` `REFUSED`). `agent_attach_command` and the drawer's `terminal_*` commands stay allowed:
they only show a session, and what the person types there is their own.

## Known gaps in the Rust core

- `agent_attach_command` (`src-tauri/src/lib.rs`) and `agents::attach_command`
  (`src-tauri/src/agents.rs`) still say in their doc comments that the live view *pastes* the
  line. The UI now runs it, as described above.
- `agents::answer_prompt` writes a `report::record` line for each answer, but `agents::type_line`
  and `agents::press_enter` don't. Check whether a typed line is logged somewhere else before
  adding one.
