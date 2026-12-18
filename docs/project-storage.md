# Choosing project storage

In **Host setup** or **Add project**, choose a location for each component under **Project storage**. Keeping all three defaults needs no account or database. Opening a folder already in Yoke preserves its settings. These choices apply to the new project only. They do not migrate earlier records.

| Component | Local default | Postgres | Service |
| --- | --- | --- | --- |
| Tasks and epics | Beads in the project folder | `yoke.tasks` | Linear team |
| Saved memories | Beads, with Markdown also available | `yoke.memories` | MemoryStack deployment |
| Chat log | JSONL on this Mac | `yoke.chat` | Private WebDAV folder, such as Nextcloud |

Beads runs where the project folder lives, including on a Mac reached over SSH. Yoke keeps Markdown in its application data folder under `saved-memories/<project id>/<key>.md`. The choice covers memories people explicitly save. Sparkle’s separate processing of chat and terminal sessions still has its own settings.

The host Mac makes provider connections. It keeps credentials in the login Keychain. The add action records the providers and can be undone. Undo or removing a project disconnects storage and leaves the provider’s records intact. A new project gets a fresh ID even when reusing a folder. Save the old ID from the host’s `projects.json` before removing a project if you need its archive later.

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

**MemoryStack** needs a trusted HTTPS API base including `/api/v1` and a key. The deployment must support direct memory import, listing, editing and deletion. Yoke uses the project ID as `user_id` and stores the project and key in metadata. Direct import preserves the original text and attribution.

**WebDAV** needs an existing, private HTTPS folder with read and write access, a username and an app password. Use a folder URL that accepts requests directly. Yoke refuses redirects. Plow's chat API delivers messages to participants, so Yoke does not send a project log through that API.

## Chat delivery and recovery

Chat remains a local append-only JSONL delivery log, including images, context and agent messages. When Postgres or WebDAV is selected, Yoke also archives complete lines during project polling. Anyone with access to the destination can read the full log. Stop pauses new copies. A failed copy leaves the local log intact and shows a retry notice in Chat.

To recover the archive, concatenate WebDAV files named `<project id>-<zero-padded byte offset>.jsonl` in filename order. For Postgres, concatenate the `events` bytes returned by the following query in order. Check that every offset equals the length of the data recovered so far. Keep the original log until you have verified the recovery.

```sql
SELECT byte_offset, events FROM yoke.chat
WHERE project_id = $1 ORDER BY byte_offset;
```
