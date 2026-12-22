// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { keepingScroll } from "./scroll";

afterEach(() => document.body.replaceChildren());
const mount = (html: string) => {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
};

it("reads retained descendants before the render moves them, restoring both scroll axes afterwards", () => {
  const root = mount('<main><div class="retained"><textarea></textarea></div></main>');
  const box = root.querySelector<HTMLElement>(".retained")!;
  const field = box.querySelector("textarea")!;
  box.scrollTop = 250;
  box.scrollLeft = -40;
  field.scrollTop = 80;
  keepingScroll(root, () => {
    box.remove();
    box.scrollTop = box.scrollLeft = field.scrollTop = 0;
    root.replaceChildren(box);
  });
  expect([box.scrollTop, box.scrollLeft, field.scrollTop]).toEqual([250, -40, 80]);
});

it.each([
  ['main', '<main></main>'],
  ['.side-lists', '<div class="side-lists"></div>'],
  ['.panel', '<aside class="panel"></aside>'],
  ['.lane-cards', '<div data-column="backlog"><div class="lane-cards"></div></div>'],
  ['.drawer', '<aside class="drawer"></aside>'],
  ['.task-meta', '<aside class="drawer"><div class="task-meta"></div></aside>'],
  ['.task-chat', '<aside class="drawer"><div class="task-chat"></div></aside>'],
  ['.rank-menu', '<div class="rank-menu"></div>'],
  ['.mem-saved', '<ul class="mem-saved"></ul>'],
  ['.mem-timeline', '<ol class="mem-timeline"></ol>'],
  ['.settings-nav', '<nav class="settings-nav"></nav>'],
  ['.whats-new', '<div class="whats-new"><div class="notes"></div></div>'],
  ['.notes', '<div class="whats-new"><div class="notes"></div></div>'],
  ['.chat-picks', '<ul class="chat-picks"></ul>'],
  ['.diagnostics', '<pre class="diagnostics">diagnostic lines</pre>'],
  ['.demo-zoom', '<div class="demo-zoom"></div>'],
  ['.term-tabs', '<div class="term-tabs"></div>'],
  ['pre', '<div data-msg="m1"><pre>long code</pre></div>'],
  ['textarea', '<textarea name="instructions"></textarea>'],
])("keeps a rebuilt %s scroller in the same surface", (selector, html) => {
  const root = mount(`<section data-scroll-scope="surface">${html}</section>`);
  const box = root.querySelector<HTMLElement>(selector)!;
  box.scrollTop = 120;
  box.scrollLeft = 35;
  keepingScroll(root, () => { root.innerHTML = `<section data-scroll-scope="surface">${html}</section>`; });
  const after = root.querySelector<HTMLElement>(selector)!;
  expect([after.scrollTop, after.scrollLeft]).toEqual([120, 35]);
});

it("does not carry a reading position into a different project, task, or screen", () => {
  const root = mount('<main data-scroll-scope="settings"></main><aside class="drawer" data-scroll-scope="task-a"></aside>');
  root.querySelector("main")!.scrollTop = 500;
  root.querySelector<HTMLElement>(".drawer")!.scrollTop = 300;
  keepingScroll(root, () => { root.innerHTML = '<main data-scroll-scope="chat-project-b"></main><aside class="drawer" data-scroll-scope="task-b"></aside>'; });
  expect(root.querySelector("main")!.scrollTop).toBe(0);
  expect(root.querySelector<HTMLElement>(".drawer")!.scrollTop).toBe(0);
});

it("does not leak a closed dialog's scroll when it is opened afresh", () => {
  const root = mount('<section class="whats-new" data-scroll-scope="invite"></section>');
  root.firstElementChild!.scrollTop = 200;
  keepingScroll(root, () => root.replaceChildren());
  keepingScroll(root, () => { root.innerHTML = '<section class="whats-new" data-scroll-scope="invite"></section>'; });
  expect(root.firstElementChild!.scrollTop).toBe(0);
});

