import { appModals } from "./modal";
import { ChevronDown, CircleAlert, House, Smartphone } from "lucide";
import { render, state } from "../app";
import { availability, availabilitySettings, configureAvailability, setAvailability, retryAvailability } from "../availability";
import { button, focusKeyed, h } from "../dom";
import { icon } from "./icons";
import { closeOnPressOutside } from "./pressOutside";
import { browserGuest } from "../platform";
import "../availability.css";

/** The key of the button that opens the settings, which gets focus back when they close. */
const OPENS = "availability-settings";

// The settings open and close by the one call.
const close = () => void availabilitySettings();
closeOnPressOutside((t) => !availability.open || (t instanceof Element && !!t.closest(".availability")), () => availability.open && close());
// Capture, so Escape closes the settings before anything under them sees it. A window open over them has its own.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !availability.open || e.defaultPrevented || appModals('[aria-modal="true"], dialog[open]:not([aria-modal="false"])').length) return;
  e.preventDefault();
  e.stopPropagation();
  close();
}, true);
// Once the button's own press has drawn the settings, focus goes in with them.
document.addEventListener("click", (e) => {
  if (availability.open && e.target instanceof Element && e.target.closest(".availability > button")) document.querySelector<HTMLElement>(".availability-popover")?.focus({ preventScroll: true });
});

export function availabilityControl(owner = false): HTMLElement | null {
  const local = state.role === "host" && !browserGuest;
  if (!local && !owner) return null;
  const unavailable = "Here and Away use your own Mac’s Yoke and iMessage setup.";
  const value = local ? availability.value : null;
  const disabled = availability.busy || !value;
  const modes = h("span", { class: "availability-modes", role: "group", "aria-label": "Here or Away" });
  for (const mode of ["here", "away"] as const) {
    const word = mode === "here" ? "Here" : "Away";
    // A narrow app bar shows the icon in place of the word; the name stays in the label and tooltip.
    const b = button([h("span", { class: "mode-icon" }, icon(mode === "here" ? House : Smartphone, 12)), h("span", { class: "mode-word" }, word)], () => void setAvailability(mode));
    b.setAttribute("aria-label", word);
    b.setAttribute("aria-pressed", String(value?.mode === mode));
    b.title = !local ? unavailable : mode === "here" ? "Here: agents post in Yoke only" : "Away: also text you answers, and what needs you, through Plow";
    if (!local) b.setAttribute("aria-description", unavailable);
    b.disabled = disabled;
    modes.append(b);
  }
  if (!local) return h("span", { class: "availability" }, modes);
  // Away was pressed with no chat chosen yet.
  const choose = availability.choosingAway && !availability.open;
  const settings = button(icon(ChevronDown, 12), () => void availabilitySettings(), "availability-settings");
  settings.setAttribute("aria-label", "Here/Away settings");
  settings.setAttribute("aria-haspopup", "dialog");
  focusKeyed(settings, OPENS);
  settings.setAttribute("aria-expanded", String(availability.open));
  const problem = availability.error ?? value?.problem;
  const note = choose ? "Choose iMessage chat" : value?.stopped && value.mode === "away" ? "iMessage paused" : problem ? "iMessage needs attention" : value?.automatic ? "Automatically Away" : "";
  const wrap = h("span", { class: "availability" }, modes, settings,
    note ? button([problem && !choose ? icon(CircleAlert, 12) : null, note], () => void availabilitySettings(), problem && !choose ? "availability-note problem" : "availability-note") : null);
  if (choose) wrap.querySelector<HTMLElement>(".availability-note")!.title = "Away sends to your private iMessage chat. Choose it to go Away.";
  if (!availability.open) return wrap;
  const minutes = h("select", { "aria-label": "Automatically Away" });
  for (const [n, text] of [[0, "Never"], [5, "After 5 minutes"], [10, "After 10 minutes"], [30, "After 30 minutes"]] as const) {
    const option = h("option", { value: String(n) }, text);
    option.selected = n === value?.auto_after_minutes;
    minutes.append(option);
  }
  minutes.disabled = disabled;
  minutes.addEventListener("change", () => void configureAvailability(value?.recipient?.id ?? null, Number(minutes.value)));
  const dismiss = button("Close", () => { availability.open = availability.choosingAway = false; render(); }, "link");
  const popover = h("section", { class: "availability-popover", "aria-label": "Here/Away settings" },
    h("div", { class: "availability-heading" }, h("h3", {}, "Here / Away"), dismiss),
    h("p", {}, "Here keeps replies, updates and screenshots in Yoke."),
    h("p", {}, "Away also sends answers to your messages, and anything that needs you, to your iMessage chat through Plow. Routine updates stay in Yoke."),
    value?.routing ? h("p", { class: "availability-routing" }, value.recipient
      ? "When you write from iMessage, Here texts you a link to your message in Yoke, where the answer will appear, and Away texts the answer with its link. Writing in Yoke brings you back Here."
      : "When you write from iMessage, the answer appears in Yoke. Once you choose your private iMessage chat, Here texts you a link to your message in Yoke, and Away texts the answer with its link. Writing in Yoke brings you back Here.") : null,
    h("label", {}, "When an update goes unanswered", minutes),
    h("p", { class: "note" }, "A message you send in Yoke brings you back Here and resets the timer. Keep Yoke running while Away."),
    !value?.recipient ? h("p", { class: "note" }, "Automatic Away starts after you choose your private iMessage chat.") : null,
    h("h4", {}, "Your iMessage chat"),
    value?.recipient ? h("p", {}, value.recipient.name) : h("p", {}, "Choose your private chat with this Mac’s Plow line."),
    ...(availability.choices ?? []).map((dest) => {
      const chosen = dest.id === value?.recipient?.id;
      const b = button(chosen ? `Using ${dest.name}` : `Use ${dest.name}`, () => void configureAvailability(dest.id, value?.auto_after_minutes ?? 10), "btn");
      b.disabled = availability.busy || chosen;
      return b;
    }),
    availability.choicesError ? h("p", { class: "availability-error" }, availability.choicesError) : availability.choices?.length === 0 ? h("p", { class: "note" }, "No private chat found. Check Plow’s setup on this Mac.") : null,
    value?.pending ? h("p", { class: "note" }, `${value.pending} update${value.pending === 1 ? "" : "s"} since your last reply.`) : null,
    value?.last_delivery ? h("p", { class: "note" }, value.last_delivery) : null,
    problem ? h("p", { class: "availability-error" }, problem) : null,
    value?.can_retry ? button("Retry unsent copies", () => void retryAvailability(), "btn") : null,
    value?.stopped ? h("p", { class: "note" }, "Global Stop pauses iMessage copies.") : null,
    h("p", { class: "note" }, "Here stops future copies. Sent iMessages cannot be recalled."),
  );
  popover.setAttribute("role", "dialog");
  popover.tabIndex = -1;
  // A redraw hands focus to the same control, or back to the button once the settings close.
  focusKeyed(popover, "availability-popover", OPENS);
  for (const el of popover.querySelectorAll<HTMLElement>("button, select")) focusKeyed(el, `availability:${el.getAttribute("aria-label") ?? el.textContent}`, "availability-popover", OPENS);
  wrap.append(popover);
  return wrap;
}
