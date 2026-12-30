// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatMarkdownCases, chatMarkdownShape } from "../chatMarkdownShape";

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
const state = { role: "host", selected: "P", joined: [] as { room: string }[] };
vi.mock("../app", () => ({ call, state }));

describe("links in chat messages", () => {
  it("make a reply's bare URLs and Markdown links open in the default browser", async () => {
    const { markdown } = await import("./markdownView");
    const [p] = markdown("Pushed: https://github.com/yoke-is/yoke/pull/13. Notes in [the doc](https://x.test/doc).");
    const links = [...p.querySelectorAll<HTMLElement>('[role="link"]')];
    expect(links.map((a) => [a.querySelector(".pr-label")?.textContent ?? a.textContent, a.dataset.href])).toEqual([
      ["https://github.com/yoke-is/yoke/pull/13", "https://github.com/yoke-is/yoke/pull/13"],
      ["the doc", "https://x.test/doc"],
    ]);
    // Never an href the webview could follow in this window.
    expect(links.every((a) => !a.hasAttribute("href"))).toBe(true);
    links[0].click();
    expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/13" });
  });

  it("draw a long address in short, keeping the whole of it for a copy, on hover and to open", async () => {
    const { markdown } = await import("./markdownView");
    const long = "https://docs.example.com/guides/getting-started/installing-on-a-mac?from=chat";
    const pull = "https://github.com/some-long-organization/some-long-repository/pull/1234";
    const [p] = markdown(`See ${long}, [${long}](${long}), [the long guide to installing it on a Mac](${long}), [${long}](https://evil.example/), yoke.is and ${pull}.`);
    const drawn = [...p.querySelectorAll<HTMLElement>('[role="link"]')].map((a) => [[...a.childNodes].filter((n) => !(n instanceof HTMLElement && n.className === "link-unseen")).map((n) => n.textContent).join(""), a.title]);
    expect(drawn.slice(0, 5)).toEqual([
      ["docs.example.com/guides/getting-started/", long],
      ["docs.example.com/guides/getting-started/", long],
      ["the long guide to installing it on a Mac", long],
      [long, "https://evil.example/"],
      ["yoke.is", "https://yoke.is"],
    ]);
    expect(p.querySelector(".pr-label")!.textContent, "a pull request keeps its pill").toBe(pull);
    const [first] = p.querySelectorAll<HTMLElement>("a");
    expect(first.textContent).toBe(long);
    first.click();
    expect(call).toHaveBeenLastCalledWith("open_url", { url: long });
  });

  it("open a bare domain such as yoke.is at its https address", async () => {
    const { markdown } = await import("./markdownView");
    const [p] = markdown("Live on yoke.is now.");
    const a = p.querySelector<HTMLElement>("a");
    expect([a?.textContent, a?.dataset.href]).toEqual(["yoke.is", "https://yoke.is"]);
    a?.click();
    expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://yoke.is" });
  });
});

