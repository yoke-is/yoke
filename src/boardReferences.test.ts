// @vitest-environment happy-dom
import { memoryId } from "./memoryIdLogic";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";

afterEach(() => stopBoard());

describe("plain references in task text", () => {
  const target = { ...beads[0], id: "demo-2", title: "Finish setup" };
  const subject = { ...beads[0], description: "Waiting for demo-2; review yoke-is/yoke#48. Set YOKE_CLERK_ISSUER in clerk.json.", dependencies: [{ depends_on_id: "demo-2", type: "blocks" }] };
  async function draw() {
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? [subject, target] : cmd === "bead_show" ? { bead: args!.bead === target.id ? target : subject, comments: [{ author: "AD", text: "See demo-2 and yoke-is/yoke#49; copy YOKE_CLERK_ISSUER.", created_at: null }] } : null);
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(2));
    return { el, call };
  }

  it("opens a dependency pill on a Board card without opening the containing card", async () => {
    const { el, call } = await draw();
    const card = el.querySelector<HTMLElement>('[data-bead-id="demo-1"]')!;
    const pill = card.querySelector<HTMLElement>(".why .bead-pill")!;
    expect(pill).not.toBeNull();
    expect(pill.querySelector(".pill-id")?.textContent).toBe("task-2");
    expect(pill.title).toContain("task-2 · ");
    expect(card.tagName).toBe("ARTICLE");
    expect(card.getAttribute("role")).toBeNull();
    pill.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-2" }));
    expect(call).not.toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-1" });
    expect(card.querySelector("button.t")?.getAttribute("type")).toBe("button");
    card.querySelector<HTMLButtonElement>("button.t")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-1" }));
  });

  it("renders bead and PR references in descriptions and comments without backticks", async () => {
    const { el, call } = await draw();
    await openBead("demo-1");
    for (const selector of [".drawer .desc", ".drawer .card-comment"]) {
      const text = el.querySelector(selector)!;
      expect(text.querySelector(".bead-pill")).not.toBeNull();
      const pr = text.querySelector<HTMLButtonElement>(".pr-pill")!;
      expect(pr).not.toBeNull();
      expect(pr.querySelector("svg")).not.toBeNull();
      pr.click();
    }
    expect(call).toHaveBeenCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/48" });
    expect(call).toHaveBeenCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/49" });
  });

  it("styles bare identifiers and filenames as code and copies exactly the identifier", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { el } = await draw();
    await openBead("demo-1");
    const chips = [...el.querySelectorAll<HTMLElement>(".desc .code-chip")];
    expect(chips.map((c) => c.querySelector("code")!.textContent)).toEqual(["YOKE_CLERK_ISSUER", "clerk.json"]);
    chips[0].querySelector<HTMLButtonElement>(".copy")!.click();
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith("YOKE_CLERK_ISSUER"));
    write.mockRestore();
  });
});

describe("message references in task text", () => {
  it("opens the cited message from descriptions and comments with a chat pill", async () => {
    const id = "01M9R1DFEHMFYJGSZP7BT3DPGM";
    const bead = { ...beads[0], description: `See Yoke msg ${id}.` };
    const show = vi.fn();
    const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [{ author: "AD", text: `Yoke msg ${id}`, created_at: null }] });
    const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show });
    await openBead(bead.id);
    const pills = [...el.querySelectorAll<HTMLButtonElement>(".drawer .msg-pill")];
    expect(pills).toHaveLength(2);
    for (const pill of pills) {
      expect(pill.textContent).toBe("msg-BT3DPGM");
      expect(pill.dataset.cites).toBe(id);
      expect(pill.querySelector("svg")).not.toBeNull();
      pill.click();
    }
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledWith(id);
  });
});

describe("memory references on the board", () => {
  it("opens the full memory key from description and comment pills", async () => {
    const bead = { ...beads[0], description: "See mem:crawl-cap." };
    const memory = vi.fn();
    const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [{ author: "AD", text: "mem:crawl-cap", created_at: null }] });
    const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, memory });
    await openBead(bead.id);
    const pills = [...el.querySelectorAll<HTMLButtonElement>(".drawer .mem-pill")];
    expect(pills).toHaveLength(2);
    for (const pill of pills) {
      expect(pill.textContent).toBe(memoryId({ project: room.id, source: "saved", storageId: "crawl-cap" }));
      expect(pill.title).toContain("crawl-cap");
      expect(pill.querySelector("svg")).not.toBeNull();
      pill.click();
    }
    expect(memory).toHaveBeenCalledTimes(2);
    expect(memory).toHaveBeenCalledWith("crawl-cap");
  });
});
