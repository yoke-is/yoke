# Choosing project storage

In **Host setup** or **Add project**, choose a location for each component under **Project storage**. Keeping all three defaults needs no account or database. Opening a folder already in Yoke preserves its settings. These choices apply to the new project only. They do not migrate earlier records.

| Component | Local default | Postgres | Service |
| --- | --- | --- | --- |
| Tasks and epics | Beads in the project folder | `yoke.tasks` | None |
| Saved memories | Beads, with Markdown also available | `yoke.memories` | Hosted Memory Stack or self-hosted MemoryStack |
| Chat log | JSONL on this Mac | `yoke.chat` | Private WebDAV folder, such as Nextcloud |

Beads runs where the project folder lives, including on a Mac reached over SSH. Yoke keeps Markdown in its application data folder under `saved-memories/<project id>/<key>.md`. The choice covers memories people explicitly save. Sparkle’s separate processing of chat and terminal sessions still has its own settings.

The host Mac makes provider connections. It keeps credentials in the login Keychain. The add action records the providers and can be undone. Undo or removing a project disconnects storage and leaves the provider’s records intact. A new project gets a fresh ID even when reusing a folder. Save the old ID from the host’s `projects.json` before removing a project if you need its archive later.

## Keeping a local task list quick

`bd` opens the project's whole task store for each command, and the store's journal grows with every change. For each local project a Mac hosts, Yoke checks the journal every 10 minutes, and once it passes 200 MB runs `dolt gc` in the store's folder, with Dolt's usage reports off. That drops only data nothing refers to: every task, comment and past change stays. It waits its turn behind `bd` commands, they wait while it runs (seconds, for most stores), and it stops with **Stop everything**. It needs `dolt`, which Homebrew installs with `bd`; without it nothing is compacted. The app's log says what each run did.

## Project environments

Choose **Local (dev)**, **Staging** or **Prod** when adding a project. Existing projects start in Local (dev). The label goes with the project's details when it is shared. All three environments have the same storage options. Relabeling a project preserves its ID, providers and records.

Use separate projects with distinct folders or worktrees for parallel environments. Choose separate provider credentials if the environments should be isolated. A label alone cannot separate data on an external service.

## Postgres

Select Postgres on any row and press **Copy Postgres setup for my agent**. The instructions list the selected components and never include a secret. Paste the connection URL into Yoke's password field. Use a dedicated login and database, with permission to create the `yoke` schema and tables. A trusted TLS certificate is required for remote hosts. For local development only, a numeric loopback host can use `?sslmode=disable`.

Yoke creates only the selected tables in one transaction. Every key includes `project_id`. Separate untrusted projects into different databases or roles with database-enforced access controls. A login with access to the whole schema can read every project there.

Agents need their own authorized provider access. Yoke gives them the project ID and storage instructions, never its credentials. To file work with a Postgres client, bind the project ID and JSON document as parameters.

```sql
INSERT INTO yoke.tasks (project_id, task)
VALUES ($1, $2::jsonb)
RETURNING id;
```

The task document uses Beads fields such as `title`, `description`, `priority`, `issue_type`, `status`, `labels`, `parent`, `assignee` and `metadata.rank`. Comments are a JSON array alongside the task. Saved memories have a key and a text body with optional priority and attribution. Agents should scope every query to the supplied project ID. An agent claims a task only when nobody has it, none of its child tasks is still open, and neither it nor anything above it is labelled `one-reading`, as in a Beads project; its instructions say so for Postgres and Linear. Beads-specific history, retro scheduling and automatic claim commands require Beads.

## Services

**Linear** can no longer be connected. A project whose Board already uses Linear keeps working: Yoke uses the saved key on the host to read and update that team’s or project’s issues and comments. **Manage Linear**, on the Board or under **Project details → Tasks** in Chat, has **Switch back to Beads**, which removes the saved Linear credential for this project and reopens its local tasks. It copies no issues and changes no memories or chat, the issues stay in Linear, and you can’t switch to Linear again. If the saved key expires or is revoked, it can’t be replaced: the only way on is to switch back to Beads.

On a Board that uses Linear, add the `epic` label to an issue to represent an epic. Priority runs from P0 (Urgent) through P4 (no priority). Set up a Blocked workflow state to move a task to Blocked. An ambiguous member or state must be selected in Linear. Order epics in Linear.

**Linear sync** reloads the connected Board from Linear. Edits already go directly to Linear. With Beads, **GitHub sync** asks before running `bd github sync --json` in the project folder. This can publish local tasks to people who can read the configured GitHub repository. Check the destination first with `bd github status`. Postgres boards use **Refresh**.

