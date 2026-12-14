import type { Availability, Destination } from "../src/availability";

const KEY = "yoke-mock-availability";
const params = new URLSearchParams(location.search);
function load(): Availability {
  const saved = localStorage.getItem(KEY);
  if (saved) return JSON.parse(saved);
  const mode = params.get("presence");
  return {
    mode: mode === "away" || mode === "auto" || mode === "failed" ? "away" : "here",
    automatic: mode === "auto", auto_after_minutes: 10,
    recipient: mode === "setup" ? null : { id: "cht_owner", name: "Your private iMessage chat" },
    pending: mode === "demo" || mode === "auto" ? 1 : 0,
    problem: mode === "failed" ? "Yoke could not confirm the iMessage copy. Check iMessage before sending again." : null,
    last_delivery: mode === "away" || mode === "auto" ? "Latest update copied to iMessage." : null,
    stopped: false,
  };
}
export function availabilityMock(command: string, args: Record<string, unknown>): Availability | Destination[] | undefined {
  if (!command.startsWith("presence_")) return undefined;
  if (command === "presence_destinations") return [{ id: "cht_owner", name: "Your private iMessage chat" }];
  const state = load();
  if (command === "presence_set") {
    if (args.mode === "away" && !state.recipient) throw { kind: "invalid", message: "Choose your private iMessage chat first." };
    state.mode = args.mode === "away" ? "away" : "here";
    state.automatic = false;
    if (state.mode === "here") state.pending = 0;
  }
  if (command === "presence_configure") {
    state.recipient = args.chat ? { id: String(args.chat), name: "Your private iMessage chat" } : null;
    state.auto_after_minutes = Number(args.autoAfterMinutes);
  }
  // Stands in for the app's background loop, which sends while the window only reads.
  if ((command === "presence_state" || command === "presence_set") && state.mode === "away" && state.pending && !state.problem && !state.stopped) {
    const deliveries = JSON.parse(localStorage.getItem("yoke-mock-imessage-deliveries") ?? "[]");
    deliveries.push({ at: Date.now(), updates: state.pending, destination: state.recipient?.id });
    localStorage.setItem("yoke-mock-imessage-deliveries", JSON.stringify(deliveries));
    state.pending = 0;
    state.last_delivery = "Latest update copied to iMessage.";
  }
  localStorage.setItem(KEY, JSON.stringify(state));
  return state;
}