describe("links to a document in the project's folder", () => {
  const PATH = "/Users/ada/site/docs/autonomy-by-role-evaluation.md";
  const drawn = async (text: string) => {
    const { markdown } = await import("./markdownView");
    const at = document.createElement("div");
    at.append(...markdown(text, undefined, undefined, "", undefined, "P"));
    document.body.append(at);
    return at;
  };
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  afterEach(() => {
    dialog()?.querySelector<HTMLElement>(".doc-close")?.click();
    document.body.replaceChildren();
    state.role = "host";
    state.joined = [];
    call.mockImplementation(async () => null);
  });

  it("open the document in Yoke, drawn as Markdown, and give focus back when it closes", async () => {
    call.mockImplementation(async (cmd) => (cmd === "document_read" ? { name: "autonomy-by-role-evaluation.md", text: "# Verdict\n\n- one\n\n<b>raw</b>" } : null));
    const at = await drawn(`See [the evaluation](${PATH}).`);
    expect(at.textContent).toBe("See the evaluation.");
    const link = at.querySelector<HTMLElement>('[role="link"]')!;
    expect([link.tabIndex, link.hasAttribute("href")]).toEqual([0, false]);
    link.focus();
    link.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(call).toHaveBeenLastCalledWith("document_read", { id: "P", path: PATH });
    await vi.waitFor(() => expect(dialog()?.querySelector("li")?.textContent).toBe("one"));
    expect(dialog()!.getAttribute("aria-label")).toBe("autonomy-by-role-evaluation.md");
    expect(dialog()!.querySelector(".doc-body b")).toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(link);
  });

  it.each(["notes.txt", "src/app.ts"])("shows a file that isn't Markdown (%s) as written", async (path) => {
    call.mockImplementation(async () => ({ name: path.split("/").pop(), text: "*as is*" }));
    const at = await drawn(`[notes](${path})`);
    at.querySelector<HTMLElement>('[role="link"]')!.click();
    await vi.waitFor(() => expect(dialog()?.querySelector(".doc-body pre")?.textContent).toBe("*as is*"));
  });

  it.each([
    ["docs/plan.md", "docs/details.md"],
    ["plan.md", "details.md"],
    ["/Users/ada/site/docs/plan.md", "/Users/ada/site/docs/details.md"],
  ])("in an opened document (%s) are read from that document's folder", async (opened, nested) => {
    call.mockImplementation(async (cmd) => (cmd === "document_read" ? { name: "plan.md", text: "[details](details.md) [other](/Users/ada/site/other.md)" } : null));
    const at = await drawn(`[plan](${opened})`);
    at.querySelector<HTMLElement>('[role="link"]')!.click();
    await vi.waitFor(() => expect(dialog()?.querySelectorAll('.doc-body [role="link"]').length).toBe(2));
    const [details, other] = dialog()!.querySelectorAll<HTMLElement>('.doc-body [role="link"]');
    details.click();
    expect(call).toHaveBeenLastCalledWith("document_read", { id: "P", path: nested });
    other.click();
    expect(call).toHaveBeenLastCalledWith("document_read", { id: "P", path: "/Users/ada/site/other.md" });
    for (const close of document.querySelectorAll<HTMLElement>(".doc-close")) close.click();
  });

  it("say why a document can't be shown, in the core's words", async () => {
    call.mockImplementation(async (cmd) => {
      if (cmd === "document_read") throw { kind: "refused", message: "There is no such document in the project's folder." };
      return null;
    });
    const at = await drawn("[gone](docs/gone.md)");
    at.querySelector<HTMLElement>('[role="link"]')!.click();
    await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("There is no such document in the project's folder."));
  });

  it("show nothing of a document that arrives after its dialog closed", async () => {
    let answer = (_: unknown) => {};
    call.mockImplementation(() => new Promise((r) => (answer = r)));
    const at = await drawn("[plan](docs/plan.md)");
    at.querySelector<HTMLElement>('[role="link"]')!.click();
    dialog()!.querySelector<HTMLElement>(".doc-close")!.click();
    answer({ name: "plan.md", text: "late" });
    await new Promise((r) => setTimeout(r, 0));
    expect(dialog()).toBeNull();
    expect(document.body.textContent).not.toContain("late");
  });

  it("tell a guest it isn't shared, ask for nothing, and don't show where it is", async () => {
    state.joined = [{ room: "elsewhere" }, { room: "P" }];
    call.mockClear();
    const at = await drawn(`See [the evaluation](${PATH}).`);
    expect(at.textContent).toBe("See the evaluation (not shared with you).");
    expect(at.innerHTML).not.toContain("/Users/ada");
    expect(at.querySelector('[role="link"]')).toBeNull();
    at.querySelector<HTMLElement>(".doc-unshared")!.click();
    expect(call).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });
});

