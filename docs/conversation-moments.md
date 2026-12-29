# Conversation moments

Existing project agents select the few decisions, ideas and turning points worth keeping
while they answer a conversation. The instruction is offered only when the human message
belongs to the receiving project's own thread; cross-project deliveries and delegated
helper briefs do not offer it. There is no additional model call, recording upload,
schedule or agent. A recording needs to have become chat text first.

The agent submits one outbox file, whose first line is `<!-- yoke:moments -->`, followed by
JSON such as:

```json
{"from":"atlas","moments":[{"message":"msg-01PLAN","kind":"decision","quote":"We decided to keep it invite-only."},{"message":"msg-01IDEA","kind":"idea","quote":"use a shared sketch to collect everyone's feedback."}]}
```

`from` must name a current project agent. Its effective autonomy, including the Owner's
fine-tuning, must permit writing (Teammate or higher). `moments` holds one to five entries.
Each names a human message in the same project, one of `decision`, `idea`, `turning_point`,
and an exact excerpt of its current text, at most 1,200 characters. Invited people retain
their role in the saved title, words and Memory attribution; their words are not Owner approval.
Memory attribution retains the source message and its original time, to the minute; the
requesting agent is the writer. Naming an automatically captured item gives agents its
file path, following the Library's existing rule for text not added by the host. The code resolves the
source, builds the title and citation, and refuses invented or private words. Supplied
summaries, titles and extra fields are refused. Excerpts the existing secret detector
would redact are refused rather than copied, including excerpts shortened to drop a
credential label or key prefix. The excerpt must still occur in the redacted full source; ordinary ids, links and file paths remain
allowed. The detector is best effort, so agents are also told to leave credentials out. A batch is validated before its first write.

Private channels, including messages written during an earlier private period, host-only
iMessages and messages quoting them cannot supply captures. A changed or deleted source
that no longer holds the excerpt is refused. Captures are ordinary saved excerpts, retained
until removed; deleting the source afterward does not delete independent saved copies.

Each excerpt's stable key is made from the project, source message and excerpt. Copies
sent to several agents use their shared message identity. A repeated
submission adds no second Library item or saved memory, and a removed Library capture does
not come back. Existing memories under that key are preserved. The selected Memory
provider saves first, then the Library, so a provider failure leaves the request waiting
rather than claiming both succeeded. A partial write is retried under the same key and stable server write id. A named server write
refusal ends the request with a reason; an unanswered write remains pending. A durable checkpoint preserves later Memory deletion after an acknowledged save while
the Library write is still waiting. Project-server writes also deduplicate uncertain
retries; other remote providers retain their existing uncertainty handling.

The existing outbox reader processes requests even while the window is hidden. Stop or a
handoff hold leaves them waiting; permission and source checks are applied when processed.
A source check is repeated after the Memory write, which may have waited on the provider.
No Library lock is held during that request. The ordinary Library change log records the
add, and Remove/Undo works as for pasted text. Memory retains its existing Delete/Undo. A sender-readable `sent/FILE.receipt` records completion, unique keys processed and Library additions in that processing pass;
`sent/FILE.why` records a refusal. A file in `claimed/` is still waiting. Completion
respects later removals of either saved copy. Only Library additions in the current pass add a short chat note; duplicates stay quiet.
If writing a receipt fails after the items were saved, the retry confirms completion but
may omit that optional chat note. A failed older capture also holds later Memory requests in order.

This does not automatically keep Sparkle finds. Sparkle Memory retains its opt-in and its
explicit Keep controls. It also does not add Live or transcription; those supply ordinary
messages through their own work.
