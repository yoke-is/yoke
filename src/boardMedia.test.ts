// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";
import { publishedPages } from "./pagePublicationLogic";
import { taskMedia } from "./taskMediaLogic";
import { turns, type ChatEvent } from "./thread";

afterEach(() => { stopBoard(); document.body.replaceChildren(); });

it("switches an unchanged task's local page to a newly shared build", async () => {
  const media = [{ kind: "page" as const, id: "landing", src: "http://localhost:3000/", alt: "Landing" }];
  let publications: import("./pageMediaLogic").PageMedia[] = [];
  const links = { mentions: () => [], show: vi.fn(), media: () => media, pageAccess: () => ({ publications }) };
  const call = vi.fn(async () => beads) as never;
  const el = boardView(room, call, true, undefined, undefined, links); document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull()); await openBead("demo-1");
  expect(el.querySelector<HTMLButtonElement>(".page-load")!.disabled).toBe(true);
  publications = [{ ...media[0], src: "https://built.example.test/", publishedFrom: media[0].src }];
  boardView(room, call, true, undefined, undefined, links);
  expect(el.querySelector(".page-origin")?.textContent).toBe("https://built.example.test");
  expect(el.querySelector<HTMLButtonElement>(".page-load")!.disabled).toBe(false);
});

it("shows a page in the description and in a related chat once, before and after it is published", async () => {
  const fence = (data: object) => "```preview\n" + JSON.stringify(data) + "\n```";
  const page = { id: "landing", url: "http://localhost:3000/", title: "Landing", revision: "r1" };
  const bead = { ...beads[0], description: fence(page) };
  let events: ChatEvent[] = [
    { type: "sent", id: "m1", at: 1, to: "p", label: "Concierge", text: "Review demo-1" },
    { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: fence(page) },
  ];
  const links = {
    mentions: () => [], show: vi.fn(),
    media: (id: string, sources: string[]) => taskMedia(turns(events), id, sources),
    pageAccess: () => ({ publications: publishedPages(events) }),
  };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [] }) as never;
  const el = boardView({ ...room, folder: "/work" }, call, false, undefined, undefined, links); document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull()); await openBead("demo-1");
  const origins = () => [...el.querySelectorAll(".task-media .page-origin")].map((o) => o.textContent);
  expect(origins()).toEqual(["http://localhost:3000"]);
  events = [...events, { type: "posted", id: "published", at: 3, file: "yoke-preview/one.json", text: fence({ ...page, url: "https://built.example.test/", publishedFrom: page.url }) }];
  boardView({ ...room, folder: "/work" }, call, false, undefined, undefined, links);
  expect(origins()).toEqual(["https://built.example.test"]);
  // The one kept is the chat's, which can take the person to its message.
  expect(el.querySelector(".task-media .page-preview .msg-pill")).not.toBeNull();
});

it("shows task media above the discussion, enlarges it, and refreshes on chat-only updates", async () => {
  let images = [{ kind: "image" as const, src: "data:image/png;base64,YQ==", alt: "A" }];
  const links = { mentions: () => [], show: vi.fn(), media: () => images };
  const call = vi.fn(async () => beads) as never;
  const el = boardView(room, call, true, undefined, undefined, links);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  const section = el.querySelector(".task-media")!;
  expect(section).not.toBeNull();
  expect(section.querySelector(".media-caption")?.textContent).toBe("A");
  expect(section.compareDocumentPosition(el.querySelector(".card-discussion")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  section.querySelector<HTMLButtonElement>(".message-image")!.click();
  expect(document.querySelector(".image-dialog img")?.getAttribute("alt")).toBe("A");
  document.querySelector<HTMLButtonElement>(".image-dialog button")!.click();
  images = [...images, { kind: "image", src: "data:image/png;base64,Yg==", alt: "B" }];
  boardView(room, call, true, undefined, undefined, links);
  expect(el.querySelectorAll(".task-media img")).toHaveLength(2);
  images = [{ ...images[0], src: "data:image/png;base64,Yw==" }, images[1]];
  boardView(room, call, true, undefined, undefined, links);
  expect(el.querySelector(".task-media img")?.getAttribute("src")).toBe("data:image/png;base64,Yw==");
});

it("keeps image bytes out of comment and evidence prose while showing their pictures in Media", async () => {
  const bead = { ...beads[0], description: "Evidence [notes](https://example.test/notes)\n\n![A](data:image/png;base64,YQ==)" };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [{ author: "Sam", text: "Comment\n\n![B](data:image/png;base64,Yg==)", created_at: null }] }) as never;
  const el = boardView({ ...room, folder: "/work" }, call, false);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  expect(el.querySelectorAll(".task-media img")).toHaveLength(2);
  expect(el.querySelector(".desc")?.textContent).toBe("Evidence notes");
  el.querySelector<HTMLAnchorElement>(".desc a")!.click();
  expect(call).toHaveBeenCalledWith("open_url", { url: "https://example.test/notes" });
  expect(el.querySelector(".card-comment .text")?.textContent).toBe("Comment");
});

