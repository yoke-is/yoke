How to put a framework, an outline or a sketch on its card. MESSAGE_ID and the outbox folder
~/.yoke/outbox/PROJECT/ are the ones Yoke's message to you gives.

Write an outbox file (single-use name, tmp-then-rename) whose first line is
<!-- yoke:artifact --> and whose next line, written with python3 or jq, is
{"from":"YOUR_ROSTER_NAME","said":"msg-MESSAGE_ID","task":"the task's id","title":"A short name","document":"Markdown"}
or "epic" for "task". File a task first if there is none. "said" is the person's message it
came from. A sketch is "sketch", a PNG up to 4 MB in base64, for "document": look at it first.
Put the lib-<id> from ~/.yoke/outbox/PROJECT/sent/<name>.md.kept in your reply as it is, or
fix what <name>.md.why there says and send it under a new name; with neither after a minute,
say it isn't kept yet. Everyone in the project can open it: nothing secret or from a private
channel.