describe("images in persisted chat Markdown", () => {
  it("shows embedded reply images and enlarges them without opening a URL", async () => {
    const { markdown } = await import("./markdownView");
    const src = "data:image/png;base64,aGVsbG8=";
    const p = document.createElement("div");
    p.append(...markdown(`Choose A:\n![Option A](${src})`));
    document.body.append(p);
    try {
      expect(p.querySelector("img")?.getAttribute("src")).toBe(src);
      expect(p.querySelector("img")?.alt).toBe("Option A");
      p.querySelector<HTMLButtonElement>(".message-image")!.click();
      const dialog = document.querySelector<HTMLDialogElement>(".image-dialog")!;
      expect(dialog.querySelector("img")?.src).toBe(src);
      dialog.querySelector<HTMLButtonElement>("button")!.click();
      expect(document.querySelector(".image-dialog")).toBeNull();
    } finally {
      p.remove();
      document.querySelector(".image-scrim")?.remove();
    }
  });

  it("never loads remote, local-path, SVG or executable images", async () => {
    const { markdown } = await import("./markdownView");
    for (const src of ["https://tracker.test/a.png", "/private/tmp/a.png", "file:///etc/passwd", "data:image/svg+xml;base64,PHN2Zz4=", "javascript:alert(1)"]) {
      expect(markdown(`![Option](${src})`).some((p) => p.querySelector("img"))).toBe(false);
    }
  });
});

it("groups adjacent labeled choices while keeping prose between separate groups", async () => {
  const { markdown } = await import("./markdownView");
  const image = (label: string) => `![${label}](data:image/png;base64,YQ==)`;
  const nodes = markdown(image("A")+"\n\n"+image("B")+"\n\nWhy these differ.\n\n"+image("C"));
  expect(nodes[0].className).toBe("image-choices");
  expect(nodes[0].querySelectorAll(".message-image")).toHaveLength(2);
  expect(nodes[0].textContent).toBe("AB");
  expect(nodes[1].textContent).toBe("Why these differ.");
  expect(nodes[2].className).toBe("message-media");
});

describe("Markdown tables", () => {
  it("renders header and body cells with safe inline formatting and escaped pipes", async () => {
    const { markdown } = await import("./markdownView");
    const host = document.createElement("div");
    host.append(...markdown("Summary:\n| Moment | Details |\n| :--- | ---: |\n| **Decision** | `a\\|b` |\n| <img src=x onerror=alert(1)> | [Read](https://example.test) |\n\nAfter."));
    expect([...host.querySelectorAll("th")].map(e => e.textContent)).toEqual(["Moment", "Details"]);
    expect(host.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(host.querySelector("td strong")?.textContent).toBe("Decision");
    expect(host.querySelector("td code")?.textContent).toBe("a|b");
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("td a")?.getAttribute("data-href")).toBe("https://example.test");
    expect(host.lastElementChild?.textContent).toBe("After.");
  });
});

describe("ARCI letters in chat messages", () => {
  it("draw [A], [R], [C] and [I] as coloured squares, and the chat's own pills still find the mention", async () => {
    const { markdown } = await import("./markdownView");
    const { withArci } = await import("./arciPill");
    const { h } = await import("../dom");
    // Stands in for the chat's decorator, which turns a known @handle into a mention.
    const mentions = (t: string) => t.split(/(@ana)/).map((part) => (part === "@ana" ? h("span", { class: "mention" }, part) : part));
    const [p] = markdown("[A] @ana owns it, [R] @eng1 builds it. [C] @ops were you aware? [I] @app **[C] @x** not in `[R] @code`, nor [A] ship [B] wait", withArci(mentions));
    const pills = [...p.querySelectorAll<HTMLElement>(".arci")];
    expect(pills.map((x) => [x.textContent, x.className, x.title])).toEqual([
      ["A", "arci arci-a", "Accountable"],
      ["R", "arci arci-r", "Responsible"],
      ["C", "arci arci-c", "Consulted"],
      ["I", "arci arci-i", "Informed"],
      ["C", "arci arci-c", "Consulted"],
    ]);
    expect(p.querySelector(".arci-a")?.nextSibling?.textContent).toBe(" ");
    expect(p.querySelector(".mention")?.textContent).toBe("@ana");
    expect(p.textContent).toContain("[R] @code");
    expect(p.textContent).toContain("[A] ship [B] wait");
  });

  it("aren't drawn outside chat: markdown alone keeps the text", async () => {
    const { markdown } = await import("./markdownView");
    const [p] = markdown("[A] @ana in release notes");
    expect(p.querySelector(".arci")).toBeNull();
  });
});

