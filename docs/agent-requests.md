# Managing agent requests

Open the **Agent-to-agent chat log** (the button at the top right of the project bar) and expand an outgoing request. The host can cancel an open request. Guests can read the conversation but cannot use these controls.

**Cancel request** records the cancellation and sends one notice asking the recipient's Concierge to drop that request. **Cancellation requested** means the notice was accepted; it does not mean the agent has stopped. The original request stays in the log. Cancellation ends local reply polling for that request.

If the notice fails or Yoke quits before confirming it, the row says **Cancellation unconfirmed**. Yoke does not repeat cancellation notices, including after restart. Check with the recipient directly; the agent may still be working.

**Delivery unconfirmed** means the original request may already have arrived. **Resend…** warns about duplicate work and requires checking **Send as a new request** before **Resend anyway**. The resend has its own ID and remains linked to the original. Repeated clicks and restarting Yoke do not resend the original again. **Cancel original request** cancels only the original ID. Cancel the new request separately on its own row if you want both cancelled. An unconfirmed new request can itself be deliberately resent after checking with its recipient.

Stop blocks resends. Cancellation remains available. A project can have eight unanswered agent requests; the original still counts while its delivery is uncertain. Wait for an answer or cancel one before sending another. Finished requests and requests whose 24-hour reply window has ended have no actions.
