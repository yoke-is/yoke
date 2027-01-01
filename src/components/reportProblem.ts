// "Report a problem": a ticket to yoke.is/support. The diagnostics box shows the exact text that will be
// sent (version, OS and the recent log, with all but what is known to be safe hidden), and unticking it sends none of it.
import { call, render } from "../app";
import { button, focusAgain, h } from "../dom";
import { GUEST_DM } from "../help";
import { closeX } from "./closeX";
import { controlInUse } from "./controlInUse";
import { browserGuest } from "../platform";

type Preview = { version: string; os: string; diagnostics: string };
/** A ticket yoke.is took: its link, and whether there was no room for the diagnostics sent with it. */
export type Sent = { url: string; diagnostics_dropped: boolean };
type State = { el: HTMLElement; preview: Preview | null | "failed"; sending: boolean; sent: Sent | null; error: string };

export const EMAIL_KEY = "yoke.report.email";
export const SUPPORT_URL = "https://yoke.is/support/";
const ERRORS: Record<string, string> = {
  invalid_email: "That doesn't look like a complete email address.",
  subject_and_message_required: "Add a subject and say what happened.",
  message_too_long: "That message is too long (8,000 characters at most).",
  rate_limited: "Too many reports just now. Wait a minute and try again.",
  tickets_full: "yoke.is can't take reports right now. Email hello@yoke.is instead.",
  network: "Couldn't reach yoke.is. Check your connection and try again.",
};
export const errorText = (e: unknown) => {
  const kind = e && typeof e === "object" && "kind" in e ? String((e as { kind: unknown }).kind) : "";
  return ERRORS[kind] ?? "That didn't go through. Please try again in a few minutes.";
};

/** What follows the news that a ticket was sent, when its diagnostics weren't kept. */
export const droppedText = (sent: Sent) => (sent.diagnostics_dropped ? " There was no room for the diagnostics, so only your message was kept." : "");

let state: State | null = null;
/** The control that opened the dialog, which gets focus back when it closes. */
let opener: HTMLElement | null = null;
/** The project whose agents Yoke couldn't start, when the report is about that. */
let repair: string | null = null;

/** The same after Yoke couldn't start `project`'s agents. The box then holds only a fixed list of facts
 *  (`report` in src-tauri/src/repair_context.rs), which the person can change before sending. */
export function openRepairReport(project: string) {
  if (!browserGuest && !state) repair = project;
  openReport();
}

// The web app can't collect diagnostics or send a report, so there it opens the support form on
// yoke.is in a new tab. It opens straight from the click (not through the bridge's open_url, which
// awaits first) so the browser counts it as the person's own and doesn't block it.
// `sendDm` opens a direct message instead, offered to someone invited to a project from its Help.
export function openReport(sendDm: (() => void) | null = null) {
  if (browserGuest) return void window.open(SUPPORT_URL, "_blank", "noopener,noreferrer");
  if (state) return;
  const s: State = { el: build(sendDm), preview: null, sending: false, sent: null, error: "" };
  state = s;
  opener = controlInUse();
  render();
  const [email, subject] = ["email", "subject"].map((name) => s.el.querySelector<HTMLInputElement>(`[name=${name}]`)!);
  (email.value ? subject : email).focus();
  // Results from a dialog that was closed (and maybe reopened) since are dropped.
  void call<Preview>("report_preview", repair ? { repair } : {}).then(
    (p) => state === s && ((s.preview = p), fill(s.el, p.diagnostics), draw()),
    () => state === s && ((s.preview = "failed"), (s.error = "Couldn't collect diagnostics; you can still send the report without them."), draw()),
  );
}

// A send in flight finishes in view, so its result (the ticket link, or why it failed) isn't lost.
function close() {
  if (state?.sending) return;
  state = null;
  repair = null;
  const back = opener;
  opener = null;
  render();
  // Unless what closed it moved focus on purpose.
  if (back && (!document.activeElement || document.activeElement === document.body)) focusAgain(back);
}

/** The box a repair report's facts are changed in; null in any other report. */
const editable = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>("textarea.diagnostics");
function fill(el: HTMLElement, text: string) {
  const box = editable(el);
  if (box) box.value = box.defaultValue = text;
}

const field = (label: string, input: HTMLElement) => h("label", { class: "field" }, label, input);

