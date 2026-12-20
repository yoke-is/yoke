// Settings > Agents: the weekly scan's recommended updates to agent instructions, each accepted or
// skipped by the person. Yoke applies nothing on its own (src-tauri/src/instruction_updates.rs).
import { keyedSettingsDetails } from "./settingsDetails";
import type { Call } from "./settings";

/** `instruction_updates`: one recommended update. */
export interface InstructionUpdate {
  id: string;
  scan: string;
  /** Where it goes, in words. */
  target: string;
  /** The exact text it replaces; null when it adds at the end. */
  replace: string | null;
  text: string;
  why: string;
  source: string;
  state: "pending" | "accepted" | "skipped";
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

function btn(label: string, onClick: () => void, aria: string): HTMLButtonElement {
  const b = h("button", { type: "button", "aria-label": aria }, label);
  b.addEventListener("click", onClick);
  return b;
}

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** The heading's count line: only updates still waiting count. */
export function waitingLine(updates: InstructionUpdate[]): string {
  const n = updates.filter((u) => u.state === "pending").length;
  if (n === 0) return "No recommended updates are waiting.";
  return `${n} recommended ${n === 1 ? "update" : "updates"} to your agents' instructions. Nothing changes until you accept one.`;
}

/** Weekly scan setup and reviewable recommendations. `defaultChanged` runs after an accept or undo
 *  that changed the instructions for new agents, so the editor above can show the new text. */
export function instructionUpdatesSection(call: Call, defaultChanged: () => void): HTMLElement {
  const el = h("div", { class: "instruction-updates" });
  el.hidden = true;
  let updates: InstructionUpdate[] = [];
  let status = "";
  // Empty until the host reports something to say; a Mac without the scan set up says nothing.
  let scanMessage = "";
  let busy = false;

  const act = async (cmd: string, u: InstructionUpdate, done: string) => {
    if (busy) return;
    busy = true;
    status = "";
    draw();
    try {
      updates = await call<InstructionUpdate[]>(cmd, { id: u.id });
      status = done;
      if (cmd !== "instruction_update_skip" && u.target === "Instructions for new agents") defaultChanged();
    } catch (e) {
      status = message(e);
    }
    busy = false;
    draw();
  };

  const row = (u: InstructionUpdate, i: number) => {
    const n = `update ${i + 1}`;
    const change = u.replace
      ? h("div", {}, h("p", { class: "help" }, "Replace:"), h("blockquote", {}, u.replace), h("p", { class: "help" }, "with:"), h("blockquote", {}, u.text))
      : h("div", {}, h("p", { class: "help" }, "Add:"), h("blockquote", {}, u.text));
    // Opened in the browser, never in this window; Yoke passes only web addresses.
    const source = /^https?:\/\//.test(u.source) ? btn(u.source, () => void call("open_url", { url: u.source }).catch(() => {}), `Open the source of ${n}`) : null;
    source?.classList.add("link");
    const decided = u.state === "accepted" ? "Accepted: applied." : u.state === "skipped" ? "Skipped." : null;
    const buttons =
      u.state === "pending"
        ? [btn("Accept", () => void act("instruction_update_accept", u, `Applied ${n} to ${u.target}.`), `Accept ${n}`), btn("Skip", () => void act("instruction_update_skip", u, `Skipped ${n}.`), `Skip ${n}`)]
        : [btn("Undo", () => void act("instruction_update_undo", u, u.state === "accepted" ? `Put back ${u.target} as it was before ${n}.` : `${n} is waiting again.`), `Undo ${n}`)];
    for (const b of buttons) b.disabled = busy;
    const item = h(
      "li",
      { class: u.state },
      h("p", {}, h("b", {}, u.target)),
      keyedSettingsDetails(`instruction-update:${u.id}`, "Review update", change,
        ...(u.why ? [h("p", { class: "help" }, `Why: ${u.why}`)] : []),
        ...(source ? [h("p", { class: "help" }, "Source: ", source)] : []),
        h("div", { class: "row" }, ...buttons)),
      decided ? h("p", { class: "muted" }, decided) : null,
    );
    if (u.state === "pending") item.querySelector("details")!.open = true;
    return item;
  };

  function draw() {
    el.hidden = updates.length === 0 && !scanMessage && !status;
    el.replaceChildren(
      h("h3", {}, "Weekly instructions review"),
      scanMessage ? h("p", { class: "help", "data-scan-status": "" }, scanMessage) : h("span"),
      h("p", { class: "help" }, waitingLine(updates)),
      h("ol", {}, ...updates.map(row)),
      status ? h("p", { class: "notice", role: "status" }, status) : h("span"),
    );
  }

  void (async () => {
    try {
      updates = (await call<InstructionUpdate[] | null>("instruction_updates")) ?? [];
      draw();
    } catch (e) {
      status = message(e);
      updates = [];
      draw();
      el.hidden = false;
    }
  })();
  void call<{ state: string; message: string }>("instruction_scan_status").then((scan) => {
    scanMessage = typeof scan?.message === "string" ? scan.message : "";
    draw();
  }).catch(() => {});
  draw();
  return el;
}