**Hosted Memory Stack** is available in **Memory → Connect Memory Stack** for an existing project with Beads or Markdown memories. Create an API key in [Memory Stack](https://memory-stack.com/app#today), enter it in the Mac app and confirm. New saves use the dedicated project `yoke-<project id>` and a first line of `Yoke · <key>`. Yoke only reads and edits records matching both. It sends the saved text and key, without chat or attachments. **Manage Memory Stack → Use local memories** lets you reopen Beads or Markdown and leaves the hosted records intact. Switching providers never copies older memories.

**Self-hosted MemoryStack** needs a trusted HTTPS API base including `/api/v1` and a key. The deployment must support direct memory import, listing, editing and deletion. Yoke uses the project ID as `user_id` and stores the project and key in metadata. Direct import preserves the original text and attribution.

**WebDAV** needs an existing, private HTTPS folder with read and write access, a username and an app password. Use a folder URL that accepts requests directly. Yoke refuses redirects. Plow's chat API delivers messages to participants, so Yoke does not send a project log through that API.

## Chat delivery and recovery

Chat remains a local append-only JSONL delivery log, including images, context and agent messages. When Postgres or WebDAV is selected, Yoke also archives complete lines during project polling. Anyone with access to the destination can read everything archived there. Stop pauses new copies. A failed copy leaves the local log intact and shows a retry notice in Chat.

**What stays out.** Your iMessages, your messages that quote one, and the lines about them (answers, cancels, deliveries, reactions and Yoke’s notes) are never copied. Neither is the link of a support ticket that Help filed: “a private link” goes in its place, filled with spaces to the same length. Links people wrote themselves stay.

**Offsets.** The number in a WebDAV file’s name, or a Postgres row’s `byte_offset`, is where that batch starts in the log on this Mac, not in the archive. Yoke keeps how far it has got in the log in `chat-archive/<project id>.json`, in its data folder (`~/Library/Application Support/is.yoke.app/`), and the next batch starts there. That checkpoint counts the lines left out as well as the ones saved (`local_bytes` in `src-tauri/src/storage/chat.rs`). So a batch that left some out is shorter than the part of the log it covers, and the next offset is higher than the length saved so far. When a stretch of the log holds only lines that stay out, the checkpoint moves on and nothing is saved for it.

**Older batches.** Earlier versions may have copied ticket links, but none copied iMessages: Yoke has left them out of the archive since it first brought them into the log. Yoke goes through the batches saved before it took ticket links out, once and in order, and replaces the links. To find where the next batch starts, it matches each batch with the log from that offset, first against every line, then against only the lines that may be copied. One that matches neither way is left as it is, and Chat shows a retry notice. Where nothing is saved at an offset, Yoke steps past the lines that stay out, one at a time, looking for a batch after each. If the next line is one that should have been saved, a batch is missing, and Yoke doesn’t look at the ones after it.

**To recover the archive,** concatenate WebDAV files named `<project id>-<zero-padded byte offset>.jsonl` in filename order. For Postgres, concatenate the `events` bytes returned by the query below in order. The result is the log without the lines that stayed out, so it can be shorter than the log, and offsets don’t point into it. To check it:

- Each offset must be at least the previous offset plus the length of the previous batch. A lower one means the batches overlap.
- A higher one means lines were left out or a batch is missing, and the archive alone can’t say which. Compare the log on this Mac from the previous offset up to this one with the previous batch: every line the batch lacks should be one that stays out. Check the first batch’s offset, if it isn’t 0, and the log after the last batch up to the checkpoint the same way.
- A line that held a ticket link differs from the log only in that link and the spaces at its end.

Keep the original log until you have verified the recovery. It is the only copy of the lines that stayed out.

```sql
SELECT byte_offset, events FROM yoke.chat
WHERE project_id = $1 ORDER BY byte_offset;
```

## Local web on the host Mac

Keep the Mac app running. Enable local web with **Open Yoke** or **Open Plow** beside **Local web** under **Project details** in a project's chat. This opens and remembers your default browser profile on this Mac. The single-use code in the URL expires after one minute and is cleared from the address bar when the page opens.

Bookmark [Yoke](http://127.0.0.1:1421/) and [Plow](http://127.0.0.1:1421/plow). Both addresses use the same connection. Localhost on port 1421 redirects to the numeric loopback address so the browser uses one origin. You can close the tab, reopen your browser or restart Yoke. The login for sharing projects is independent.

To use an additional profile, click **Connect this browser** on the local page. Confirm that the code matches the one in Yoke on this Mac, then click **Allow** within 90 seconds. Click **Cancel** if the code differs or you did not request access. Clearing site data or closing a private session can require pairing again. Teammates can join a shared project through **Invite people**.

The browser has access to all projects hosted on this Mac, including task search, details and sync, up to 200 recent chat messages and saved memories. Configure storage, invite teammates and edit tasks in the Mac app. The Plow tab lists the connected agent’s conversations and reads recent messages. **Send** speaks as that agent. To connect the agent, run `plow setup` in Terminal and refresh. Plow Latch has a separate sign-in.

**Forget browser** revokes access for this profile across both views, including other open tabs. Yoke remembers up to 32 profiles. Each browser stores its signing key in IndexedDB. If the browser cannot store a non-exportable key, it saves an encrypted copy that needs the same Mac to unlock. Yoke stores installation-specific fingerprints in `local-web.browsers.json`. Browser requests sign a one-time challenge and the exact request body.

**Stop** pauses the listener. To disable local web and revoke existing sessions, quit Yoke and remove `~/Library/Application Support/is.yoke.app/local-web.enabled` before reopening Yoke. That file contains a private local credential. Opening either local web view in the Mac app enables the listener again with a fresh credential.
