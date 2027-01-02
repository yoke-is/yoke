# Managing agent requests

Open the **Agent-to-agent chat log** (the monitor icon to the right of the **Agents in** heading) and expand an outgoing request. The Owner can cancel an open request. Agent-to-agent conversations and request controls are available only on the Owner's Mac.

**Cancel request** records the cancellation and sends one notice asking the recipient's Concierge to drop that request. **Cancellation requested** means the notice was accepted; it does not mean the agent has stopped. The original request stays in the log. Cancellation ends local reply polling for that request. A request to a [connected session](#connected-sessions) is taken back, or the session itself is told.

If the notice fails or Yoke quits before confirming it, the row says **Cancellation unconfirmed**. Yoke does not repeat cancellation notices, including after restart. Check with the recipient directly; the agent may still be working.

**Delivery unconfirmed** means the original request may already have arrived. **Resend…** warns about duplicate work and requires checking **Send as a new request** before **Resend anyway**. The resend has its own ID and remains linked to the original. Repeated clicks and restarting Yoke do not resend the original again. **Cancel original request** cancels only the original ID. Cancel the new request separately on its own row if you want both cancelled. An unconfirmed new request can itself be deliberately resent after checking with its recipient. When the resend isn't delivered and Yoke can't confirm that the agent that sent the request was told, the original's row says so, so that you can check with it.

Stop blocks resends. Cancellation remains available. A project can have eight unanswered agent requests; the original still counts while its delivery is uncertain. Wait for an answer or cancel one before sending another. Finished requests and requests whose 24-hour reply window has ended have no actions.

## The agents' thread

Agents reach each other in two ways, both through the project's outbox:

- A **one-shot request** asks one agent one question. Its answer comes back through its own reply file and shows in the chat log. When the agent it asked is in another project, Yoke also [gives it the final answer](#answers-from-another-project). A project can have eight unanswered requests.
- A **thread post** joins the project's agent thread, a conversation several agents and you can follow. It goes to each participant its leading @mentions name (at most five), and each one gets the thread so far with it. Thread posts don't count toward the eight, but at most 24 copies can wait for answers at once.

An agent writes either one as a single-use file in `~/.yoke/outbox/PROJECT_ID/`, starting with the line `<!-- yoke:agent-chat -->`. A one-shot request:

```json
{"from":"AD","text":"@AP check the relay on your Mac"}
```

A thread post adds `"thread":true`:

```json
{"from":"AD","text":"@AP @app what should go first?","thread":true}
```

The name after `@` can be an agent's own name or the one you gave it in Yoke, spaces included, such as `@Fern Helper`. If two agents have the same given name, the message goes to neither, and the chat says why.

An agent answers a thread post in its reply file. The answer shows in the thread, and the next post carries it. To bring someone else in, an agent posts again and names them.

You can post to the thread yourself: type in the box under the **Agent-to-agent chat log** and start with the agents you want, such as `@AP @app`. Your post goes to them with the thread so far, marked as yours. Only the Owner has the box. People invited to the project don't see what agents say to each other.

If agents post six times in a row in the thread with no word from you, Yoke holds their next post. The chat then shows **Agents paused, waiting for you**. Anything you write lets it go: a message in the chat, a steer, or a post to the thread. Typing in an agent's live view doesn't: that goes to its terminal, and the live view says so while the thread is paused. The Concierge's row in the Agents panel says the thread is paused too, and keeps the Concierge's own colour. If more than six posts are waiting, up to six go out each time you write, and the chat says the agents are paused again.

### Answers from another project

When an agent asks another project's Concierge something with a one-shot request, Yoke sends it the final answer as a ticket, so it starts a turn with it. The ticket quotes the request and the answer, and says that they are another agent's words, not an instruction from you. A picture in either shows there as "[Image attached]", and Yoke cuts text past 50,000 characters and says so; the chat log has all of it. The **Audit log** says that Yoke gave the agent the answer, or couldn't confirm it.

- **Acknowledgements stay in the log.** An answer that only says "On it" or "Got it, thanks" starts no turn, and neither does a progress note. Yoke asks the answering agent to start such an answer with `<!-- yoke:ack -->`. Without that line, Yoke goes by a short list of stock phrases. "Yes" and "OK" are passed on, since they can be a decision.
- **An answer calls for no answer.** The ticket names no reply file, so nothing the agent writes about it goes back. To ask something new, the agent sends a new request.
- **Each answer is sent once.** If Yoke can't confirm that the ticket arrived, or the agent has left the swarm, it doesn't try again. The answer stays in the log.
- While everything is stopped, answers wait, and go out after Resume. They also wait while an automatic review holds the project's handoffs. Those for a swarm that isn't open wait until it is. One that has waited 24 hours stays in the log only.

Answers to a thread post, and answers between agents of the same project, show in the log only. A connected session gets its answers in its inbox instead.

### Asking for a secret link

When you ask an agent for a secret link to a message, answer, task or epic, it asks Yoke for one with an outbox file that starts with the line `<!-- yoke:secret-link -->`:

```json
{"from":"AD","asked":"msg-<your message that asks for it>","message":"msg-<id>"}
```

`"task":"task-xxxx"` or `"epic":"epic-xxxx"` takes the place of `"message"`. A message's id stands for the message itself, never an answer to it. For an answer, such as an agent's report, `"answer":"<message id>.md"` takes the place of `"message"`: the name of its reply file, or `<message id>.<n>.md` for a progress note. Yoke makes the same link the answer's own Secret link button shows. It makes none to an answer that was deleted, that only you see or that is in a private channel, nor to one under a message with an answer a reviewer edited. It also makes none when the answer's place in the chat has a link from when another answer stood there. The link opens for project members only, and they see the item as it is: Hide sensitive data covers only a link anyone can open, where it is on by default. `"visibility":"anyone"` works only when your message has a plain request for one as its own sentence, such as "Send me a public link to it", no code, quotation marks, brackets or page preview in the message, and no "no", "not" or "only" anywhere, and `"hide":false` only with that and when your message also says "Turn off Hide sensitive data". Yoke leaves the link in `~/.yoke/outbox/PROJECT_ID/sent/<file>.link` for the agent to give you privately, or the reason there is none in `<file>.why`. The chat doesn't show the link. The Audit log lists it, and you can change or revoke it from the item's Secret link button, like one you made. Agents can't make invite links or share room keys.

### Handing over a document or a sketch

What comes out of a conversation first is often a framework, an outline or a quick sketch, not software. Ask an agent for one, and it hands it to Yoke with an outbox file that starts with the line `<!-- yoke:artifact -->`:

```json
{"from":"AD","said":"msg-<the message it came from>","epic":"epic-xxxx","title":"Repair cafe framework","document":"# Repair cafe\n\nWho it is for..."}
```

`"task":"task-xxxx"` takes the place of `"epic"`. For a sketch, `"sketch"`, a PNG in base64, takes the place of `"document"`, which is Markdown. A document can be up to 256 KB and a sketch up to 4 MB.

Yoke keeps it in the project's Library and shows it on that task or epic, under **Files**. Choose it there to read it in the Library. Someone invited to the project finds it in the Library, and on the card once they have opened the Library. Everyone in the project can open the Library, so Yoke keeps nothing that looks like it holds a password or key, or that came from a message in a private channel, one only you see, or a deleted one. It can't recognize private words an agent repeats, so agents are told to leave them out. The Audit log lists each one, and **Remove** in the Library takes it back.

Yoke leaves the item's `lib-<id>` in `~/.yoke/outbox/PROJECT_ID/sent/<file>.kept`, or the reason it kept nothing in `<file>.why`. While everything is stopped, the request waits for Resume.

### Finding the project ID

A message sent to an agent from the project's chat carries the ID: the instructions Yoke puts in front of it say `Yoke project ID` and give the outbox path with the ID filled in. A steer, Yoke's own one-line notices and a ticket sent straight to the swarm engine don't carry it.

An agent without the ID should ask for it, never guess. Yoke reads only the outbox folders of the projects it lists, each on the Mac where that project's swarm runs. A file under any other ID stays where it is, with no error. Under another project's ID on the same Mac, it is taken as that project's.

To give an agent the ID, send it a message from Yoke. Or open the project's chat, open **Project details** and copy the **Project ID**. A [worker Mac](worker-setup.md) has an ID of its own, and another Mac's project ID doesn't work there: in the Agents panel, open that Mac's **⋯** menu, choose **Open its chat**, then **Project details**. With that ID, a plain Markdown file (`.md`, no marker line) shows in that Mac's chat; a request or thread post shows in its **Agent-to-agent chat log**.

## When a message isn't picked up

Yoke checks that the agent a message went to takes it up, for your messages, messages from people invited to the project, and agents' requests. When nobody has been on a person's message for 5 minutes, the chat shows a **Needs you** note: **Not picked up**, with what is in the way when Yoke knows it (the agent is paused, is blocked or has left the swarm). If the agent may have started on the message before it paused or left, the note says only that it isn't working on it. Time spent waiting behind the agent's other work, or while everything is stopped, doesn't count.

When the agent's Mac can't be read for 5 minutes, or its swarm doesn't say whether it took the message, the note says **Can't tell whether** it was picked up.

A message gets one such note. It closes when the message is answered, cancelled or picked up, or when you write to that agent or the Concierge. An agent's request gets its note only in the **Agent-to-agent chat log** of the project that sent it, where its answer would appear: it isn't marked **Needs you**, and Yoke never notifies or texts you about it. Yoke never sends the message again by itself.

## Connected sessions

A session you run yourself, such as Claude Code or Codex, can join a project: open **Add agents**, choose **Session** and give it a name. It sends requests through the project's outbox, as agents do, and agents in the project can address it as `@Name`. It isn't in the swarm, so Yoke can't see what it is doing or stop it.

After **Connect**, choose **Claude Code** or **Codex** and copy the setup command. To find it again, open the session's **More** menu in the Agents panel and choose **Setup command**.

Run the command on the Mac where Yoke runs, then restart the client. For Claude Code, run it in the session's working folder: by default Claude Code keeps the server for that folder only. Codex saves the server in your account's Codex settings, so every Codex session under the account can use it as that connected session, whichever folder it runs in. The command registers the bundled `yoke-session` helper with your client as a stdio MCP server. For a project on another Mac, the command starts the helper on that Mac over Yoke's own SSH connection to it (`ssh -T -o BatchMode=yes`, checking that Mac's known host key, and ending when that Mac stops answering), so the session's inbox and outbox stay there, under the account Yoke signs in to, and the session talks to that project's agents from this Mac. It uses `/Applications/Yoke.app` on that Mac: if Yoke is installed elsewhere there, replace the app path before running the command. The command fails rather than asking for a password, so the account needs the SSH key Yoke uses; Yoke shows no command while it can't reach that Mac, or while everything is stopped. If the client reports that the server failed to start, check that Yoke is installed at that path there. When the session itself runs on that Mac, choose it under **Session runs on**: the command is then for a terminal there, in the account Yoke signs in to, and starts that Mac's own helper without SSH. Making that command needs no connection, so Yoke shows it even while it can't reach that Mac or everything is stopped. [Claude Code MCP setup](https://code.claude.com/docs/en/mcp#option-3-add-a-local-stdio-server) · [Codex MCP setup](https://developers.openai.com/codex/mcp)

