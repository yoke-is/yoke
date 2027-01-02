// Link a device: the window both of a person's Macs show while the old one hands the new one their
// projects' keys. Each shows the same code, and nothing goes until Confirm is pressed on both.
import { button, focusKeyed, h, keepingFocus } from "../dom";
import { LIST_FAILED, WAITING, countWords, overWords, projectName, rowWords, spacedCode, type LinkSide, type LinkView } from "../linkDeviceLogic";
import { plainSentence } from "../logic";
import { closeX } from "./closeX";
import "./linkDevice.css";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const EVERY_MS = 1_000;
/** The longest name the Mac's side keeps (NAME_MAX in screen.rs). */
const NAME_MAX = "60";

let offered = false;
/** Whether this Yoke links devices: false until the Mac has said so. */
export const linkOffered = () => offered;

/** Asks once whether it does; `then` runs when it does. */
export async function readLinkOffer(call: Call, then: () => void) {
  offered = await call<boolean>("device_link_offered").catch(() => false);
  if (offered) then();
}

/** Settings' Devices, on the Mac that has the projects. */
export function devicesSection(open: () => void): HTMLElement | null {
  if (!offered) return null;
  return h("section", { class: "devices-section" },
    h("h3", {}, "Devices"),
    h("p", { class: "help" }, "Use Yoke on another Mac too: link it to get the projects you were invited to. Projects you run on this Mac stay here."),
    button("Link a device", open, "btn link-device-open"));
}

