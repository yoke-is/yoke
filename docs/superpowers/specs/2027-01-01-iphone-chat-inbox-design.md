# Yoke for iPhone: the Chat and Inbox tabs

Date: 2027-01-01 · Epic: yoke-fav4y · Status: proposed, for DROdio and the team to react to before building. The pictures are concepts, not the app.

DROdio asked (msg-01MB9DTJWYVWJ0GAHPKEZFGJDW) for the iPhone app to start again from a clean sheet: two main tabs, Chat and Inbox, that feel like Slack's iPhone app, one Inbox across every project, switching projects, and push-to-talk. Projects hosted on yoke.is should work while the Mac is off.

This replaces the tabs, Projects screen and chat screen in [Yoke for iOS](2026-12-12-yoke-ios-design.md). Its pairing, sign-in, push and limits on what a phone may do stay.

## The design in short

1. **Two tabs at the bottom: Chat and Inbox.** Projects, Waiting and Settings stop being tabs. Settings opens from your picture.
2. **Chat shows one project at a time,** as Slack shows one workspace. Its name at the top opens the others.
3. **The Inbox is global.** It lists what the Mac's Inbox lists, from every project, with the two exceptions below.
4. **A message reads as in Slack:** tap for its thread, touch and hold for reactions and actions.
5. **Hold the microphone to talk,** anywhere you can type.

| Chat | A channel | A thread, talking |
|---|---|---|
| ![The Chat tab: search, Catch up, Threads, channels and direct messages](2027-01-01-iphone-chat-inbox/chat-home.png) | ![A channel with replies, reactions and a mention](2027-01-01-iphone-chat-inbox/channel.png) | ![A thread with words appearing while the microphone is held](2027-01-01-iphone-chat-inbox/thread-talk.png) |

| Touch and hold | Switch projects | Inbox | One Inbox item |
|---|---|---|---|
| ![Six reactions and four actions for a message](2027-01-01-iphone-chat-inbox/message-actions.png) | ![A list of projects, saying which work with the Mac off](2027-01-01-iphone-chat-inbox/switch-project.png) | ![Items from several projects, those that need you first](2027-01-01-iphone-chat-inbox/inbox.png) | ![A question with a recommended answer](2027-01-01-iphone-chat-inbox/inbox-item.png) |

## What Slack's iPhone app does, and what we take

From Slack's own help pages and posts, read on 2027-01-01. Nobody has checked these against the app on a phone.

| | Slack on iPhone | Yoke |
|---|---|---|
| **Tabs** | A bar at the bottom. Its pages name Home, DMs and Activity; since iOS 26, search has [a tab of its own there][ios26]. We found no page listing today's full set. | Two tabs. Chat does the work of Home and DMs, Inbox of Activity. |
| **Home** | [Threads][threads] and [Catch up][unreads] at the top, then conversations | The same order |
| **Threads** | Tap a message, then Reply in Thread. A box also sends the reply to the channel. [Threads][threads] lists yours, unread first. | The same, without the box: a Yoke reply belongs to one thread |
| **Reactions** | [Touch and hold][react], then pick one. Tap one to take yours back; hold one to see who. | The same, with the six reactions the Mac has |
| **Mentions** | In [Activity][activity], with replies and reactions. Swipe left clears one. | In the Inbox. Swipe left marks one read, but never something that still waits for your answer. |
| **Catch up** | [One unread conversation at a time][unreads]: swipe right for read, left to keep it unread, with Undo | The same, as a later step |
| **Search** | [A bar at the top][search], with results by messages, files, channels and people; at the bottom since iOS 26 | A bar at the top of Chat. It searches the open project. |
| **Switching** | [Swipe right from Home][switch], then tap a workspace | The same swipe, and a tap on the project's name, which people can see |

[ios26]: https://slack.com/blog/news/redesigning-slack-ios26
[threads]: https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions-
[react]: https://slack.com/help/articles/202931348-Use-emoji-and-reactions
[activity]: https://slack.com/help/articles/46751260742035
[unreads]: https://slack.com/help/articles/226410907-View-all-your-unread-messages
[search]: https://slack.com/help/articles/202528808-Search-in-Slack
[switch]: https://slack.com/help/articles/1500002200741-Switch-between-workspaces

Where Yoke differs on purpose:

- **Agents are in the conversation.** They have square pictures and the word "agent", and you ask one with @, as on the Mac.
- **Things wait on you.** Slack's Activity is mostly news. Yoke's Inbox starts with what can't go on without you, and can be answered there.
- **Stop is on every screen,** as it is today.

## Chat

- **First screen.** The project's name, search, Catch up and Threads, then channels and direct messages. Bold means unread. A blue count means someone mentioned you.
- **A channel.** Everyone's messages line up on the left with a picture, name and time, in place of today's bubbles. Replies stay out of the channel: a message shows how many it has and when the last came. A "New" line marks where you left off, and the channel opens there.
- **A thread.** Opens over the channel; swipe right to go back. What you write or say there goes to that thread.
- **Touch and hold.** The six reactions, Reply in thread, Copy text, Copy link and Mark unread. Your own messages also have Cancel and Delete, as on the Mac, once the phone can ask for them (step 1).
- **Writing.** One line that grows: + for a picture, the text box, and the microphone, which becomes Send once there are words. Typing @ lists people and agents.
- **Talking.** Hold the microphone and your words appear. Let go to send, as Push to Talk does now; slide up to edit them first, or left to cancel. Speak, which reads replies aloud, moves from under the text box to the channel's menu.
- **Changing project.** Each project opens where you left it, with its unsent words kept.

## Inbox

- **What is in it.** The items in the Mac's Inbox. Everything someone waits on (approvals, requests to your agents, questions, tasks) is under one Needs you, newest first, where the Mac has a section for each: a phone shows about three rows at once. Then direct messages, mentions, replies in your threads and what shipped, in the Mac's order. A section shows only when it has something. All, Needs you, Mentions and Threads narrow the list.
- **Two exceptions.** Messages with the Yoke team stay on the Mac; the phone only says there are some, as in #2971. Support tickets do too. The badge counts what the phone lists, so it can be lower than the Mac's by those.
- **A row.** The project, who or what it is, the question in a line, and the recommended answer as a button. Actions that need more reading have only Open.
- **An item.** The whole question, its choices with the recommended one first, and a box to answer in your own words, by typing or talking. "Open the chat it came from" goes to that message in Chat and changes the project.
- **After an answer.** The row says it was sent, then done. Undo shows where the Mac offers it.

The Inbox work in #2971 carries over: its list, actions and rules for stale answers. The new screens go on top.

## When the Mac is off

The phone should say which kind of project it is showing:

- **Hosted on yoke.is:** reads the chat and sends to people as usual. A message to an agent that runs on the Mac waits on the server, and the phone says which Mac it waits for. Today nothing on the Mac picks such a message up when it comes back, and it expires after 7 days, so the phone must not promise an answer until that is built.
- **On a Mac that is off:** shows what the phone last had and says when that was. What you send waits on the phone, marked "Not sent yet".

The Inbox shows both kinds together, and names any Mac it couldn't reach, so a short list is never mistaken for an empty one.

## What has to be built underneath

On main today, these screens have less to draw from than they look:

| Today | Needed | For |
|---|---|---|
| A message from the phone carries only a project and its words (`Op::Send`, `src-tauri/src/control.rs`) | The channel, and the message it replies to | Channels, threads |
| The phone shows a project's channels as one list and isn't told which one a message is in. #2945 keeps private channels off it until it is. | The channels, who each is for, and each message's channel, so an answer to a private message can only go back to that channel | Channels |
| It can't send a reaction, and the Mac keeps everyone's to itself (`stays_on_this_mac`, `src-tauri/src/chat.rs`) | A command for it, undone by sending it again. Reactions and who made them sent to the phone, by the rules of the message they are on. | Reactions |
| It is told a project's agents, not its people | The people's names | @ and pictures of people |
| It can't send a picture | A way to send one | + in the text box |
| It holds only part of a chat, so it can't know every thread or how many replies one has | A list of every thread in the channels this phone may read, made on the Mac from the whole chat: first message, channel, number of replies, time of the last, and whether you wrote or were named in it. Opening a thread asks for all its messages. | Threads on the first screen, reply counts and times |
| It starts with a project's latest 30 events (`HISTORY`, `src-tauri/src/control.rs`), and can ask for one older message | Older messages as you scroll, and search on the Mac or server | Scrolling back, search |
| It can't cancel or delete a message | A command for each, for your own messages only | Touch and hold |
| Direct messages don't reach the phone; AGENTS.md says they don't | The path #2971 builds through the Mac, with AGENTS.md's text changed in the same PR, since it is new data on the phone | Inbox |
| What is read isn't shared with the Mac | One place per channel and thread, so reading on either counts on both, with the unread counts worked out on the Mac | Unread, Catch up |
| It connects only to the Mac's private room (`src-tauri-ios/src/link.rs`) | Reading and writing hosted projects on yoke.is with the phone's own sign-in, as the web app does | Working with the Mac off |
| A request to an agent left on the server isn't taken by any Mac (`src-tauri/src/project_chat.rs` only shows it) | The Mac takes its agents' waiting requests when it comes back, runs each once and reports how it ended | An agent's answer after the Mac was off |
| On yoke.is, a person's reply doesn't say which message it answers: neither the Mac (`src-tauri/src/project_chat.rs`) nor the web app (`src/web/project.ts`) sends it | The Mac, the web app and the phone send it, and each shows the reply in its thread | Threads with the Mac off |