it("leaves chat/live follow-to-bottom and deliberate jumps to their own post-render logic", async () => {
  const root = mount('<main><div class="thread"></div></main>');
  const thread = root.querySelector<HTMLElement>(".thread")!;
  thread.scrollTop = 100;
  keepingScroll(root, () => {
    thread.scrollTop = 0;
    queueMicrotask(() => { thread.scrollTop = 900; });
  });
  await Promise.resolve();
  expect(thread.scrollTop).toBe(900);
});

it("keeps identical code blocks with their message when earlier messages are inserted", () => {
  const root = mount('<main data-scroll-scope="chat:p"><div data-msg="a"><pre>same code</pre></div><div data-msg="b"><pre>same code</pre></div></main>');
  root.querySelector<HTMLElement>('[data-msg="b"] pre')!.scrollLeft = 90;
  keepingScroll(root, () => { root.innerHTML = '<main data-scroll-scope="chat:p"><div data-msg="new"><pre>same code</pre></div><div data-msg="a"><pre>same code</pre></div><div data-msg="b"><pre>same code</pre></div></main>'; });
  expect(root.querySelector<HTMLElement>('[data-msg="new"] pre')!.scrollLeft).toBe(0);
  expect(root.querySelector<HTMLElement>('[data-msg="a"] pre')!.scrollLeft).toBe(0);
  expect(root.querySelector<HTMLElement>('[data-msg="b"] pre')!.scrollLeft).toBe(90);
});

it("keeps a code block's horizontal position as its reply grows", () => {
  const root = mount('<main data-scroll-scope="chat:p"><div data-msg="reply"><pre>long code</pre></div></main>');
  root.querySelector("pre")!.scrollLeft = 70;
  keepingScroll(root, () => { root.innerHTML = '<main data-scroll-scope="chat:p"><div data-msg="reply"><pre>long code with another streamed line</pre></div></main>'; });
  expect(root.querySelector("pre")!.scrollLeft).toBe(70);
});

it("does not give a retained draft another project's scroll position", () => {
  const root = mount('<main data-scroll-scope="chat:a"><textarea name="draft"></textarea></main>');
  const field = root.querySelector("textarea")!;
  field.scrollTop = 100;
  keepingScroll(root, () => {
    const next = document.createElement("main");
    next.dataset.scrollScope = "chat:b";
    next.append(field);
    field.scrollTop = 0;
    root.replaceChildren(next);
  });
  expect(field.scrollTop).toBe(0);
});

it("leaves synchronous owner-managed speech follow in control", () => {
  const root = mount('<main><div class="vc-field"><textarea></textarea></div></main>');
  const field = root.querySelector<HTMLElement>(".vc-field")!;
  const text = root.querySelector("textarea")!;
  text.scrollTop = 100;
  keepingScroll(root, () => {
    field.dataset.scrollManaged = "true";
    text.scrollTop = 900;
  });
  expect(text.scrollTop).toBe(900);
  keepingScroll(root, () => {
    field.dataset.scrollManaged = "false";
    text.scrollTop = 0;
  });
  expect(text.scrollTop).toBe(900);
});

it("never reads the scroll of what a closed <details> hides, and still keeps an open one's", () => {
  const root = mount('<main><details class="msg-menu"><summary>⋯</summary><div class="items"><button>Copy</button></div></details><details open><summary>Facts</summary><pre>wide line</pre></details></main>');
  const hidden = root.querySelector<HTMLElement>(".items")!;
  let reads = 0;
  for (const el of [hidden, hidden.querySelector("button")!]) {
    Object.defineProperty(el, "scrollTop", { get: () => (reads++, 0), configurable: true });
    Object.defineProperty(el, "scrollLeft", { get: () => (reads++, 0), configurable: true });
  }
  root.querySelector("pre")!.scrollLeft = 60;
  keepingScroll(root, () => { root.innerHTML = '<main><details open><summary>Facts</summary><pre>wide line</pre></details></main>'; });
  expect(reads).toBe(0);
  expect(root.querySelector("pre")!.scrollLeft).toBe(60);
});
