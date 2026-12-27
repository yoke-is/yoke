// Settings > Your phone: pair Yoke on an iPhone with this Mac by QR code, see the
// phones that get its "waiting on you" alerts, and cut every paired phone off.
import { settingsHelp } from "./settingsDetails";
import { button, h } from "./dom";
import type { Call } from "./settings";

export interface Pairing {
  link: string;
  svg: string;
}

export interface Device {
  id: string;
  name: string;
  env: string;
  created: number;
}

/** Whether a pairing code has been made since the last unpair, and the phones that get alerts. */
export interface Phones {
  paired: boolean;
  devices: Device[];
  /** Why the list couldn't be read. */
  error: string | null;
  /** The pairing is on Yoke's test server; pairing again moves it to the live one. */
  test_server?: boolean;
}

const message = (e: unknown) => (e as { message?: string })?.message ?? String(e);

/** The QR code as an image: drawn from data, never inserted as markup. */
export function qrImage(svg: string): HTMLImageElement {
  return h("img", { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, class: "phone-qr", alt: "QR code for pairing your phone" });
}

/** How often the list is read while a code is up, and how long a code stays up. */
export const WATCH_MS = 3000;
export const SHOW_MS = 3 * 60_000;

/** The section, and a redraw for when the app drew: `who` may be another account by then. */
export function phoneSection(call: Call, who: () => { user_id: string; email: string } | null, now = () => Date.now()): { element: HTMLElement; redraw: () => void } {
  const el = h("section", { class: "phone" });
  let devices: Device[] = [];
  let paired = false;
  let testServer = false;
  let unpairing = false;
  let pairing: Pairing | null = null;
  let shownAt = 0;
  let pairingNow = false;
  let listError = "";
  /** The account signed in here when the phones were last listed: null for none, undefined until then. */
  let listedAs: string | null | undefined;
  const account = () => who()?.user_id ?? null;
  /** Which account a phone needs: the one that paired, since a phone's code opens that account's pairing. */
  const whose = () => {
    // Pairing takes a sign-in here too, so unpairing would only leave this Mac without one.
    if (!who()) return "To connect your iPhone to this Mac, sign in on both with the same Yoke account.";
    if (paired && listError) return "To connect your iPhone to this Mac, log in on the phone with the Yoke account that paired it. If that isn't the account signed in here, unpair all phones, then pair again.";
    const email = !listError && listedAs === account() ? who()?.email : "";
    return `To connect your iPhone to this Mac, log in on the phone with the same Yoke account as this Mac${email ? `: ${email}` : ""}.`;
  };
  let status = "";
  let watch: ReturnType<typeof setInterval> | null = null;

  const hide = () => {
    pairing = null;
    if (watch) clearInterval(watch);
    watch = null;
  };
  /** What the section shows; a read that leaves it as last drawn redraws nothing. */
  const shown = () => JSON.stringify([devices, paired, testServer, listError, whose(), status, !!pairing, pairingNow, unpairing]);
  let drawn = "";
  // One read at a time; one asked for meanwhile runs once the current one ends.
  let loading = false;
  let again = false;
  const load = async (): Promise<void> => {
    if (loading) {
      again = true;
      return;
    }
    loading = true;
    const before = new Set(devices.map((d) => d.id));
    const asked = account();
    try {
      const p = await call<Phones | null>("phone_devices");
      paired = !!p?.paired;
      testServer = paired && !!p?.test_server;
      devices = Array.isArray(p?.devices) ? p.devices : [];
      listError = p?.error ? `Can't list your phones: ${p.error}` : "";
    } catch (e) {
      listError = `Can't list your phones: ${message(e)}`;
    }
    listedAs = asked;
    loading = false;
    const added = pairing ? devices.filter((d) => !before.has(d.id)) : [];
    if (added.length) {
      hide();
      status = `Paired: ${added.map((d) => d.name).join(", ")}.`;
    }
    if (shown() !== drawn) draw();
    if (again) {
      again = false;
      await load();
    }
  };
  const pair = async () => {
    if (pairingNow || unpairing) return;
    pairingNow = true;
    const asked = account();
    draw();
    try {
      // A phone holds the relay from its code, so moving off the test server is a new pairing:
      // the old room is forgotten first, and the code is made on the live server.
      if (testServer) {
        await call("phone_unpair");
        testServer = false;
        devices = [];
        // Forgotten now, whether or not the new code comes.
        paired = false;
      }
      const made = await call<Pairing>("phone_pair");
      // The room exists now; knowing it here keeps the next read from redrawing the code.
      paired = true;
      status = "";
      if (watch) clearInterval(watch);
      watch = null;
      if (account() === asked) {
        pairing = made;
        shownAt = now();
        // Until a phone shows up: a code is the room key, so it stays up only briefly.
        watch = setInterval(() => {
          if (!el.isConnected || now() - shownAt >= SHOW_MS) {
            hide();
            draw();
          } else void load();
        }, WATCH_MS);
      } else {
        // Made for an account since signed out: whose phones these are is read again.
        void load();
      }
    } catch (e) {
      status = message(e);
    }
    pairingNow = false;
    draw();
  };
  const unpair = async () => {
    if (unpairing || pairingNow) return;
    unpairing = true;
    // A code on screen carries the key being forgotten.
    hide();
    draw();
    try {
      await call("phone_unpair");
      status = "Every phone is unpaired: none can reach this Mac until you pair one again.";
    } catch (e) {
      status = message(e);
    }
    unpairing = false;
    draw();
    await load();
  };

  function draw() {
    const pairButton = button(pairingNow ? "Making a code…" : testServer ? "Pair again on the live server" : "Pair iPhone", () => void pair(), "primary");
    pairButton.disabled = pairingNow || unpairing;
    const kids: (HTMLElement | null)[] = [
      h("h2", {}, "Your phone"),
      h("p", { class: "help" }, "Sealed through Yoke's server; phones can act on your projects."),
      settingsHelp("Follow your projects from Yoke on your iPhone: chats, the board, and an alert when an agent is waiting on you. The phone talks to this Mac through Yoke's server, sealed so the server can't read it."),
      h("p", { class: "help phone-account" }, whose()),
      testServer && !pairing
        ? h("p", { class: "notice" }, "Your phones are paired through Yoke's test server. To move them to the live server, pair again: it cuts off every paired phone until you scan the new code with Yoke on each one.")
        : null,
      status ? h("p", { class: "notice" }, status) : null,
      listError ? h("p", { class: "notice" }, listError) : null,
      pairing
        ? h(
            "div",
            { class: "phone-pair" },
            qrImage(pairing.svg),
            h("p", { class: "help" }, "Open Yoke on your iPhone, tap Scan the code and point it here: the Camera app can't pair. Keep the code to yourself: it opens your projects. It hides once your phone pairs, or in 3 minutes."),
            button("Hide code", () => {
              hide();
              draw();
            }),
          )
        : h("div", { class: "row" }, pairButton),
      paired || devices.length
        ? h(
            "div",
            { class: "phone-paired" },
            devices.length ? h("p", { class: "help" }, "Getting alerts:") : null,
            devices.length
              ? h("ul", { class: "phone-list" }, ...devices.map((d) => h("li", {}, h("span", {}, d.name))))
              : null,
            paired
              ? settingsHelp("Every phone that scanned this Mac's code can see and act on your projects, including one with alerts turned off. Unpairing cuts them all off; pair again to use one.")
              : null,
            paired ? h("p", { class: "help", id: "phone-unpair-help" }, "Unpair cuts off every phone.") : null,
            paired ? unpairButton() : null,
          )
        : null,
    ];
    el.replaceChildren(...kids.filter((k): k is HTMLElement => k !== null));
    drawn = shown();
  }

  function unpairButton() {
    const b = button(unpairing ? "Unpairing…" : "Unpair all phones", () => void unpair(), "danger");
    b.setAttribute("aria-describedby", "phone-unpair-help");
    b.disabled = unpairing || pairingNow;
    return h("div", { class: "row" }, b);
  }

  let drawnFor = account();
  const redraw = () => {
    if (account() === drawnFor) {
      if (shown() !== drawn) draw();
      return;
    }
    // Another account, or none: a code on screen is for the one before.
    drawnFor = account();
    hide();
    status = "";
    draw();
    void load();
  };
  draw();
  void load();
  return { element: el, redraw };
}
