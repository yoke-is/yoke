/** Transport-derived lifecycle state; activity-only records never receive controls. */
export interface AgentRequestState {
  id: string;
  state: "sending" | "open" | "uncertain" | "cancelling" | "cancel_requested" | "cancel_unconfirmed" | "finished" | "expired";
  can_cancel: boolean;
  can_resend: boolean;
  can_poll: boolean;
  resend_id: string | null;
}

export function requestActions(request: AgentRequestState, host: boolean) {
  return {
    cancel: host && ["open", "uncertain"].includes(request.state) && request.can_cancel,
    resend: host && request.state === "uncertain" && request.can_resend && !request.resend_id,
  };
}

export function requestStatus(request: AgentRequestState): string {
  const labels: Record<AgentRequestState["state"], string> = {
    sending: "Sending request…", open: "Waiting for a reply", uncertain: "Delivery unconfirmed",
    cancelling: "Requesting cancellation…", cancel_requested: "Cancellation requested",
    cancel_unconfirmed: "Cancellation unconfirmed", finished: "Finished", expired: "Reply window ended",
  };
  return [labels[request.state] ?? "Status unavailable", request.resend_id ? "Resent as a new request" : ""].filter(Boolean).join(" · ");
}
