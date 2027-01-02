// What a repair session (Fix with Claude) needs the person to press, asked in Yoke's own window: a
// change it may make only after a yes, or one of Yoke's own buttons, which it can't press itself.
import { listen } from "@tauri-apps/api/event";
import { call, showNotice, state } from "../app";
import type { UiError } from "../logic";
import { confirmDialog } from "./confirmDialog";
import { checkAndSay } from "./versionLabel";
import "./repairDialog.css";

type Button = "sign_in" | "install_claude" | "update_yoke";
type Ask = { id: string; project: string } & ({ kind: "start" } | { kind: "permissions" } | { kind: "button"; button: Button });

const BUTTONS: Record<Button, { title: string; detail: (project: string) => string; yes: string; run: () => Promise<unknown>; doing?: string; done?: string }> = {
  sign_in: {
    title: "Sign in to Claude?",
    detail: (project) => `Fix with Claude suggests this for ${project}'s agents. Claude's sign-in opens in Terminal, where Fix with Claude can't see it.`,
    yes: "Sign in to Claude",
    run: () => call("setup_install", { step: "sign_in" }),
  },
  install_claude: {
    title: "Install Claude Code?",
    detail: (project) => `Fix with Claude suggests this, because ${project}'s agents need it.`,
    yes: "Install Claude Code",
    doing: "Installing Claude Code…",
    done: "Claude Code is installed.",
    run: () => call("setup_install", { step: "claude" }),
  },
  update_yoke: {
    title: "Check for a Yoke update?",
    detail: (project) => `Fix with Claude suggests this for ${project}'s agents.`,
    yes: "Check for updates",
    run: checkAndSay,
  },
};

/** The dialog on screen, and the ask it shows. */
let up: { id: string; dismiss: () => void } | null = null;
/** The buttons pressed and still at work: none is offered again until it ends. */
const running = new Set<Button>();
/** The latest look at what waits: an older one that answers later is dropped. */
let looks = 0;

function show(ask: Ask) {
  const project = state.projects.find((p) => p.id === ask.project)?.name ?? "this project";
  const answer = async (yes: boolean) => {
    up = null;
    const taken = await call<boolean>("repair_answer", { id: ask.id, yes }).catch(() => false);
    // A question that no longer waited, or whose answer didn't arrive, runs nothing.
    if (yes && taken === true && ask.kind === "button") void run(ask.button);
    void refresh();
  };
  const press = ask.kind === "button" ? BUTTONS[ask.button] : null;
  const words = press
    ? { title: press.title, detail: press.detail(project), yes: press.yes }
    : ask.kind === "start"
      ? { title: `Start ${project}'s agents again?`, detail: "Fix with Claude is asking. They come back with the conversations they had.", yes: "Start agents" }
      : { title: `Make ${project}'s agent folder private again?`, detail: "Fix with Claude is asking. Only your user on this Mac will be able to open the folder Yoke keeps these agents in. Nothing inside it changes.", yes: "Make it private" };
  const dismiss = confirmDialog({
    ...words,
    look: "repair-ask",
    from: document.activeElement as HTMLElement | null,
    act: () => void answer(true),
    no: () => void answer(false),
  });
  if (dismiss) up = { id: ask.id, dismiss };
}

async function run(button: Button) {
  const { run, doing, done } = BUTTONS[button];
  running.add(button);
  if (doing) showNotice(doing);
  try {
    await run();
    if (done) showNotice(done);
    // Asked for again meanwhile: it has just been done.
    const again = (await call<Ask[]>("repair_asks").catch(() => [])).filter((a) => a.kind === "button" && a.button === button);
    await Promise.all(again.map((a) => call("repair_answer", { id: a.id, yes: false }).catch(() => {})));
  } catch (e) {
    showNotice(`That didn't work: ${(e as UiError).message ?? String(e)}`);
  }
  running.delete(button);
  void refresh();
}

async function refresh() {
  const look = ++looks;
  const asks = await call<Ask[]>("repair_asks").catch(() => null);
  if (look !== looks || !asks) return;
  // Everything was stopped, or the session ended: its question goes, answered no.
  if (up && !asks.some((a) => a.id === up!.id)) return up.dismiss();
  const next = asks.find((a) => a.kind !== "button" || !running.has(a.button));
  if (!up && next) show(next);
}

/** Shows each thing a repair session waits for, one at a time. */
export function watchRepairs() {
  void listen("repair-asks", () => void refresh());
  void refresh();
}