describe("the chat Markdown cases the shared item page draws too", () => {
  it("are each well formed, and say why wherever the page draws one differently", () => {
    for (const c of chatMarkdownCases as unknown as Record<string, unknown>[]) {
      expect(Object.keys(c).filter((k) => !["name", "text", "shape", "sharedPage"].includes(k)), String(c.name)).toEqual([]);
      const strings = (xs: unknown) => Array.isArray(xs) && xs.length > 0 && xs.every((x) => typeof x === "string");
      expect([typeof c.name, typeof c.text, strings(c.shape)], String(c.name)).toEqual(["string", "string", true]);
      const page = c.sharedPage as { shape?: unknown; why?: unknown } | undefined;
      if (page) {
        expect([strings(page.shape), typeof page.why === "string" && page.why.trim() !== ""], String(c.name)).toEqual([true, true]);
        expect(page.shape, `${String(c.name)}: a sharedPage that draws the same as the app`).not.toEqual(c.shape);
      }
    }
    const names = chatMarkdownCases.map((c) => c.name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });

  it.each(chatMarkdownCases)("draws '$name' as test-fixtures/chat-markdown.json says the app does", async (c) => {
    const { markdown } = await import("./markdownView");
    expect(chatMarkdownShape(markdown(c.text))).toEqual(c.shape);
  });
});

describe("pull requests an agent names by number alone", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const pr = (number: number) => ({ url: `https://github.com/yoke-is/yoke/pull/${number}`, repo: "yoke-is/yoke", state: "merged" });

  it("become pills in bold and in list items, with no word saying PR", async () => {
    call.mockImplementation(async (cmd: unknown, args: unknown) =>
      cmd === "pull_request" ? pr((args as { number: number }).number) : null);
    try {
      const { markdown } = await import("./markdownView");
      const root = document.createElement("div");
      root.append(...markdown("Both landed:\n\n- **#1062** Someone who stopped waiting no longer shows as waiting\n- #1247 merged after review", undefined, undefined, "", undefined, "p1", undefined, true));
      for (let i = 0; i < 5 && root.querySelectorAll(".pr-pill").length < 2; i++) await settle();
      const pills = [...root.querySelectorAll<HTMLElement>(".pr-pill")];
      expect(pills.map((p) => [p.querySelector(".pr-label")?.textContent, p.dataset.href])).toEqual([
        ["#1062", "https://github.com/yoke-is/yoke/pull/1062"],
        ["#1247", "https://github.com/yoke-is/yoke/pull/1247"],
      ]);
      expect(pills[0].closest("strong")).not.toBeNull();
      expect(pills.every((p) => p.closest("li"))).toBe(true);
      pills[1].click();
      expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/1247" });
    } finally {
      call.mockImplementation(async () => null);
    }
  });

  it("stay text in a person's message, and where GitHub has no such pull request", async () => {
    call.mockImplementation(async (cmd: unknown, args: unknown) =>
      cmd === "pull_request" && (args as { number: number }).number === 1062 ? pr(1062) : null);
    try {
      const { markdown } = await import("./markdownView");
      const person = document.createElement("div");
      person.append(...markdown("- **#1062** is mine", undefined, undefined, "", undefined, "p1"));
      const agent = document.createElement("div");
      agent.append(...markdown("Step #4040 of the plan", undefined, undefined, "", undefined, "p1", undefined, true));
      for (let i = 0; i < 5; i++) await settle();
      expect(person.querySelector(".pr-pill")).toBeNull();
      expect(person.textContent).toContain("#1062");
      expect(agent.querySelector(".pr-pill")).toBeNull();
      expect(agent.textContent).toBe("Step #4040 of the plan");
    } finally {
      call.mockImplementation(async () => null);
    }
  });
});
