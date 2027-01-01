// "Troubleshoot": words to paste into Claude Code in Terminal when a project's agents aren't running.
// They say what is wrong and carry the diagnostics Report a problem shows, secrets already removed.
// Yoke's own words name no project, folder or Mac; the log lines in the diagnostics can, as they do there.
import { call } from "../app";
import { focusAgain, h } from "../dom";
import { closeX } from "./closeX";
import { controlInUse } from "./controlInUse";
import { copyButton } from "./copyButton";
import { modal } from "./modal";

const ASK = "Please find out why and help me fix it. Before you change or restart anything, tell me what it will do: starting these agents again can replace a saved one with a new one.";

/** The words for agents that never started again (`failed`) or are down. They are read on the Mac the
 *  agents are on, so with `otherMac` it is Yoke, and its diagnostics, that are somewhere else. `tried`
 *  is there when Yoke has Start agents: what the last press said, or null before one. */
type Trouble = { failed: boolean; otherMac: boolean; tried?: string | null };
export const troubleshootText = (o: Trouble, diagnostics: string): string => {
  const whose = o.otherMac ? "my project's agents on this Mac" : "my project's agents";
  const wrong = o.failed ? `Yoke couldn't start ${whose} again` : `${whose[0].toUpperCase()}${whose.slice(1)} aren't running`;
  return `I use Yoke, a Mac app that runs a team of coding agents for each project. ${wrong}${o.tried === undefined ? ", and Kitchen on their Mac is too old to restart them safely from Yoke." : o.tried === null ? "." : `. I pressed Start agents, and Yoke said: "${o.tried}"`}\n\n${ASK}\n\nDiagnostics from Yoke${o.otherMac ? ", which I run on another Mac" : " on this Mac"}:\n${diagnostics}`;
};

export function openTroubleshoot(o: Trouble) {
  const from = controlInUse();
  const copy = copyButton(() => text.textContent!, "Copy", 16);
  copy.disabled = true;
  const text = h("pre", { class: "diagnostics", tabindex: "0", "aria-label": "Text for Claude Code" }, "Collecting…");
  const close = () => {
    release(false);
    scrim.remove();
    if (from) focusAgain(from);
  };
  const x = closeX(close);
  const box = h("div", { class: "whats-new report troubleshoot", "aria-label": "Troubleshoot" },
    x,
    h("h2", {}, "Troubleshoot"),
    h("p", { class: "help" }, `Copy this and paste it into Claude Code in Terminal, opened in your project's folder${o.otherMac ? " on the Mac those agents are on" : ""}.`),
    h("div", { class: "troubleshoot-text" }, text, copy));
  const scrim = h("div", { class: "whats-new-scrim" }, box);
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  const release = modal(box, { escape: close });
  document.body.append(scrim);
  x.focus();
  const show = (diagnostics: string) => {
    text.textContent = troubleshootText(o, diagnostics);
    copy.disabled = false;
  };
  void call<{ diagnostics: string }>("report_preview").then((p) => show(p.diagnostics), () => show("(Yoke couldn't collect them.)"));
}
