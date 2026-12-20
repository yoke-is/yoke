import { expect, it } from "vitest";
import { parseMarkdown } from "./markdown";
import { hostOnlyPage, pageMedia } from "./pageMediaLogic";
import { publishedPage, publishedPages, withPublishedPages } from "./pagePublicationLogic";
import { turns, type ChatEvent } from "./thread";

const original = { id: "landing", url: "http://localhost:3000/", title: "Landing", revision: "r1", snapshot: "data:image/png;base64,YQ==" };
const fence = (data: object) => '```preview\n' + JSON.stringify(data) + '\n```';
const post = (over = {}, file = "yoke-preview/one.json"): ChatEvent => ({ type: "posted", id: "published", at: 2, file,
  text: fence({ ...original, url: "https://built.example.test/", publishedFrom: original.url, ...over }) });
const pageIn = (text: string) => parseMarkdown(text).flatMap(block => pageMedia(block) ?? [])[0];

it("reconstructs published cards after the whole stored thread is deserialized, without rewriting source events", () => {
  const stored: ChatEvent[] = [{ type: "posted", id: "agent-page", at: 1, file: "reply.md", text: fence(original) }, post()];
  const reloaded = JSON.parse(JSON.stringify(stored)) as ChatEvent[];
  const drawn = turns(reloaded);
  const page = pageIn(drawn[0].replies[0].text);
  expect(page.src).toBe("https://built.example.test/");
  expect(page.publishedFrom).toBe(original.url);
  expect(hostOnlyPage(page.src)).toBe(false);
  expect(page.snapshot).toBeUndefined();
  expect(reloaded).toEqual(stored);
  expect(publishedPage(page, publishedPages(reloaded))).toBe(page);
});

it("ignores an untrusted ordinary message's publication claim and credential-bearing or private addresses", () => {
  expect(publishedPages([post({}, "agent.md")])).toEqual([]);
  for (const url of ["https://127.0.0.1/", "http://built.example.test/", "https://built.example.test/?grant=secret", "https://built.example.test/#token", "https://a:b@built.example.test/"]) {
    expect(publishedPages([post({ url })])).toEqual([]);
  }
  const page = pageIn(fence(original));
  expect(publishedPage(page, publishedPages([post({ revision: "r2" }), post({ id: "other" })]))).toBe(page);
});

it("uses the latest matching publication and leaves normal links and nested documentation examples alone", () => {
  const pages = publishedPages([post(), post({ url: "https://new.example.test/" })]);
  expect(publishedPage(pageIn(fence(original)), pages).src).toBe("https://new.example.test/");
  const example = '````markdown\n' + fence(original) + '\n````';
  expect(withPublishedPages(example, pages)).toBe(example);
  const link = `Open ${original.url}`;
  expect(withPublishedPages(link, pages)).toBe(link);
  const tilde = fence(original).replaceAll('```', '~~~');
  expect(pageIn(withPublishedPages(tilde, pages)).src).toBe("https://new.example.test/");
});
