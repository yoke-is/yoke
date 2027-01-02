// The lines Share and the host's chat show about a project's key, with Try again or Stop sharing.
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { keyLines, type RoomKey } from "../roomKeyLogic";

export interface KeyActs {
  retry: () => Promise<void>;
  stop: () => Promise<void>;
  render: () => void;
}

/** Projects whose Stop sharing was pressed once and waits for the second press. */
const confirming = new Set<string>();
/** Projects with a press under way. */
const busy = new Set<string>();

/** What `p`'s key needs said, or null. `error`: why the last press here failed. */
export function keyNotice(p: Project, key: RoomKey | null | undefined, acts: KeyActs, error?: string): HTMLElement | null {
  const lines = keyLines(key);
  if (!lines.some((l) => l.offer === "stop")) confirming.delete(p.id);
  if (!lines.length) return null;
  const press = (f: () => Promise<void>) => {
    if (busy.has(p.id)) return;
    busy.add(p.id);
    confirming.delete(p.id);
    acts.render();
    void f().finally(() => (busy.delete(p.id), acts.render()));
  };
  const control = (label: string, doing: string, purpose: string, f: () => void, cls: string) => {
    const b = button(busy.has(p.id) ? doing : label, f, cls);
    b.disabled = busy.has(p.id);
    return withContext(b, controlContext(purpose, p));
  };
  const stop = () =>
    confirming.has(p.id)
      ? h(
          "div",
          { class: "room-key-confirm" },
          h("p", {}, "Stop sharing for good? Everyone who joined is disconnected, and its links stop working."),
          control("Stop sharing", "Stopping…", `Stop sharing ${p.name} for good`, () => press(acts.stop), "btn danger room-key-stop-yes"),
          button("Cancel", () => (confirming.delete(p.id), acts.render()), "btn room-key-cancel"),
        )
      : control("Stop sharing…", "Stopping…", `Stop sharing ${p.name}, after asking once more`, () => (confirming.add(p.id), acts.render()), "btn room-key-stop");
  // One Try again covers every line: it goes on with all that stopped.
  const retry = lines.some((l) => l.offer === "retry");
  return h(
    "div",
    { class: "room-key", role: "status" },
    ...lines.map((l) => h("p", {}, l.text)),
    error ? h("p", { class: "room-key-error", role: "alert" }, error) : null,
    retry ? control("Try again", "Trying…", `Go on with changing ${p.name}'s key`, () => press(acts.retry), "btn room-key-retry") : null,
    lines.some((l) => l.offer === "stop") ? stop() : null,
  );
}