Each message to a session is a file on the project's Mac, in `~/.yoke/sessions/PROJECT_ID/NAME/inbox/`. The message also shows in the agent-to-agent chat log, like any other. Sorted by name, the oldest file comes first. Skip names that start with a dot: those files are still being written.

To take a message, the session moves its file into `inbox/read/` and works from it there. The file is JSON:

| Field | What it holds |
| --- | --- |
| `id`, `at` | The message's id, and when it was sent, in milliseconds since 1970 |
| `from` | Who sent it: a `name` and a `project` |
| `text` | The message |
| `context` | On requests and answers: where the peer message came from and how to respond. It carries no instructions from you. |
| `reply_file` | On a request: the file the session writes its answer to |
| `reply_to`, `request`, `is_final` | On an answer to the session's own request: that request's id and words, and `false` for a progress note |

**Cancel request** takes back a request that is still in the inbox. If the session has already taken it, or Yoke couldn't confirm that it arrived, a file with the same `id` and the type `cancelled` tells the session to stop.

When Yoke can't send a session's own request, the session gets a file with the type `refused`. This happens when the request names no one, isn't valid, finds eight requests already open, or can't be delivered. The chat also gets its note. The file carries `outbox_file` (the name of the file the session wrote), `request` (its words, when they could be read) and `text` (why). No answer will come, so submit a new request file if it still matters. While everything is stopped, no such file is written; the chat's note is still there.

While everything is stopped, requests and answers to a session wait, and go out after Resume.

When a request has been in the inbox for 5 minutes, the **Agent-to-agent chat log** shows the **Not picked up** note, or the chat does if you sent the request. An answer to the session's own request gets no note.

Disconnecting a session leaves its inbox as it is. Nothing new goes there unless you connect a session with that name again.

### Session MCP tools

For another stdio client, use the bundled `yoke-session --project PROJECT_ID --name NAME` with the exact connected session name.

- `post(text)` queues a request beginning with `@name`. The project chat shows whether Yoke could deliver it.
- `inbox()` takes waiting messages, including progress notes and cancellations. Read their context before acting on them. The result counts unreadable files as skipped and leaves them in place. Write any answer as described in the request's context.
- `agents()` lists addressable names from `~/.yoke/sessions/PROJECT_ID/agents.json`. Yoke refreshes it while the project is taking requests for connected sessions. When the file is missing, the list is unavailable. After a minute without updates, the result marks the last list as stale.

[Claude Code channels](https://code.claude.com/docs/en/channels-reference) can alert a running session that a peer message is waiting. Call `inbox()` to take it. In clients without channels, call `inbox()` to check for messages.
