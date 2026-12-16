# Managing agent requests

Open the **Agent-to-agent chat log** (the monitor icon to the right of the **Agents in** heading) and expand an outgoing request. The host can cancel an open request. Agent-to-agent conversations and request controls are available only on the host's Mac.

**Cancel request** records the cancellation and sends one notice asking the recipient's Concierge to drop that request. **Cancellation requested** means the notice was accepted; it does not mean the agent has stopped. The original request stays in the log. Cancellation ends local reply polling for that request.

If the notice fails or Yoke quits before confirming it, the row says **Cancellation unconfirmed**. Yoke does not repeat cancellation notices, including after restart. Check with the recipient directly; the agent may still be working.

**Delivery unconfirmed** means the original request may already have arrived. **Resend…** warns about duplicate work and requires checking **Send as a new request** before **Resend anyway**. The resend has its own ID and remains linked to the original. Repeated clicks and restarting Yoke do not resend the original again. **Cancel original request** cancels only the original ID. Cancel the new request separately on its own row if you want both cancelled. An unconfirmed new request can itself be deliberately resent after checking with its recipient.

Stop blocks resends. Cancellation remains available. A project can have eight unanswered agent requests; the original still counts while its delivery is uncertain. Wait for an answer or cancel one before sending another. Finished requests and requests whose 24-hour reply window has ended have no actions.

## When a message isn't picked up

Yoke checks that the agent a message went to takes it up, for your messages, messages from people invited to the project, and agents' requests. When nobody has been on one for 5 minutes, the chat shows a **Needs you** note: **Not picked up**, with what is in the way when Yoke knows it (the agent is paused, is blocked or has left the swarm). If the agent may have started on the message before it paused or left, the note says only that it isn't working on it. Time spent waiting behind the agent's other work, or while everything is stopped, doesn't count.

When the agent's Mac can't be read for 5 minutes, or its swarm doesn't say whether it took the message, the note says **Can't tell whether** it was picked up.

A message gets one such note. It closes when the message is answered, cancelled or picked up, or when you write to that agent or the Concierge. An agent's request keeps the note in the chat log of the project that sent it, where its answer would appear. Yoke never sends the message again by itself.
