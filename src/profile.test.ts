// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("./app", () => app);

const { escapeProfile, openProfile, ownPhoto, profileOverlay, resetProfile } = await import("./profile");
const { loadPerson, resetSignIn, shownName, signedInPerson, signOut } = await import("./signin");
const { h, keepingFocus } = await import("./dom");
const { stop } = await import("./stop");
const { drawn } = await import("./ringLogic");

const ANA = { user_id: "user_1", name: "Ana Lee", email: "ana@example.com", org: null, org_name: null };
type Person = typeof ANA & { ring?: string };

/** What the backend holds, and how it answers each command instead of doing it. */
let who: Person | null;
let photo: string | null;
let instead: Record<string, () => unknown>;
const edits = () => app.call.mock.calls.filter(([cmd]) => /^auth_(set|remove)_/.test(cmd));
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  who = { ...ANA };
  photo = null;
  instead = {};
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, args: Record<string, string> = {}) => {
    if (instead[cmd]) return instead[cmd]();
    if (cmd === "auth_person") return who;
    if (cmd === "auth_photo") return photo;
    if (cmd === "auth_set_name") return (who = { ...who!, name: args.name });
    if (cmd === "auth_set_ring") return (who = { ...who!, ring: args.ring });
    if (cmd === "auth_set_photo") photo = `data:image/jpeg;base64,${args.jpeg}`;
    if (cmd === "auth_remove_photo") photo = null;
    if (cmd === "auth_sign_out") return (who = null);
    return cmd.startsWith("auth_") ? who : null;
  });
  // The app redraws the window on render(): the account row, and the dialog over it.
  const root = h("div");
  document.body.replaceChildren(root);
  app.render.mockImplementation(() =>
    keepingFocus(() => root.replaceChildren(h("div", { class: "account" }, h("button", { class: "account-row" })), ...[profileOverlay()].filter((x) => x !== null))),
  );
  stop.state = null;
  resetSignIn();
  resetProfile();
  await loadPerson();
  await settle();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const field = () => dialog()!.querySelector<HTMLInputElement>("input:not([type=file])")!;
const buttons = () => [...dialog()!.querySelectorAll("button")].map((b) => b.textContent).filter(Boolean);
const press = (label: string) => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
const alerts = () => [...dialog()!.querySelectorAll("[role=alert]")].map((e) => e.textContent);
const shown = () => dialog()!.querySelector(".avatar")!;
const save = async () => {
  dialog()!.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  await settle();
};
async function open() {
  openProfile();
  await settle();
  app.render();
}