**The list of threads** is made in Rust, where the phone's requests are answered (`src-tauri/src/control.rs`), not in the Mac's window. It counts as the Mac's chat does (`groupTurns`, `threadsIn` and `summarize` in `src/threadLogic.ts`), and one file of example chats tests both, as `src/limitPauseCases.json` does for limits. Every thread is in it, so any message can show its count; the Threads screen shows only yours. Threads you only follow are missing there at first, because the Mac's window keeps those to itself; they come with what is read (step 1).

For a hosted project with the Mac off, the phone makes the list with the Mac's own chat code, from what is on yoke.is. That needs each reply there to say what it answers (the table's last row). Until it does, the phone shows no threads, counts or Reply in thread for such a project while its Mac is off. Replies sent before then stay in the channel, since nothing says where they belong, so a thread begun before then shows "Replies" with no number.

Reactions, people's names, pictures sent from the phone and direct messages are new data there: each PR that adds one also changes AGENTS.md's list of what leaves the Mac.

Every new command follows the existing rule: the Mac, or the server for a hosted project, decides whether it is allowed.

**A Mac that hasn't updated** refuses a command with a field it doesn't know. So the Mac says what it can take, and until it does, the phone leaves out channels, threads, reactions, Cancel and Delete and asks for Yoke to be updated on that Mac. A reply or a message to a private channel is never sent without its channel instead.

## Order of work

1. **Chat tab** (yoke-fav4y.2), in parts that can land one at a time:
   1. The two tabs, channels and threads, with older messages loading as you scroll. The first 30 events can all be from one busy channel, so a channel with none yet says it is loading, never that it is empty. This part includes the Mac's list of threads. Until that list arrives, Threads says it is loading and a message shows "Replies" with no number or time; the phone never counts from the part it holds.
   2. What is read and which threads you follow, shared with the Mac: bold names, unread counts and the "New" line. Until then none of these show.
   3. Mentions with people's names, reactions, Cancel and Delete.
2. **Inbox tab:** #2971 in the new design (yoke-fav4y.3).
3. **Changing project** (yoke-fav4y.4). "Works with your Mac off" shows only once step 4 is done.
4. **Hosted projects with the Mac off:** yoke-fav4y.7 confirms what works. Then the phone's own connection to yoke.is, the Mac taking requests that waited for it, and replies on yoke.is that say what they answer, each a task of its own.
5. **Talking** in threads and Inbox answers, with edit and cancel (yoke-fav4y.5).
6. **Later:** Catch up, search, sending pictures, direct messages in Chat (they are in the Inbox first) and replies read aloud in the Google voice (yoke-fav4y.6).

Until a later step is built, its control is left out, not shown greyed out.

## Choices to react to

Each has a default that gets built if nobody objects.

1. **Is the Board on the phone?** Default: not in this version. Neither tab needs it, and a task opens from its name in a message.
2. **Should letting go of the microphone send?** Default: yes, as today. The other way is to put the words in the box and wait for Send.
3. **One project in Chat, or all of them together?** Default: one, as in Slack. The Inbox covers the rest.
4. **Keep the web view, or rewrite the screens in Swift?** Default: keep it, since it shares the Mac's chat code. Once the Chat tab is on a real iPhone, compare scrolling, the keyboard and swiping back with Slack; if they feel worse, redo only the screens.
