// Settings → Accounts, below this Mac's accounts: the person's other Macs, how many Claude logins
// each has, and Sign in on each. Claude signs in there; Yoke shows its link here and never has the
// login. Read when Settings opens and after a sign-in: each read asks every Mac over SSH.
import { button, h } from "../dom";
import { plainSentence } from "../logic";
import { signinText, type Signin } from "../addAgent";
import { signinPanel } from "./signinPanel";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** One other Mac (the Rust `remote_signin::MacLogins`). */
export interface MacLogins {
  host: string;
  /** Its Claude logins, its own included. */
  logins: number;
  /** Why nobody can sign in there now. */
  problem?: string;
}

/** What a Mac's row says of its logins. */
export function loginsText(m: MacLogins): string {
  if (m.problem && m.logins === 0) return m.problem;
  const has = m.logins === 1 ? "One Claude login." : `${m.logins} Claude logins.`;
  return m.problem ? `${has} ${m.problem}` : has;
}

/** The panel's words for a sign-in on `host`, where they differ from this Mac's. */
export function macSigninText(host: string, s: Signin): string {
  if (s.state === "starting") return `Starting Claude's sign-in on ${host}…`;
  if (s.state === "open") return `Sign in with a Claude account ${host} doesn't have yet, then paste the code the page shows. Claude keeps the login on ${host}; Yoke never has it. To use another browser or profile, copy the link and paste it there.`;
  return signinText(s);
}

export function macLogins(call: Call): HTMLElement {
  const el = h("section", { class: "mac-logins" });
  el.hidden = true;
  let macs: MacLogins[] = [];
  let failure: string | null = null;
  /** The backend runs one sign-in at a time, so at most one row holds it. */
  let panel: { host: string; el: HTMLElement; cancel: () => void } | null = null;
  let signingIn = false;

  const signIn = (host: string) => {
    panel?.cancel();
    const p = signinPanel({ call, backend: "claude", host, text: (s) => macSigninText(host, s), onActive: (on) => { signingIn = on; draw(); }, onSavedThere: () => void read() });
    panel = { host, el: p.el, cancel: p.cancel };
    draw();
    p.begin();
  };

  const signInButton = (host: string) => {
    const b = button("Sign in to another Claude login", () => signIn(host), "btn mac-sign-in");
    b.setAttribute("aria-label", `Sign in to another Claude login on ${host}`);
    return b;
  };

  const draw = () => {
    el.hidden = macs.length === 0 && failure === null;
    el.replaceChildren(
      h("h2", {}, "Accounts on your other Macs"),
      h("p", { class: "help" }, "Each Mac has its own logins. Sign in to one there from here, once per account."),
      failure ? h("p", { class: "notice", role: "alert" }, failure) : "",
      h("ul", { class: "account-list" }, ...macs.map((m) =>
        h("li", { class: "account", "data-host": m.host },
          h("div", { class: "account-head" }, h("b", {}, m.host)),
          h("p", { class: "muted" }, loginsText(m)),
          panel?.host === m.host ? panel.el : null,
          m.problem || (signingIn && panel?.host === m.host) ? null : h("div", { class: "row" }, signInButton(m.host)),
        ))),
    );
  };

  const read = async () => {
    try {
      macs = (await call<MacLogins[] | null>("remote_logins")) ?? [];
      failure = null;
    } catch (e) {
      failure = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read the logins on your other Macs." });
    }
    draw();
  };
  void read();
  return el;
}