describe("the color", () => {
  const swatches = () => [...dialog()!.querySelectorAll<HTMLInputElement>(".profile-ring input[type=radio]")];
  const pick = (value: string) => {
    const s = swatches().find((x) => x.value === value)!;
    s.checked = true;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const other = (value: string) => {
    const o = dialog()!.querySelector<HTMLInputElement>("input[type=color]")!;
    o.value = value;
    o.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const ring = () => (shown() as HTMLElement).style.getPropertyValue("--ring");

  it("starts on the one people see, shows a new one at once, and saves only that", async () => {
    await open();
    const start = swatches().find((s) => s.checked)!.value;
    expect(ring()).toBe(drawn(start));
    const next = swatches().find((s) => !s.checked)!.value;
    pick(next);
    expect([ring(), swatches().filter((s) => s.checked).map((s) => s.value)]).toEqual([drawn(next), [next]]);
    expect(edits()).toEqual([]);
    await save();
    expect(edits()).toEqual([["auth_set_ring", { expectedUser: "user_1", ring: next }]]);
    expect([dialog(), signedInPerson()!.ring]).toEqual([null, next]);
  });

  it("takes any other color, but says why not green or one too pale", async () => {
    await open();
    other("#a61b1b");
    expect([ring(), swatches().some((s) => s.checked), alerts()]).toEqual(["#a61b1b", false, []]);
    other("#2a8f52");
    expect(alerts()).toEqual(["Green is for agents, so it's easy to tell who said what. Choose another color."]);
    expect(ring()).toBe("#a61b1b");
    other("#ffffaa");
    expect(alerts()).toEqual(["That color is too pale to see. Choose a darker one."]);
    await save();
    expect(edits()).toEqual([["auth_set_ring", { expectedUser: "user_1", ring: "#a61b1b" }]]);
  });

  it("is kept to save again when it couldn't be saved, and nothing changes meanwhile", async () => {
    await open();
    const before = signedInPerson()!.ring;
    other("#a61b1b");
    instead.auth_set_ring = () => { throw { kind: "account", message: "That color wasn't accepted. Try another." }; };
    await save();
    expect([alerts(), ring(), signedInPerson()!.ring]).toEqual([["That color wasn't accepted. Try another."], "#a61b1b", before]);
    // A new name goes first, and isn't sent again with the next Save.
    field().value = "Ana May";
    await save();
    expect(signedInPerson()!.name).toBe("Ana May");
    delete instead.auth_set_ring;
    await save();
    expect(edits().map(([cmd]) => cmd)).toEqual(["auth_set_ring", "auth_set_name", "auth_set_ring", "auth_set_ring"]);
    expect(dialog()).toBeNull();
  });

  it("comes with the profile once that has been read, even when the photo can't be", async () => {
    resetProfile();
    instead.auth_photo = () => {
      who = { ...who!, ring: "#a61b1b" };
      throw { kind: "account", message: "Your photo couldn't be loaded." };
    };
    expect(ownPhoto()).toBeNull();
    await settle();
    expect(signedInPerson()!.ring).toBe("#a61b1b");
  });
});

describe("the name", () => {
  it("opens on the name people see, ready to type over, and saves the new one", async () => {
    await open();
    expect([field().value, document.activeElement === field(), field().maxLength]).toEqual(["Ana Lee", true, 40]);
    field().value = "  ANA   Lee ";
    await save();
    expect(edits()).toEqual([["auth_set_name", { expectedUser: "user_1", name: "ANA Lee" }]]);
    expect(dialog()).toBeNull();
    expect(shownName(signedInPerson())).toBe("ANA Lee");
    expect(document.activeElement?.className).toBe("account-row");
  });

  it("stands in from the email until they set one, and changing only its capitals counts", async () => {
    who = { ...ANA, name: "", email: "drodio@example.com" };
    await loadPerson();
    await open();
    expect(field().value).toBe("drodio");
    field().value = "DROdio";
    await save();
    expect(edits()).toEqual([["auth_set_name", { expectedUser: "user_1", name: "DROdio" }]]);
    expect(shownName(signedInPerson())).toBe("DROdio");
  });

  it("left alone is not sent, so saving a photo never turns a stand-in into their name", async () => {
    who = { ...ANA, name: "" };
    photo = "data:old";
    await loadPerson();
    await open();
    press("Remove photo");
    await save();
    expect(edits()).toEqual([["auth_remove_photo", { expectedUser: "user_1" }]]);
    app.call.mockClear();
    await open();
    await save();
    expect([edits(), dialog()]).toEqual([[], null]);
  });

  it("can't be blank", async () => {
    await open();
    field().value = "   ";
    await save();
    expect([alerts(), edits()]).toEqual([["Enter a name."], []]);
  });

  it("the account kept differently is said, and one it wouldn't change keeps the dialog open", async () => {
    await open();
    field().value = "Ana [Owner]";
    instead.auth_set_name = () => ({ ...ANA, name: "Ana Owner" });
    await save();
    expect(document.querySelector(".toast")!.textContent).toBe("Your name was saved as Ana Owner");
    expect(shownName(signedInPerson())).toBe("Ana Owner");
    await open();
    field().value = "Ada";
    await save();
    expect(alerts()).toEqual(["Your name couldn't be changed. Try another."]);
    expect(field().value).toBe("Ada");
  });
});

describe("the photo", () => {
  /** A browser that can open a picture: happy-dom draws nothing. Files named "broken" don't open. */
  function opensPictures() {
    vi.stubGlobal("Image", class {
      src = "";
      naturalWidth = 40;
      naturalHeight = 20;
      decode = async () => { if (atob(this.src.split(",")[1]) === "broken") throw new Error("not a picture"); };
    });
    const g = { fillRect: vi.fn(), drawImage: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(g as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,SQUARE");
    return g;
  }
  async function choose(content: string, size = content.length) {
    const input = dialog()!.querySelector<HTMLInputElement>("input[type=file]")!;
    const file = Object.defineProperty(new File([content], "me.png", { type: "image/png" }), "size", { value: size });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(dialog()!.querySelector<HTMLButtonElement>("[type=submit]")!.disabled).toBe(false));
  }

  it("is the middle of the chosen picture, shown at once and sent only on Save", async () => {
    const g = opensPictures();
    await open();
    expect([shown().textContent, buttons()]).toEqual(["A", ["Upload photo", "Cancel", "Save"]]);
    await choose("a picture");
    expect(g.drawImage.mock.calls[0].slice(1)).toEqual([10, 0, 20, 20, 0, 0, 512, 512]);
    expect([shown().querySelector("img")!.getAttribute("src"), buttons()]).toEqual(["data:image/jpeg;base64,SQUARE", ["Change photo", "Remove photo", "Cancel", "Save"]]);
    expect([edits(), ownPhoto()]).toEqual([[], null]);
    await save();
    expect(edits()).toEqual([["auth_set_photo", { expectedUser: "user_1", jpeg: "SQUARE" }]]);
    expect([dialog(), ownPhoto()]).toEqual([null, "data:image/jpeg;base64,SQUARE"]);
  });

  it("that won't open says so and keeps what was there", async () => {
    opensPictures();
    photo = "data:old";
    await open();
    await choose("broken");
    expect(alerts()).toEqual(["That picture couldn't be opened. Try another."]);
    expect(shown().querySelector("img")!.getAttribute("src")).toBe("data:old");
    await save();
    expect(edits()).toEqual([]);
  });

  it("that is too large is refused before it is read", async () => {
    opensPictures();
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL");
    await open();
    await choose("a picture", 50_000_001);
    expect([alerts(), buttons()]).toEqual([["That picture is too large. Choose one under 50 MB."], ["Upload photo", "Cancel", "Save"]]);
    expect(read).not.toHaveBeenCalled();
    await choose("a picture", 50_000_000);
    expect([alerts(), read.mock.calls.length]).toEqual([[], 1]);
  });

  it("chosen over one that couldn't be loaded can be dropped without removing the one nobody saw", async () => {
    opensPictures();
    instead.auth_photo = () => { throw { kind: "account", message: "Your photo couldn't be loaded." }; };
    ownPhoto();
    await settle();
    await open();
    await choose("a picture");
    expect([alerts(), buttons()]).toEqual([[], ["Change photo", "Remove photo", "Cancel", "Save"]]);
    press("Remove photo");
    expect([alerts(), buttons()]).toEqual([["Your photo couldn't be loaded."], ["Upload photo", "Remove photo", "Cancel", "Save"]]);
    await save();
    expect(edits()).toEqual([]);
  });

  it("chosen while the saved one is still loading can be dropped without removing that one", async () => {
    opensPictures();
    let arrive!: (src: string) => void;
    instead.auth_photo = () => new Promise((r) => (arrive = r as typeof arrive));
    await open();
    await choose("a picture");
    press("Remove photo");
    expect(buttons()).toEqual(["Upload photo", "Cancel", "Save"]);
    await save();
    expect(edits()).toEqual([]);
    arrive("data:old");
    await settle();
    expect(ownPhoto()).toBe("data:old");
  });

  it("says why it isn't loaded while everything is stopped", async () => {
    stop.state = { stopped: true } as typeof stop.state;
    instead.auth_photo = () => { throw { kind: "stopped", message: "Everything is stopped." }; };
    ownPhoto();
    await settle();
    await open();
    expect(alerts()).toEqual(["Your photo isn't loaded while everything is stopped."]);
  });

  it("can be removed, and a chosen one can be dropped before it is saved", async () => {
    opensPictures();
    photo = "data:old";
    await open();
    press("Remove photo");
    expect([shown().textContent, ownPhoto()]).toEqual(["A", "data:old"]);
    await save();
    expect([edits(), ownPhoto()]).toEqual([[["auth_remove_photo", { expectedUser: "user_1" }]], null]);
    app.call.mockClear();
    await open();
    await choose("a picture");
    press("Remove photo");
    expect(buttons()).toEqual(["Upload photo", "Cancel", "Save"]);
    await save();
    expect(edits()).toEqual([]);
  });

  it("stays saved when the name after it is refused, and the next Save sends only the name", async () => {
    photo = "data:old";
    await open();
    press("Remove photo");
    field().value = "Ada";
    instead.auth_set_name = () => { throw { kind: "account", message: "That name wasn't accepted. Try another." }; };
    await save();
    expect([alerts(), ownPhoto(), field().value]).toEqual([["That name wasn't accepted. Try another."], null, "Ada"]);
    delete instead.auth_set_name;
    app.call.mockClear();
    await save();
    expect([edits(), dialog()]).toEqual([[["auth_set_name", { expectedUser: "user_1", name: "Ada" }]], null]);
  });

  it("that couldn't be loaded is said, can still be removed, and is asked for again on opening", async () => {
    instead.auth_photo = () => { throw { kind: "account", message: "Your photo couldn't be loaded." }; };
    ownPhoto();
    await settle();
    await open();
    expect([alerts(), buttons()]).toEqual([["Your photo couldn't be loaded."], ["Upload photo", "Remove photo", "Cancel", "Save"]]);
    press("Remove photo");
    expect([alerts(), buttons()]).toEqual([[], ["Upload photo", "Cancel", "Save"]]);
    await save();
    expect(edits()).toEqual([["auth_remove_photo", { expectedUser: "user_1" }]]);
    resetProfile();
    ownPhoto();
    await settle();
    await open();
    expect(alerts()).toEqual(["Your photo couldn't be loaded."]);
    press("Cancel");
    delete instead.auth_photo;
    photo = "data:old";
    await open();
    expect([alerts(), ownPhoto()]).toEqual([[], "data:old"]);
  });

  it("is read once for each sign-in, and never shows on another person's", async () => {
    let answer!: (src: string) => void;
    instead.auth_photo = () => new Promise((r) => (answer = r as typeof answer));
    ownPhoto();
    ownPhoto();
    const asked = () => app.call.mock.calls.filter(([cmd]) => cmd === "auth_photo").map(([, args]) => args.expectedUser);
    expect(asked()).toEqual(["user_1"]);
    await signOut();
    expect(ownPhoto()).toBeNull();
    const late = answer;
    who = { ...ANA, user_id: "user_2", name: "Ben" };
    await loadPerson();
    ownPhoto();
    late("data:ana");
    await settle();
    expect([ownPhoto(), asked()]).toEqual([null, ["user_1", "user_2"]]);
    answer("data:ben");
    await settle();
    expect(ownPhoto()).toBe("data:ben");
  });

  it("is asked for again when the same person signs out and back in", async () => {
    const { accountMenu } = await import("./components/accountMenu");
    const asked = () => app.call.mock.calls.filter(([cmd]) => cmd === "auth_photo").length;
    accountMenu();
    expect(asked()).toBe(1);
    await signOut();
    accountMenu();
    who = { ...ANA };
    await loadPerson();
    accountMenu();
    expect(asked()).toBe(2);
  });
});

describe("the dialog", () => {
  it("does nothing for anyone but the person it opened for", async () => {
    await open();
    field().value = "Ada";
    who = { ...ANA, user_id: "user_2", name: "Ben" };
    await loadPerson();
    expect([alerts(), dialog()!.querySelector("form, input")]).toEqual([["A different account is signed in now. Close this and try again."], null]);
    who = null;
    await loadPerson();
    expect(alerts()).toEqual(["You're signed out now. Close this, then log in again."]);
    expect(edits()).toEqual([]);
    expect(escapeProfile()).toBe(true);
    openProfile();
    expect(dialog()).toBeNull();
  });

  it("says plainly what failed, never the raw words, and shows when the sign-in itself ended", async () => {
    await open();
    field().value = "Ada";
    instead.auth_set_name = () => { throw { kind: "auth", message: "invalid_grant at https://clerk.example" }; };
    await save();
    expect(alerts()).toEqual(["Couldn't finish. Check your connection, then try again."]);
    instead.auth_set_name = () => { who = null; throw { kind: "auth", message: "signed out" }; };
    await save();
    expect(alerts()).toEqual(["You're signed out now. Close this, then log in again."]);
  });

  it("closes on Cancel, the X and Escape without saving, but not while it is saving", async () => {
    for (const leave of [() => press("Cancel"), () => dialog()!.querySelector<HTMLElement>(".dialog-x")!.click(), () => expect(escapeProfile()).toBe(true)]) {
      await open();
      field().value = "Ada";
      leave();
      expect(dialog()).toBeNull();
    }
    expect([edits(), escapeProfile()]).toEqual([[], false]);
    await open();
    expect(field().value).toBe("Ana Lee");
    field().value = "Ada";
    let finish!: (p: Person) => void;
    instead.auth_set_name = () => new Promise((r) => (finish = r as typeof finish));
    await save();
    expect(buttons()).toEqual(["Upload photo", "Cancel", "Saving…"]);
    expect(escapeProfile()).toBe(true);
    dialog()!.querySelector<HTMLElement>(".dialog-x")!.click();
    expect([dialog() === null, field().readOnly]).toEqual([false, true]);
    // Pressed again, it doesn't save twice, and opening it again keeps the one that is saving.
    await save();
    openProfile();
    expect([edits().length, field().value]).toEqual([1, "Ada"]);
    finish({ ...ANA, name: "Ada" });
    await settle();
    expect(dialog()).toBeNull();
  });

  it("keeps focus and what is typed when the window redraws, and hands focus to the name while Save is disabled", async () => {
    await open();
    const name = field();
    name.value = "Ada L";
    name.setSelectionRange(1, 1);
    app.render();
    expect([field() === name, document.activeElement === name, name.value, name.selectionStart]).toEqual([true, true, "Ada L", 1]);
    dialog()!.querySelector<HTMLElement>("[type=submit]")!.focus();
    app.render();
    expect(document.activeElement).toBe(dialog()!.querySelector("[type=submit]"));
    instead.auth_set_name = () => new Promise(() => {});
    await save();
    expect(document.activeElement).toBe(field());
  });
});
