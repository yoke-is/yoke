# Choosing project storage

In **Host setup** or **Add project**, choose a location for each component under **Project storage**. Keeping all three defaults needs no account or database. Opening a folder already in Yoke preserves its settings. These choices apply to the new project only. They do not migrate earlier records.

| Component | Local default | Postgres | Service |
| --- | --- | --- | --- |
| Tasks and epics | Beads in the project folder | `yoke.tasks` | Linear team |
| Saved memories | Beads, with Markdown also available | `yoke.memories` | Hosted Memory Stack or self-hosted MemoryStack |
| Chat log | JSONL on this Mac | `yoke.chat` | Private WebDAV folder, such as Nextcloud |

Beads runs where the project folder lives, including on a Mac reached over SSH. Yoke keeps Markdown in its application data folder under `saved-memories/<project id>/<key>.md`. The choice covers memories people explicitly save. Sparkle’s separate processing of chat and terminal sessions still has its own settings.

The host Mac makes provider connections. It keeps credentials in the login Keychain. The add action records the providers and can be undone. Undo or removing a project disconnects storage and leaves the provider’s records intact. A new project gets a fresh ID even when reusing a folder. Save the old ID from the host’s `projects.json` before removing a project if you need its archive later.

## Project environments

Choose **Local (dev)**, **Staging** or **Prod** when adding a project. Existing projects start in Local (dev). Change an existing label in **Project registry → Environment → Save environment**. The label appears in the directory and shared registry. All three environments have the same storage options. Relabeling a project preserves its ID, providers and records.

Use separate projects with distinct folders or worktrees for parallel environments. Choose separate Linear projects and provider credentials if the environments should be isolated. A label alone cannot separate data on an external service.

## Postgres

Select Postgres on any row and press **Copy Postgres setup for my agent**. The instructions list the selected components and never include a secret. Paste the connection URL into Yoke's password field. Use a dedicated login and database, with permission to create the `yoke` schema and tables. A trusted TLS certificate is required for remote hosts. For local development only, a numeric loopback host can use `?sslmode=disable`.

Yoke creates only the selected tables in one transaction. Every key includes `project_id`. Separate untrusted projects into different databases or roles with database-enforced access controls. A login with access to the whole schema can read every project there.

Agents need their own authorized provider access. Yoke gives them the project ID and storage instructions, never its credentials. To file work with a Postgres client, bind the project ID and JSON document as parameters.

```sql
INSERT INTO yoke.tasks (project_id, task)
VALUES ($1, $2::jsonb)
RETURNING id;
```

The task document uses Beads fields such as `title`, `description`, `priority`, `issue_type`, `status`, `labels`, `parent`, `assignee` and `metadata.rank`. Comments are a JSON array alongside the task. Saved memories have a key and a text body with optional priority and attribution. Agents should scope every query to the supplied project ID. Beads-specific history, retro scheduling and automatic claim commands require Beads.

## Services

