// The in-app Claude or ChatGPT sign-in as a panel: the link to open, a code to paste back, a name
// for the account, and where it stands. Add agent shows it to save a new account; Settings →
// Accounts shows it to file a one-year token for an account already saved.
import { Link } from "lucide";
import { button, h } from "../dom";
import type { UiError } from "../logic";
import { failedWhileStopped } from "../stopLogic";
import { signinText, type HireBackend, type Signin } from "../addAgent";
import { icon } from "./icons";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface SigninPanelOptions {
  call: Call;
  backend: HireBackend;
  /** The saved account to file a token for; a new account when absent. */
  account?: string;
  /** Another of the person's Macs to sign in on, instead of this one. */
  host?: string;
  /** What a state says, in place of Add agent's words. */
  text?: (s: Signin) => string;
  /** The sign-in started (true) or ended (false). */
  onActive?: (active: boolean) => void;
  onSaved?: (s: Extract<Signin, { state: "saved" }>) => void;
  onSavedThere?: () => void;
}


/** Each backend, this Mac's and the other Macs', runs one sign-in at a time; the panel each belongs to now. */
const owners: { account: object | null; remote: object | null } = { account: null, remote: null };

export function signinPanel(o: SigninPanelOptions): { el: HTMLElement; begin: () => void; cancel: () => void; active: () => boolean } {
  const { call, backend } = o;
  /** This Mac's sign-in command `name`, or the other Mac's. */
  const on = o.host ? "remote" : "account";
  const cmd = (name: "start" | "poll" | "code" | "cancel") => `${on}_signin_${name}`;
  const panel = h("div", { class: "signin", role: "status" });
  const say = o.text ?? signinText;
  // One sign-in at a time; `gen` tells a late answer from an earlier one apart from the current.
  let gen = 0;
  let active = false;
  let timer: number | undefined;
  let polling = false;
  /** Polls in a row that failed; past `MAX_MISSES` the sign-in shows as failed. */
  let misses = 0;
  const MAX_MISSES = 5;
  const me = {};
  const settle = () => {
    if (owners[on] === me) owners[on] = null;
    const was = active;
    active = false;
    window.clearInterval(timer);
    timer = undefined;
    // Last, so what hears it finds `active()` already false.
    if (was) o.onActive?.(false);
  };
  /** Run a sign-in command and draw its answer, unless a newer sign-in or a cancel came since.
   * With `transient`, an error is skipped (the next poll asks again) instead of ending it. */
  const act = async (command: string, args: Record<string, unknown> = {}, transient = false) => {
    const mine = gen;
    let s: Signin;
    try {
      s = await call<Signin>(command, args);
      if (transient) misses = 0;
    } catch (e) {
      if (transient && ++misses < MAX_MISSES) return;
      // Told it ended, so it must end: stop a backend session that may still be running.
      if (transient && mine === gen && owners[on] === me) void call(cmd("cancel")).catch(() => {});
      s = { state: "failed", provider: backend, message: (e as UiError).message };
    }
    if (mine === gen && active && s && typeof s === "object" && "state" in s) draw(s);
  };
  const poll = () => {
    // The panel left the page mid-sign-in (a dialog closed, another tile chosen): stop it, so
    // nothing waits on a browser tab no one sees and no signed-in token is left unsaved. A newer
    // panel's sign-in is left alone.
    if (!panel.isConnected) {
      gen++;
      const mine = owners[on] === me;
      settle();
      if (mine) void call(cmd("cancel")).catch(() => {});
      return;
    }
    // One poll at a time, so an older answer can't land after a newer one.
    if (polling) return;
    polling = true;
    void act(cmd("poll"), {}, true).finally(() => (polling = false));
  };
  function begin() {
    gen++;
    settle();
    const mine = gen;
    active = true;
    o.onActive?.(true);
    owners[on] = me;
    misses = 0;
    shown = "";
    // Polling starts once the backend has the session, and only for this sign-in; a panel
    // removed while it started stops it at once.
    void act(cmd("start"), o.host ? { host: o.host } : { provider: backend, ...(o.account ? { account: o.account } : {}) }).then(() => {
      if (mine !== gen || !active) return;
      if (!panel.isConnected) return poll();
      timer = window.setInterval(poll, 1000);
    });
  }
  const cancel = () => {
    gen++;
    const mine = owners[on] === me;
    settle();
    if (mine) void call(cmd("cancel")).catch(() => {});
    shown = "";
    panel.replaceChildren();
  };

  /** What the panel shows now, so a poll with nothing new leaves typing and "Link copied" alone. */
  let shown = "";
  function draw(s: Signin) {
    const key = s.state === "open" ? `open ${s.url} ${s.code}` : s.state;
    if (key === shown && (s.state === "open" || s.state === "needs_name" || s.state === "starting")) return;
    shown = key;
    const note = h("p", { class: s.state === "failed" ? "notice" : "muted" }, say(s));
    const cancelBtn = button("Cancel", cancel, "btn");
    switch (s.state) {
      case "idle":
        settle();
        shown = "";
        return panel.replaceChildren();
      case "starting":
        return panel.replaceChildren(note, h("div", { class: "row" }, cancelBtn));
      case "open": {
        const copyLabel = document.createTextNode("Copy link");
        const copy = button([icon(Link, 14), copyLabel], () => {
          void navigator.clipboard.writeText(s.url).then(() => (copyLabel.data = "Link copied"), () => (copyLabel.data = "Couldn't copy"));
        }, "btn link-action");
        const open = button("Open in browser", () => void call("open_url", { url: s.url }).catch(() => (open.textContent = "Couldn't open: copy the link")), "btn primary");
        const parts: Node[] = [note];
        if (s.code) parts.push(h("p", { class: "device-code", "aria-label": "One-time code" }, s.code));
        parts.push(h("div", { class: "row" }, open, copy, cancelBtn));
        if (s.provider === "claude") {
          const code = h("input", { name: "signin-code", "aria-label": "Code from the sign-in page", autocomplete: "off", spellcheck: "false", placeholder: o.host ? "Code from the sign-in page" : "Code, if the page shows one" });
          const send = button("Send code", () => {
            if (!code.value.trim()) return code.focus();
            const mine = gen;
            void call(cmd("code"), { code: code.value }).then(
              () => {
                send.textContent = "Code sent";
                if (mine === gen && active) poll();
              },
              (e) => (send.textContent = failedWhileStopped(e, "Couldn't send: try again")),
            );
          }, "btn");
          parts.push(h("div", { class: "row" }, code, send));
        }
        return panel.replaceChildren(...parts);
      }
      case "needs_name": {
        // Polling goes on, only to notice the panel leaving the page (see `poll`).
        const label = h("input", { name: "signin-label", "aria-label": "Account name", autocomplete: "off", placeholder: "e.g. you@example.com" });
        const save = button("Save account", () => (label.value.trim() ? void act("account_signin_name", { label: label.value }) : label.focus()), "btn primary");
        return panel.replaceChildren(note, h("div", { class: "row" }, label, save, cancelBtn));
      }
      case "saved":
        settle();
        o.onSaved?.(s);
        return panel.replaceChildren(note);
      case "saved_there":
        settle();
        o.onSavedThere?.();
        return panel.replaceChildren(note);
      case "failed":
        settle();
        return panel.replaceChildren(note, h("div", { class: "row" }, button("Try again", begin, "btn")));
    }
  }

  return { el: panel, begin, cancel, active: () => active };
}