/** Opens the window, unless one is open. */
export function openLinkDevice(call: Call, side: LinkSide) {
  if (document.querySelector("dialog.link-device")) return;
  const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialog = h("dialog", { class: "link-device", "aria-labelledby": "link-device-title" });
  const card = h("section", { class: "link-device-card" });
  const name = focusKeyed(h("input", { type: "text", name: "device-name", maxlength: NAME_MAX, autocomplete: "off" }), "link-name");
  name.value = "My new Mac";
  name.addEventListener("input", () => {
    if (!error) return;
    error = null;
    draw();
  });
  let view: LinkView | null = null;
  let error: string | null = null;
  /** A press the Mac's side hasn't answered: the buttons but Cancel wait. */
  let pressing = false;
  let closed = false;
  let drawn = "";

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    // Nothing is handed over by a link closed before both Macs confirmed.
    void call("device_link_close").catch(() => {});
    if (dialog.open) dialog.close();
    dialog.remove();
    if (from?.isConnected) from.focus();
  };

  /** Runs one press and shows what it led to. A read that began before it doesn't count. */
  let turn = 0;
  const press = async (cmd: string, args?: Record<string, unknown>) => {
    if (pressing || closed) return;
    pressing = true;
    error = null;
    turn++;
    draw();
    try {
      take(await call<LinkView | null>(cmd, args));
    } catch (e) {
      error = plainSentence(call, e, { from: "Yoke", failed: "That didn't work. Try again." });
    }
    pressing = false;
    if (!closed) draw();
    // Opened after it was closed: the Mac's side is told again.
    else if (cmd === "device_link_open") void call("device_link_close").catch(() => {});
  };
  /** No link on the Mac's side any more, as after a sign-out: it shows as cancelled. */
  const take = (v: LinkView | null) => {
    if (v) view = v;
    else if (view) view = { ...view, code: null, over: view.over ?? "cancelled", link_again: false };
  };
  const read = async () => {
    if (pressing || closed || !view) return;
    const mine = ++turn;
    try {
      const v = await call<LinkView | null>("device_link_view");
      if (closed || pressing || mine !== turn) return;
      take(v);
    } catch {
      return;
    }
    draw();
  };

  const act = (label: string, key: string, f: () => void, cls: string) => {
    const b = focusKeyed(button(label, f, cls), key, "link-cancel");
    b.disabled = pressing;
    return b;
  };
  const cancel = (label = "Cancel") => focusKeyed(button(label, close, "btn"), "link-cancel");
  const actions = (...b: (HTMLElement | null)[]) => h("div", { class: "link-device-actions" }, ...b);
  const title = (words: string) => h("h2", { id: "link-device-title" }, words);
  const say = (words: string) => (words ? h("p", { class: "link-device-say" }, words) : null);
  const status = (words: string) => h("p", { role: "status" }, words);
  const naming = side === "new" ? "Link this Mac" : "Link a device";

  const waitingBody = (v: LinkView | null) => [
    closeX(close),
    title(naming),
    say(side === "new"
      ? "On your other Mac, open Yoke and choose Link a device: in Settings, or in the menu under your name."
      : "On your new Mac, open Yoke and choose “I already use Yoke on another Mac”, under the box for an invite link. Sign in there as yourself."),
    v ? status(v.unreached ? "Can't reach Yoke's server. Trying again…" : `${WAITING}…`) : null,
    actions(cancel(), !v && error ? act("Try again", "link-open", () => void press("device_link_open", { side }), "btn primary") : null),
  ];

  const codeShown = (code: string) => h("output", { class: "link-device-code", "aria-label": `Code ${[...code].join(" ")}` }, spacedCode(code));

  const codeBody = (code: string) => {
    const confirm = () => {
      const named = name.value.trim();
      if (side === "old" && !named) {
        error = "Give your new Mac a name.";
        draw();
        name.focus();
        return;
      }
      void press("device_link_confirm", { code, name: side === "old" ? named : "" });
    };
    return [
      closeX(close),
      title("Do both Macs show this code?"),
      codeShown(code),
      say("If your other Mac shows the same code, press Confirm on both. Nothing is copied until you have."),
      side === "old"
        ? h("label", { class: "link-device-name" }, h("span", {}, "Name for your new Mac"), name, h("span", { class: "link-device-say" }, "Each project's Owner sees it."))
        : null,
      actions(cancel(), act("They don't match", "link-mismatch", () => void press("device_link_mismatch", { code }), "btn"), act("Confirm", "link-confirm", confirm, "btn primary")),
    ];
  };

  const rows = (v: LinkView, over: boolean) => {
    if (!v.rows.length) return null;
    return focusKeyed(h("ul", { class: "link-device-rows", "aria-label": "Projects", tabindex: "0" }, ...v.rows.map((r, i) => {
      const w = rowWords(r, over, side);
      return h("li", {}, h("strong", {}, projectName(v.rows, i)), h("span", { class: w.tone }, w.text),
        w.retry ? act("Try again", `link-row-${i}`, () => void press("device_link_retry", { project: i }), "link") : null);
    })), "link-rows");
  };
  const listFailed = (v: LinkView, over: boolean) => !v.list_failed ? null
    : h("p", { class: "error", role: "alert" }, `${LIST_FAILED}. `, side === "new" && !over ? act("Try again", "link-list", () => void press("device_link_retry", { project: null }), "link") : null);

  const unmetBody = (v: LinkView) => [
    title(WAITING),
    v.code ? codeShown(v.code) : null,
    status("If it shows this same code, press Confirm there too. If it shows another, press Cancel. Nothing is copied until both are confirmed."),
    actions(cancel()),
  ];

  const copyingBody = (v: LinkView) => [
    title("Copying your projects"),
    say("Keep Yoke open on both Macs."),
    v.waiting ? status(WAITING) : null,
    countWords(v) ? h("p", { class: "link-device-count" }, countWords(v)) : null,
    listFailed(v, false),
    rows(v, false),
    actions(cancel()),
  ];

  const overBody = (v: LinkView) => {
    const w = overWords(v);
    return [
      closeX(close),
      title(w.title),
      w.say ? status(w.say) : null,
      countWords(v) ? h("p", { class: "link-device-count" }, countWords(v)) : null,
      listFailed(v, true),
      rows(v, true),
      actions(cancel("Close"), v.link_again ? act("Link again", "link-again", () => void press("device_link_again"), "btn primary") : null),
    ];
  };

  const draw = () => {
    const key = JSON.stringify([view, error, pressing]);
    if (key === drawn) return;
    drawn = key;
    const v = view;
    const scrolled = card.querySelector(".link-device-rows")?.scrollTop ?? 0;
    // Built in here: the name's field moves into the new body, and would lose focus before it is noted.
    keepingFocus(() => {
      const body: (HTMLElement | null)[] = !v ? waitingBody(null) : v.over ? overBody(v) : v.confirmed ? (v.met ? copyingBody(v) : unmetBody(v)) : v.code ? codeBody(v.code) : waitingBody(v);
      if (error) body.splice(-1, 0, h("p", { class: "error", role: "alert" }, error));
      card.replaceChildren(...body.filter((x) => x !== null));
    });
    const list = card.querySelector(".link-device-rows");
    if (list) list.scrollTop = scrolled;
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    // While projects are being copied, only Cancel itself stops it.
    if (!view?.confirmed || view.over) close();
  });
  dialog.append(card);
  document.body.append(dialog);
  dialog.showModal();
  const timer = setInterval(() => void read(), EVERY_MS);
  void press("device_link_open", { side });
}