**Linear** can replace Beads on an existing project. On the host Mac, open **Board → Connect Linear** or use **Project details → Tasks** in Chat. Turn off Keep improving first if it is enabled. Paste a [personal API key](https://linear.app/docs/api-and-webhooks) from Linear into Yoke and choose **Load teams and projects**. Select the project and the team whose issues should appear. For projects shared across teams, each team appears separately. Only choose **Entire team** if you want everyone on the Board to see issues from every project in that team. Confirm with **Connect Linear**.

Yoke uses the key on the host to read and update issues and comments. Give it access only to the team and operations you need. Your Beads tasks stay in place. **Manage Linear → Switch back to Beads** removes the saved Linear credential for this project and reopens its local tasks. Neither direction copies issues or changes memories or chat. Switching the Board does not change the instructions of work already running.

During **Add project**, a Linear team key and personal API key connect the entire team. For one Linear project, add the folder with Beads first and then use **Connect Linear**. Create issues in Linear or with a connected agent. Add the `epic` label to represent an epic. Priority runs from P0 (Urgent) through P4 (no priority). Set up a Blocked workflow state to move a task to Blocked. An ambiguous member or state must be selected in Linear. Order epics in Linear.

**Linear sync** reloads the connected Board from Linear. Edits already go directly to Linear. With Beads, **GitHub sync** asks before running `bd github sync --json` in the project folder. This can publish local tasks to people who can read the configured GitHub repository. Check the destination first with `bd github status`. Postgres boards use **Refresh**.

**Hosted Memory Stack** is available in **Memory → Connect Memory Stack** for an existing project with Beads or Markdown memories. Create an API key in [Memory Stack](https://memory-stack.com/app#today), enter it in the Mac app and confirm. New saves use the dedicated project `yoke-<project id>` and a first line of `Yoke · <key>`. Yoke only reads and edits records matching both. It sends the saved text and key, without chat or attachments. **Manage Memory Stack → Use local memories** lets you reopen Beads or Markdown and leaves the hosted records intact. Switching providers never copies older memories.

**Self-hosted MemoryStack** needs a trusted HTTPS API base including `/api/v1` and a key. The deployment must support direct memory import, listing, editing and deletion. Yoke uses the project ID as `user_id` and stores the project and key in metadata. Direct import preserves the original text and attribution.

Connect it to an existing project with Beads or Markdown memories in **Memory → Connect Memory Stack → Self-hosted MemoryStack**. Enter the address and key; Yoke verifies it can list the project's memories before saving them to the login Keychain. **Manage MemoryStack → Use local memories** removes the saved address and key and reopens Beads or Markdown, leaving the server's records intact. **Save new address and key** replaces the credential after the same verification. Switching providers never copies older memories, and each change is logged in the host's `projects.json`.

**WebDAV** needs an existing, private HTTPS folder with read and write access, a username and an app password. Use a folder URL that accepts requests directly. Yoke refuses redirects. Plow's chat API delivers messages to participants, so Yoke does not send a project log through that API.

## Chat delivery and recovery

Chat remains a local append-only JSONL delivery log, including images, context and agent messages. When Postgres or WebDAV is selected, Yoke also archives complete lines during project polling. Anyone with access to the destination can read the full log. Stop pauses new copies. A failed copy leaves the local log intact and shows a retry notice in Chat.

To recover the archive, concatenate WebDAV files named `<project id>-<zero-padded byte offset>.jsonl` in filename order. For Postgres, concatenate the `events` bytes returned by the following query in order. Check that every offset equals the length of the data recovered so far. Keep the original log until you have verified the recovery.

```sql
SELECT byte_offset, events FROM yoke.chat
WHERE project_id = $1 ORDER BY byte_offset;
```

## Local web on the host Mac

Keep the Mac app running. Enable local web with **Project registry → Local web → Open Yoke** or **Open Plow**. This opens and remembers your default browser profile on this Mac. The single-use code in the URL expires after one minute and is cleared from the address bar when the page opens.

Bookmark [Yoke](http://127.0.0.1:1421/) and [Plow](http://127.0.0.1:1421/plow). Both addresses use the same connection. Localhost on port 1421 redirects to the numeric loopback address so the browser uses one origin. You can close the tab, reopen your browser or restart Yoke. The login for sharing projects is independent.

To use an additional profile, click **Connect this browser** on the local page. Confirm that the code matches the one in Yoke on this Mac, then click **Allow** within 90 seconds. Click **Cancel** if the code differs or you did not request access. Clearing site data or closing a private session can require pairing again. Teammates can join a shared project through **Invite people**.

The browser has access to all projects hosted on this Mac, including task search, details and sync, up to 200 recent chat messages and saved memories. Configure storage, invite teammates and edit tasks in the Mac app. The Plow tab lists the connected agent’s conversations and reads recent messages. **Send** speaks as that agent. To connect the agent, run `plow setup` in Terminal and refresh. Plow Latch has a separate sign-in.

**Forget browser** revokes access for this profile across both views, including other open tabs. Yoke remembers up to 32 profiles. Each browser stores its signing key in IndexedDB. If the browser cannot store a non-exportable key, it saves an encrypted copy that needs the same Mac to unlock. Yoke stores installation-specific fingerprints in `local-web.browsers.json`. Browser requests sign a one-time challenge and the exact request body.

**Stop** pauses the listener. To disable local web and revoke existing sessions, quit Yoke and remove `~/Library/Application Support/is.yoke.app/local-web.enabled` before reopening Yoke. That file contains a private local credential. Opening either local web view in the Mac app enables the listener again with a fresh credential.
