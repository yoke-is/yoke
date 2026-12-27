// "Troubleshoot": words to paste into Claude Code in Terminal when a project's agents aren't running.
// They say what is wrong and carry the diagnostics Report a problem shows, secrets already removed.
// Nothing else goes in: no project, folder or Mac name, and none of kitchen's own error.
import { call } from "../app";
import { focusAgain, h } from "../dom";
import { closeX } from "./closeX";
import { controlInUse } from "./controlInUse";
import { copyButton } from "./copyButton";
import { modal } from "./modal";

const ASK = `Please find out why and help me fix it. Before you change or restart anything, tell me what it will do: \`kitchen open --resume\` can replace a saved agent with a new one.`;

/** The words for agents that never started again (`failed`) or are down, on this Mac or another. */
export const troubleshootText = (o: { failed: boolean; otherMac: boolean }, diagnostics: string): string => {
  const whose = o.otherMac ? "my project's agents on another Mac" : "my project's agents";
  const wrong = o.failed ? `Yoke couldn't start ${whose} again` : `${whose[0].toUpperCase()}${whose.slice(1)} aren't running`;
  return `I use Yoke, a Mac app that runs a team of coding agents for each project. ${wrong}, and this version of Yoke can't restart them safely yet.\n\n${ASK}\n\nDiagnostics from Yoke on this Mac:\n${diagnostics}`;
};

export function openTroubleshoot(o: { failed: boolean; otherMac: boolean }) {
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
    h("p", { class: "help" }, "Copy this and paste it into Claude Code in Terminal, opened in your project's folder."),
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
