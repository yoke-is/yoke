/** Transport-derived lifecycle state; activity-only records never receive controls. */
export interface AgentRequestState {
  id: string;
  state: "sending" | "open" | "uncertain" | "cancelling" | "cancel_requested" | "cancel_unconfirmed" | "finished" | "expired";
  can_cancel: boolean;
  can_resend: boolean;
  can_poll: boolean;
  resend_id: string | null;
}

/** The server decides which actions a request allows; a guest gets none of them. */
export function requestActions(request: AgentRequestState, host: boolean) {
  return { cancel: host && request.can_cancel, resend: host && request.can_resend };
}

export function requestStatus(request: AgentRequestState): string {
  const labels: Record<AgentRequestState["state"], string> = {
    sending: "Sending request…", open: "Waiting for a reply", uncertain: "Delivery unconfirmed",
    cancelling: "Requesting cancellation…", cancel_requested: "Cancellation requested",
    cancel_unconfirmed: "Cancellation unconfirmed", finished: "Finished", expired: "Reply window ended",
  };
  return [labels[request.state] ?? "Status unavailable", request.resend_id ? "Resent as a new request" : ""].filter(Boolean).join(" · ");
}

/** Only known validation messages are safe product copy; transport errors stay opaque. */
export function agentActionError(error: unknown): string {
  const rejected = error as {kind?: string; message?: string} | null;
  const messages: Record<string,string> = {
    "requests are paused by Stop": "Requests are paused. Resume before resending.",
    "the recipient changed; check the request before sending again": "The recipient changed. Check who should receive this request.",
    "wait for an answer before sending another request": "Eight requests are waiting. Wait for an answer or cancel one before resending.",
    "this request is no longer open": "This request is no longer open.",
    "delivery was confirmed; wait for its reply": "Delivery was confirmed. Wait for the reply.",
    "this request is already being updated": "This request is already being updated.",
    "only the host can update agent requests": "Only the project owner can update agent requests.",
    "no outgoing agent request here": "This request is unavailable.",
    "the resend was not delivered and its sender could not be told": "The resend wasn’t delivered, and Yoke couldn’t confirm that the agent that sent the request was told. Check with it yourself.",
    "confirm that the recipient may already have the first request": "Confirm that the recipient may already have the first request.",
  };
  return rejected?.kind === "invalid" && rejected.message && messages[rejected.message]
    ? messages[rejected.message] : "Couldn’t confirm this action. Check the recipient before trying again.";
}