function build(sendDm: (() => void) | null): HTMLElement {
  const email = h("input", { name: "email", type: "email", autocomplete: "email", maxlength: "254" });
  email.value = localStorage.getItem(EMAIL_KEY) ?? "";
  const subject = h("input", { name: "subject", maxlength: "200" });
  const message = h("textarea", { name: "message", rows: "5", maxlength: "8000" });
  const include = h("input", { type: "checkbox", name: "include" });
  include.checked = true;
  include.addEventListener("change", () => draw());
  const dm = sendDm ? h("p", { class: "report-dm" }, GUEST_DM, " ", button("Send DM", () => (close(), sendDm()), "btn")) : null;
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "form",
      { class: "whats-new report", role: "dialog", "aria-modal": "true", "aria-label": "Report a problem" },
      closeX(close),
      h("h2", {}, "Report a problem"),
      h("p", { class: "help" }, "A person at Yoke reads every report and replies by email."),
      dm,
      field("Your email", email),
      field("Subject", subject),
      field("What happened?", message),
      h("label", { class: "check" }, include, repair ? "Include diagnostics. You can change them before you send." : "Include diagnostics"),
      // The server takes 60 KB: this many characters always fit, so none is cut off after Send.
      repair ? h("textarea", { class: "diagnostics", rows: "10", maxlength: "15000", spellcheck: "false", "aria-label": "Diagnostics that will be sent" }, "Collecting…") : null,
      h("pre", { class: "diagnostics", "aria-label": "Diagnostics that will be sent" }),
      h("p", { class: "status", role: "status" }),
      h("div", { class: "actions" }, button("Cancel", close, "btn"), h("button", { type: "submit", class: "btn primary" }, "Send report")),
    ),
  );
  scrim.addEventListener("click", (e) => {
    const box = editable(scrim);
    if (box && box.value !== box.defaultValue) e.stopImmediatePropagation();
  });

  // A click outside closes only a form with nothing typed yet, or one that was sent.
  scrim.addEventListener("click", (e) => e.target === scrim && (state?.sent || (!subject.value.trim() && !message.value.trim())) && close());
  const form = scrim.querySelector("form")!;
  // Leaving for a message would drop what is typed here.
  form.addEventListener("input", () => dm && (dm.hidden = !!(subject.value.trim() || message.value.trim())));
  // Enter in a field would send a repair report: only its Send button does.
  if (repair) form.addEventListener("keydown", (e) => e.key === "Enter" && e.target instanceof HTMLInputElement && e.preventDefault());
  form.addEventListener("submit", (e) => (e.preventDefault(), void send(email.value.trim(), subject.value, message.value, include.checked)));
  return scrim;
}

function draw() {
  if (!state) return;
  const { el, preview, sending, sent, error } = state;
  if (sent) return drawSent(el, sent);
  const include = el.querySelector<HTMLInputElement>("input[name=include]")!;
  const pre = el.querySelector("pre")!;
  // Besides the form, this box is everything sent: the version always, the rest only when ticked.
  if (preview === "failed") {
    include.checked = false;
    include.disabled = true;
  }
  pre.textContent = !preview ? "Collecting…" : preview === "failed" ? "(no diagnostics)" : include.checked ? preview.diagnostics : `Yoke ${preview.version} (no diagnostics)`;
  const box = editable(el);
  if (box) {
    box.hidden = !include.checked;
    box.readOnly = !preview || sending;
    pre.hidden = !box.hidden;
  }
  // Sending waits for the preview, so what goes is what the box showed.
  el.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled = !preview || sending;
  const status = el.querySelector(".status")!;
  status.className = `status${error ? " error" : ""}`;
  status.replaceChildren(error || (sending ? "Sending…" : ""));
}

/** Once sent, the dialog is only that news and its X. The status line stays mounted, so a screen reader
 *  hears it change, and takes focus from the form: on the X, a held Enter would close the dialog. */
function drawSent(el: HTMLElement, sent: Sent) {
  const form = el.querySelector("form")!;
  if (form.classList.contains("sent")) return;
  form.classList.add("sent");
  const status = form.querySelector<HTMLElement>(".status")!;
  for (const part of [...form.children]) if (part !== status && !part.matches(".dialog-x")) part.remove();
  status.className = "status";
  status.tabIndex = -1;
  status.replaceChildren("Sent. We'll reply by email and on ", button("your ticket's page", () => void call("open_url", { url: sent.url }), "link"), ".", droppedText(sent));
  status.focus();
}

async function send(email: string, subject: string, message: string, include: boolean) {
  const s = state;
  if (!s || s.sending || !s.preview) return;
  s.sending = true;
  s.error = "";
  draw();
  const diagnostics = include && s.preview && s.preview !== "failed" ? (editable(s.el)?.value ?? s.preview.diagnostics) : null;
  try {
    const sent = await call<Sent>("report_send", { report: { email, subject, message, diagnostics } });
    localStorage.setItem(EMAIL_KEY, email);
    s.sent = sent;
  } catch (e) {
    s.error = errorText(e);
  }
  s.sending = false;
  if (state === s) draw();
}

/** Escape, from the app's one Escape handler (shortcuts.ts): true when the report was open.
 *  A report being sent stays open but still takes the key, so nothing beneath it closes. */
export function escapeReport(): boolean {
  if (!state) return false;
  close();
  return true;
}

export function reportModal(): HTMLElement | null {
  if (!state) return null;
  draw();
  return state.el;
}
