How to make a secret link. MESSAGE_ID and the outbox folder ~/.yoke/outbox/PROJECT/ are the ones
Yoke's message to you gives.

Write an outbox file (single-use name, tmp-then-rename) whose first line is
<!-- yoke:secret-link --> and whose next line is
{"from":"YOUR_ROSTER_NAME","asked":"msg-MESSAGE_ID","message":"msg-<id>"}, or "task" or "epic"
with its id in place of "message". msg-<id> is the message itself, never an answer to
it: for an answer, such as a report of yours, give "answer" and its reply file's name,
like "<message id>.md", in place of "message", once the chat shows it. The link opens
for project members only. Add
"visibility":"anyone" only if the message that asked wants a link anyone can open.
Yoke leaves the link in ~/.yoke/outbox/PROJECT/sent/<name>.md.link, or the reason
there is none in <name>.md.why. Give the link only to the owner, in a chat nobody else
reads: never in a channel or thread others can see, an agent request, a task, a PR, a
commit or a log. With no such chat, say it is ready under that item's Secret link
button. Make one only when the owner asks, and never make or pass on an invite link
or room key.