it.each([
  "data:image/png;base64,YQ==",
  "data:image/png;base64,broken!",
  "data:image/svg+xml;base64,PHN2Zz4=",
  "![shot](data:image/png;base64,broken!)",
])("keeps legacy image text out of both task prose paths: %s", async (image) => {
  const bead = { ...beads[0], description: `Evidence\n\n${image}` };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [{ author: "Sam", text: `Comment\n\n${image}`, created_at: null }] }) as never;
  const el = boardView({ ...room, folder: "/work" }, call, false);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  expect(el.querySelector(".desc")?.textContent).toContain("Evidence");
  expect(el.querySelector(".card-comment .text")?.textContent).toContain("Comment");
  expect(el.querySelector(".desc")?.textContent).not.toContain("data:image/");
  expect(el.querySelector(".card-comment .text")?.textContent).not.toContain("data:image/");
});

it("preserves existing description and comment prose when there are no pictures", async () => {
  const prose = "## Title\nsecond line\n\n- item\nsnake_case /tmp/a_b.md *literal*";
  const bead = { ...beads[0], description: prose };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [{ author: "Sam", text: prose, created_at: null }] }) as never;
  const el = boardView({ ...room, folder: "/work" }, call, false);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  expect(el.querySelector(".desc")?.textContent).toBe(prose);
  expect(el.querySelector(".card-comment .text")?.textContent).toBe(prose);
});

it("shows an oversized-image notice without exposing its encoded payload", async () => {
  const bead = { ...beads[0], description: `![Large](data:image/png;base64,${"a".repeat(6 * 1024 * 1024)})` };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [] }) as never;
  const el = boardView({ ...room, folder: "/work" }, call, false);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  expect(el.querySelector(".desc")?.textContent?.includes("data:image/")).toBe(false);
  expect(el.querySelector(".desc")?.textContent?.includes("Image too large to display.")).toBe(true);
});

it("removes an obsolete page snapshot on a chat-only refresh",async()=>{
 let media: import("./taskMediaLogic").TaskMedia[]=[{kind:"page",id:"demo",src:"https://example.test/",alt:"Page",snapshot:"data:image/png;base64,YQ=="}];
 const links={mentions:()=>[],show:vi.fn(),media:()=>media};const call=vi.fn(async()=>beads) as never;
 const el=boardView(room,call,true,undefined,undefined,links);document.body.append(el);
 await vi.waitFor(()=>expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());await openBead("demo-1");
 expect(el.querySelector(".page-preview img")).not.toBeNull();
 media=[{kind:"page",id:"demo",src:"https://example.test/",alt:"Page"}];boardView(room,call,true,undefined,undefined,links);
 expect(el.querySelector(".page-preview img")).toBeNull();expect(el.querySelector(".page-preview")?.textContent).toContain("No snapshot supplied");
});

it("renders a Markdown table in a description that also carries pictures", async () => {
  const bead = { ...beads[0], description: "| Moment | Live |\n| --- | :---: |\n| Standup | yes |\n\n![A](data:image/png;base64,YQ==)" };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [] }) as never;
  const el = boardView({ ...room, folder: "/work" }, call, false);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  expect([...el.querySelectorAll(".desc th")].map((c) => c.textContent)).toEqual(["Moment", "Live"]);
  expect([...el.querySelectorAll(".desc td")].map((c) => c.textContent)).toEqual(["Standup", "yes"]);
  expect(el.querySelector(".desc")?.textContent).not.toContain("|");
});

it.each([false, true])("draws a link to a document in a task's words (guest: %s)", async (guest) => {
  const bead = { ...beads[0], description: "See [the plan](docs/plan.md)\n\n![A](data:image/png;base64,YQ==)" };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" || cmd === "room_beads" ? [bead] : cmd === "document_read" ? { name: "plan.md", text: "# Plan" } : { bead, comments: [] }) as never;
  const el = boardView({ ...room, folder: "/work" }, call, guest);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  const desc = el.querySelector(".desc")!;
  if (guest) {
    expect(desc.textContent).toBe("See the plan (not shared with you)");
    expect(desc.querySelector("a")).toBeNull();
    return;
  }
  expect(desc.textContent).toBe("See the plan");
  desc.querySelector<HTMLElement>("a")!.click();
  expect(call).toHaveBeenCalledWith("document_read", { id: "r1", path: "docs/plan.md" });
  document.querySelector<HTMLElement>(".doc-close")!.click();
});
