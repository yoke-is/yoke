import { describe, expect, it } from "vitest";
import { formatSpans } from "../markdown";
import { authoredMentions } from "../thread";
import { endsAfter, followEnds, formatsAt, nextItem, press as pressIn, spaceAt, tidied, toggleFormat, toSend, typedOnFence, unpaired, type DraftEdit, type Ends, type Format } from "./formatLogic";

/** A draft with its selection written in it: `|` at a caret, or `[` and `]` around the selected words. */
const read = (s: string) => {
  const caret = s.indexOf("|");
  if (caret >= 0) return { text: s.replace("|", ""), start: caret, end: caret };
  return { text: s.replace("[", "").replace("]", ""), start: s.indexOf("["), end: s.indexOf("]") - 1 };
};
const write = (text: string, e: DraftEdit) => {
  const now = text.slice(0, e.start) + e.insert + text.slice(e.end);
  return e.from === e.to ? `${now.slice(0, e.from)}|${now.slice(e.from)}` : `${now.slice(0, e.from)}[${now.slice(e.from, e.to)}]${now.slice(e.to)}`;
};
const press = (s: string, f: Format) => {
  const { text, start, end } = read(s);
  const e = toggleFormat(text, start, end, f);
  return e && write(text, e);
};
const on = (s: string) => {
  const { text, start, end } = read(s);
  return [...formatsAt(text, start, end)].sort();
};

describe("inline formats", () => {
  it.each<[string, Format, string]>([
    ["say [hello] now", "strong", "say **[hello]** now"],
    ["say [hello] now", "em", "say *[hello]* now"],
    ["say [hello] now", "del", "say ~~[hello]~~ now"],
    ["run [npm test] now", "code", "run `[npm test]` now"],
    ["run [a ` b]", "code", "run `` [a ` b] ``"],
    ["**[a]**", "em", "***[a]***"],
    // A selection's outer spaces stay outside the markers, or they wouldn't format.
    ["say[ hello ]now", "strong", "say[ **hello** ]now"],
  ])("%s, %s: %s", (from, f, to) => expect(press(from, f)).toBe(to));

  it("takes a format off from its words, its markers or a caret in it", () => {
    expect(press("say **[hello]** now", "strong")).toBe("say [hello] now");
    expect(press("say [**hello**] now", "strong")).toBe("say [hello] now");
    expect(press("say **he|llo** now", "strong")).toBe("say he|llo now");
    expect(press("***[a]***", "em")).toBe("**[a]**");
    expect(press("`[a]`", "code")).toBe("[a]");
  });

  it("at a caret puts in a pair to write between, and pressed again takes it out", () => {
    expect(press("say |", "strong")).toBe("say **|**");
    expect(press("say **|**", "strong")).toBe("say |");
    expect(press("say *|*", "em")).toBe("say |");
    expect(press("|", "code")).toBe("`|`");
    expect(press("~~|~~", "del")).toBe("|");
    expect(press("**|**", "em")).toBe("***|***");
    expect(press("***|***", "strong")).toBe("*|*");
  });

  it("goes on each line of its own, past bullets, numbers, # and quote marks", () => {
    expect(press("[- one\n2. two\n\n> three]", "strong")).toBe("[- **one**\n2. **two**\n\n> **three]**");
    expect(press("# [Title]", "em")).toBe("# *[Title]*");
  });

  it("holds the whole of a format it cuts through, with one pair of markers of its own", () => {
    expect(press("**a[b** c]d", "strong")).toBe("**a[b c]**d");
    expect(press("*a[b* c]d", "strong")).toBe("***a[b* c]**d");
    expect(press("[a **b** c]", "strong")).toBe("**[a b c]**");
  });

  it("uses other markers where its own would read as part of the words'", () => {
    expect(press("[**Owner:** Sam]", "em")).toBe("_[**Owner:** Sam]_");
    expect(press("_[**Owner:** Sam]_", "em")).toBe("[**Owner:** Sam]");
    expect(press("[a*b]", "strong")).toBe("__[a*b]__");
    // Each line takes its own.
    expect(press("[a*b\nmy_var]", "strong")).toBe("__[a*b__\n**my_var]**");
    expect(press("[a*b\n\nc*d]", "strong")).toBe("__[a*b__\n\n__c*d]__");
    // Here the stars pair up: words already italic over two lines are held whole.
    expect(press("[a*b\nc*d]", "strong")).toBe("**[a*b\nc*d]**");
    expect(press("[__a*b__ rest\nmy_var]", "strong")).toBe("__[a*b rest__\n**my_var]**");
    expect(press("[x* y\nz* w]", "strong")).toBe("__[x* y__\n__z* w]__");
    // Right after a code block with a blank line in it.
    expect(press("```\nx\n\ny\n```\n[a*b\nmy_var]", "strong")).toBe("```\nx\n\ny\n```\n__[a*b__\n**my_var]**");
    // The characters beside the words count too.
    expect(press("*[hello]*", "strong")).toBe("***[hello]***");
    expect(press("***[hello]***", "strong")).toBe("*[hello]*");
    expect(press("*[one] two*", "strong")).toBe("*__[one]__ two*");
    expect(press("[Free]* shipping", "em")).toBe("_[Free]_* shipping");
    expect(press("*[Required] field", "strong")).toBe("*__[Required]__ field");
    expect(press("> [a *b\n> c* d]", "strong")).toBe("> **[a *b\n> c* d]**");
    // None would format these.
    expect(press("[a~~b]", "del")).toBeNull();
  });

  it.each([
    ["lines apart", "a*b\n\nplain *words* here\nmy_var\n\n", "__a*b__\n\n**plain *words* here**\n**my_var**\n\n__a*b__\n"],
    ["one long list", "- a*b\n- my_var\n", "__a*b__\n- **my_var**\n- __a*b__\n"],
  ])("doesn't hold up the box over thousands of lines that need different markers: %s", (_, lines, starts) => {
    const text = lines.repeat(2400);
    const start = process.cpuUsage().user;
    const edit = toggleFormat(text, 0, text.length, "strong")!;
    // Well under a second; reading the whole draft again for each line takes over 30.
    expect((process.cpuUsage().user - start) / 1000).toBeLessThan(10_000);
    expect(edit.insert.startsWith(starts)).toBe(true);
  }, 60_000);

  it("doesn't hold up the box over thousands of lines that end in a name", () => {
    const text = "ask @app\n".repeat(2400).trimEnd();
    const start = process.cpuUsage().user;
    expect(formatsAt(text, 0, text.length).size).toBe(0);
    expect(toggleFormat(text, 0, text.length, "strong")!.insert.startsWith("**ask @app**\n")).toBe(true);
    // Well under a second; reading the whole draft again for each line takes over 30.
    expect((process.cpuUsage().user - start) / 1000).toBeLessThan(10_000);
  }, 120_000);

  it("doesn't hold up the box over thousands of lines whose names a code block would hide", () => {
    const text = "ask @app, then @sam\n".repeat(2400).trimEnd();
    const start = process.cpuUsage().user;
    const { edit } = pressIn(text, 0, text.length, "fence", [], (draft) => [...new Set(authoredMentions(draft))].join())!;
    expect(text.slice(0, edit.start) + edit.insert).toContain("ask @app, then @sam\n```\nask @app");
    // About a second; a try for each line takes minutes.
    expect((process.cpuUsage().user - start) / 1000).toBeLessThan(15_000);
  }, 60_000);

  it("doesn't hold up the box over a thousand lines with two formats on each", () => {
    const go = (text: string, e: DraftEdit) => text.slice(0, e.start) + e.insert + text.slice(e.end);
    const words = "words here\n".repeat(1000).trimEnd();
    const start = process.cpuUsage().user;
    const bold = pressIn(words, 0, words.length, "strong", [])!;
    let text = go(words, bold.edit);
    const both = pressIn(text, bold.edit.from, bold.edit.to, "em", bold.ends)!;
    text = go(text, both.edit);
    expect(text.startsWith("***words here***\n***")).toBe(true);
    expect(both.ends).toHaveLength(2000);
    expect(unpaired(both.ends, text, text.slice(0, -1), text.length - 1)).not.toBeNull();
    expect(toSend(text, both.ends)).toBe(text);
    expect(go(text, pressIn(text, both.edit.from, both.edit.to, "em", both.ends)!.edit)).toBe(go(words, bold.edit));
    // Under half a second; reading the whole draft again for each line takes over 20.
    expect((process.cpuUsage().user - start) / 1000).toBeLessThan(5_000);
  }, 60_000);

  it("leaves a code block alone from its end too, closed or still open", () => {
    for (const f of ["strong", "em", "del", "code", "ul", "ol"] as const) {
      expect(press("```\nnpm ci\n```[]", f)).toBeNull();
      expect(press("```\nnpm ci[]", f)).toBeNull();
    }
    expect(press("```\na\n```\n[b]", "strong")).toBe("```\na\n```\n**[b]**");
  });

  it("formats the words around a code block or a table, not theirs", () => {
    expect(press("[a\n```\nb\n```\nc]", "strong")).toBe("**[a**\n```\nb\n```\n**c]**");
    expect(press("**[a**\n```\nb\n```\n**c]**", "strong")).toBe("[a\n```\nb\n```\nc]");
    expect(press("[a\n```\nb\n```\nc]", "ul")).toBe("- [a\n```\nb\n```\n- c]");
    const table = "| a | b |\n|---|---|\n| c | d |\n\n";
    const all = `Costs:\n${table}Thanks`;
    const e = toggleFormat(all, 0, all.length, "strong")!;
    expect(e.insert).toBe(`**Costs:**\n${table}**Thanks**`);
    expect(toggleFormat(e.insert, e.from, e.to, "strong")!.insert).toBe(all);
    expect(toggleFormat(table, 2, 3, "strong")).toMatchObject({ start: 2, end: 3, insert: "**a**" });
    expect(toggleFormat(table, 0, table.length, "strong")).toBeNull();
  });

  it("takes off a pair it just put in beside or inside bold words", () => {
    for (const [was, now] of [["**a|b**", "**a*|*b**"], ["|hello **world**", "*|*hello **world**"]]) {
      expect(press(was, "em")).toBe(now);
      expect(on(now)).toContain("em");
      expect(press(now, "em")).toBe(was);
    }
  });

  it("ends a format at the end of its words, and goes on with it right after them", () => {
    expect(press("**Owner:|**", "strong")).toBe("**Owner:**|");
    expect(press("**Owner:**|", "strong")).toBe("**Owner:|**");
    expect(press("`npm ci|`", "code")).toBe("`npm ci`|");
    expect(press("***a|***", "strong")).toBe("***a***|");
    expect(press("***a|***", "em")).toBe("***a*|**");
    expect(on("***a*|**")).toEqual(["strong"]);
    // Spaces typed at the end go after the marker, or it would show.
    expect(on("**Owner: |**")).toEqual(["strong"]);
    expect(press("**Owner: |**", "strong")).toBe("**Owner:** |");
    expect(press("_ask @app |_", "em")).toBe("ask @app |");
    expect(press("say **on|e** now", "strong")).toBe("say on|e now");
  });

  it("leaves an @mention at the start of the words, and at their end, one that names someone", () => {
    expect(press("[@app please check]", "strong")).toBe("[@app **please check]**");
    expect(on("[@app **please check]**")).toEqual(["strong"]);
    expect(press("[@app **please check]**", "strong")).toBe("[@app please check]");
    expect(press("- [@app, @sam check\n- @AP帮我 go]", "em")).toBe("- [@app, @sam *check*\n- @AP帮我 *go]*");
    expect(press("ask [@app] now", "strong")).toBeNull();
    expect(press("[ask @app]", "strong")).toBe("**[ask @app]**");
    expect(press("[a*b @app]", "em")).toBeNull();
    expect(press("[@types/node]", "code")).toBe("`[@types/node]`");
    // An italic that takes the other marker would run on from the name.
    expect(press("[*~~**a** @app~~*]", "del")).toBe("[*__a__ @app*]");
  });

  it("keeps who a draft mentions, wherever a selection starts or ends", () => {
    expect(press("@[app] ship it", "strong")).toBeNull();
    expect(press("@[app ship it]", "strong")).toBe("@[app **ship it]**");
    expect(press("@[app ship it]", "code")).toBe("@[app `ship it]`");
    expect(press("[ship it @]app", "em")).toBe("*[ship it* @]app");
    expect(press("@AP帮[我们看] go", "strong")).toBe("@AP帮**[我们看]** go");
    expect(on("**ask @[app] now**")).toEqual(["strong"]);
    expect(press("**ask @[app] now**", "strong")).toBe("ask @[app] now");
    for (const s of ["@|app ship it", "@a|pp ship it", "ask @ap|p now"]) for (const f of ["strong", "em", "del", "code"] as const) expect(press(s, f)).toBeNull();
    expect(press("@app| ship it", "strong")).toBe("@app**|** ship it");
    const lost: string[] = [];
    for (const text of ["@app ship it", "ask @app and @sam-2 now", "- @app, **do** it\n- see *that* @sam", "**Owner:** @app\n*ship @sam it* ok", "@app @sam go", "> hi\n@AP帮我 go", "~~a @app b~~ _c_ @sam", "(@app) look, @sam."])
      for (let i = 0; i < text.length; i++)
        for (let j = i + 1; j <= text.length; j++)
          for (const f of ["strong", "em", "del", "code"] as const) {
            const e = toggleFormat(text, i, j, f);
            if (!e) continue;
            const now = text.slice(0, e.start) + e.insert + text.slice(e.end);
            // Code over a whole name shows it as written.
            const whole = f === "code" && /(?<![\p{L}\p{N}_])@[\p{L}\p{N}_-]+(?![\p{L}\p{N}_-])/u.test(text.slice(i, j));
            if (!whole && authoredMentions(now).join() !== authoredMentions(text).join()) lost.push(`${text.slice(0, i)}[${text.slice(i, j)}]${text.slice(j)} ${f}: ${now}`);
          }
    expect(lost).toEqual([]);
  });

  it("puts nothing inside a marker that formats words, nor takes it for an empty pair", () => {
    for (const s of ["**bold*|*", "*|*bold**"]) {
      expect(on(s)).toEqual(["strong"]);
      expect(press(s, "em")).toBeNull();
    }
    expect(press("**bold*|*", "strong")).toBe("bold|");
    expect(press("~|~x~~", "em")).toBeNull();
  });

  it("takes marks in code or inside a word as written, not as an empty pair", () => {
    for (const s of ["my_|_var", "```\n_|_init__\n```", "```\n2*|*3\n```", "`my_|_var`"]) {
      expect(on(s)).not.toContain("em");
      expect(press(s, "em")).toBe(s === "my_|_var" ? "my_*|*_var" : null);
    }
  });

  it.each(["say | now", "|", "a\n|\nb", "|hello **world**", "**a** | *b*"])("puts one pair in another in either order, and takes each off: %s", (was) => {
    for (const [a, b] of [["em", "strong"], ["strong", "em"], ["del", "strong"], ["strong", "del"], ["em", "del"], ["del", "em"]] as const) {
      const both = press(press(was, a)!, b)!;
      expect(on(both), both).toEqual([a, b].sort());
      expect(on(press(both, a)!)).toEqual([b]);
      expect(on(press(both, b)!)).toEqual([a]);
      expect(press(press(both, a)!, b)).toBe(was);
    }
  });

  it("puts a pair at the caret only where words in it would format, and takes it off again", () => {
    expect(press("*i* |", "strong")).toBe("*i* **|**");
    expect(press("*i*|", "strong")).toBe("*i*__|__");
    let seed = 11;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const bits = ["one", "**b c**", "*i*", "__u__", "~~s~~", "`k`", " ", "\n", "- ", "my_var", "> "];
    let done = 0;
    for (let i = 0; i < 600; i++) {
      const text = Array.from({ length: 1 + next(6) }, () => bits[next(bits.length)]).join("");
      const at = next(text.length + 1);
      for (const f of ["strong", "em", "del", "code"] as const) {
        const e = formatsAt(text, at, at).has(f) ? null : toggleFormat(text, at, at, f);
        // With the caret in a marker of its own, a press takes that format off.
        if (!e || e.start !== e.end) continue;
        done++;
        const now = text.slice(0, e.start) + e.insert + text.slice(e.end);
        expect(formatsAt(now, e.from, e.to).has(f), JSON.stringify([text, at, f, now])).toBe(true);
        const back = toggleFormat(now, e.from, e.to, f)!;
        expect(now.slice(0, back.start) + back.insert + now.slice(back.end), JSON.stringify([text, at, f, now])).toBe(text);
        // A second format in the pair, and off again, leaves the first.
        for (const g of ["strong", "em", "del"] as const) {
          const two = g === f || formatsAt(now, e.from, e.to).has(g) ? null : toggleFormat(now, e.from, e.to, g);
          if (!two) continue;
          expect(two.start, JSON.stringify([text, at, f, now, g])).toBe(two.end);
          const both = now.slice(0, two.start) + two.insert + now.slice(two.end);
          const off = toggleFormat(both, two.from, two.to, g)!;
          expect(formatsAt(both, two.from, two.to).has(f), JSON.stringify([text, at, f, g, both])).toBe(true);
          expect(both.slice(0, off.start) + off.insert + both.slice(off.end), JSON.stringify([text, at, f, g, both])).toBe(now);
        }
      }
    }
    expect(done).toBeGreaterThan(700);
  });

  it("shows and takes off each format of words in several, whichever is outside", () => {
    for (const was of ["[one\ntwo]", "- [one\n- two]", "[ship it]", "[a*b\n\nmy_var]"]) {
      for (const [a, b] of [["strong", "em"], ["em", "strong"], ["del", "em"], ["strong", "del"], ["em", "del"]] as const) {
        const one = press(was, a) ?? was;
        const both = press(one, b)!;
        expect(on(both).filter((f) => f !== "ul"), both).toEqual([a, b].sort());
        expect(on(press(both, a)!).filter((f) => f !== "ul"), both).toEqual([b]);
        expect(on(press(both, b)!).filter((f) => f !== "ul"), both).toEqual([a]);
      }
    }
    const { text } = read("[*~~**Owner:** Sam~~*]");
    expect([...formatsAt(text, 0, text.length)].sort()).toEqual(["del", "em"]);
    // The italic changes its marker, or its star would run into the bold's.
    expect(press("[*~~**Owner:** Sam~~*]", "del")).toBe("_[**Owner:** Sam_]");
    expect(press("*~~**v2.0 [plan]** this~~ ships*", "del")).toBe("_**v2.0 [plan]** this ships_");
    expect(press("*~~**Owner:** S|am~~*", "del")).toBe("_**Owner:** S|am_");
    expect(press("*~~**Owner:** [my_var]~~*", "del")).toBe("*__Owner:__ [my_var]*");
    // Words that were code can hold the marker of a format round them.
    expect(press("**run `src/**/|*.ts` now**", "code")).toBe("__run src/**/|*.ts now__");
    expect(press("*see `2*[3]` now*", "code")).toBe("_see 2*[3] now_");
    expect(press("*__one__ two `a|*b`*", "code")).toBe("_**one** two a|*b_");
    // Each line finds its own.
    expect(press("[*~~**a** b~~*\n*~~**a** my_var~~*]", "del")).toBe("_[**a** b_\n*__a__ my_var*]");
    expect(press("*a*~~*[b]*~~", "del")).toBe("_a_*[b]*");
    expect(press("x*~~**a** [b]~~*", "del")).toBe("x*__a__ [b]*");
  });

  it("leaves every other format as it was when one comes off, whatever they hold", () => {
    let seed = 3;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const words = ["Owner:", "Sam", "npm", "my_var", "(today)", "2", "ok.", "`a*b`"];
    let offs = 0;
    let refused = 0;
    let codes = 0;
    let kept = 0;
    for (let i = 0; i < 2500; i++) {
      let text = Array.from({ length: 1 + next(2) }, () => Array.from({ length: 1 + next(4) }, () => words[next(words.length)]).join(" ")).join("\n");
      const plain = text;
      // Each press is on other whole words.
      for (let k = 0; k < 5; k++) {
        const at = [...text.matchAll(/[A-Za-z0-9(][\w:().]*[A-Za-z0-9:).]|\d/g)];
        if (!at.length) break;
        const [a, b] = [at[next(at.length)], at[next(at.length)]];
        const [from, to] = [Math.min(a.index!, b.index!), Math.max(a.index! + a[0].length, b.index! + b[0].length)];
        const f = (["strong", "em", "del"] as const)[next(3)];
        // Code comes off without upsetting the formats round it too.
        const code = formatSpans(text).find((s) => s.kind === "code");
        if (code) {
          const e = toggleFormat(text, code.start + 1, code.end - 1, "code");
          const kinds = (t: string) => formatSpans(t).map((s) => s.kind).filter((k) => k !== "code").sort().join();
          codes++;
          if (!e) kept++;
          else expect(kinds(text.slice(0, e.start) + e.insert + text.slice(e.end)), JSON.stringify(text)).toBe(kinds(text));
        }
        const was = formatsAt(text, from, to).has(f);
        const e = toggleFormat(text, from, to, f);
        const why = JSON.stringify([text, from, to, f]);
        if (was) offs++;
        if (!e) {
          if (was) refused++;
          break;
        }
        const stray = (t: string) => marks(t).filter((m, n) => !m && "*_~".includes(t[n])).length;
        text = text.slice(0, e.start) + e.insert + text.slice(e.end);
        expect(formatsAt(text, e.from, e.to).has(f), why).toBe(!was);
        expect(stray(text), why).toBe(plain.split(/my_var|a\*b/).length - 1);
      }
    }
    expect(offs).toBeGreaterThan(1500);
    // Now and then no markers work, and the format stays on.
    expect(refused).toBeLessThan(offs / 100);
    expect(codes).toBeGreaterThan(1500);
    // A `*` in the code and a `_` beside it in one italic leave no marker for it.
    expect(kept).toBeLessThan(codes / 10);
  });

  it("takes the whole of a code block the selection cuts through into a new one", () => {
    expect(press("~~~\na\n~~~[\nb]", "fence")).toBe("```\n~~~\na\n~~~[\nb]\n```");
    expect(press("a\n```\n[x\n```\nb]", "fence")).toBe("a\n````\n```\n[x\n```\nb]\n````");
  });

  it("works on an empty first line, not on the line below it", () => {
    expect(press("|\nhello", "ul")).toBe("- |\nhello");
    expect(press("|\nhello", "ol")).toBe("1. |\nhello");
    expect(press("|\nhello", "fence")).toBe("```\n|\n```\nhello");
    expect(press("|\n- one", "ul")).toBe("- |\n- one");
    expect(on("|\n- one")).toEqual([]);
  });

  it("reads lines as a list past the code block between them", () => {
    expect(on("[- a\n```\nb\n```\n- c]")).toEqual(["ul"]);
  });

  it("closes a code block over a quote and the words after it, and takes it off", () => {
    expect(press("[> a\nreply]", "fence")).toBe("```\n[> a\nreply]\n```");
    expect(press("```\n[> a\nreply]\n```", "fence")).toBe("[> a\nreply]");
    expect(press("[> a\n>= 5]", "fence")).toBe("```\n[> a\n>= 5]\n```");
    expect(press("[>\n> a]", "fence")).toBe("> ```\n[>\n> a]\n> ```");
    expect(press(">|", "fence")).toBe("> ```\n>|\n> ```");
    expect(press("[> a\n> b]", "fence")).toBe("> ```\n[> a\n> b]\n> ```");
  });

  it("takes code's spaces off with its markers", () => {
    expect(press("[what`s it]", "code")).toBe("`` [what`s it] ``");
    expect(press("`` [what`s it] ``", "code")).toBe("[what`s it]");
  });

  it("does nothing in code, where markers would show as words", () => {
    expect(press("`a [b] c`", "strong")).toBeNull();
    expect(press("`a | c`", "strong")).toBeNull();
    // One round the code still comes off, or ends.
    expect(press("**run `[npm ci]` now**", "strong")).toBe("run `[npm ci]` now");
    expect(press("**run `npm| ci` now**", "strong")).toBe("run `npm| ci` now");
    expect(press("~~`npm|`~~", "del")).toBe("~~`npm`~~|");
    expect(press("```\n[a]\n```", "strong")).toBeNull();
  });
});

describe("lists", () => {
  it("makes each line an item, and lines again", () => {
    expect(press("[one\ntwo]", "ul")).toBe("- [one\n- two]");
    expect(press("[one\n\ntwo]", "ol")).toBe("1. [one\n\n2. two]");
    expect(press("- [one\n- two]", "ul")).toBe("[one\ntwo]");
    expect(press("- [one\n- two]", "ol")).toBe("1. [one\n2. two]");
    expect(press("|", "ul")).toBe("- |");
    expect(press("- |", "ul")).toBe("|");
    expect(press("> o|ne", "ul")).toBe("> - o|ne");
  });
  it("counts on from the numbered line above", () => {
    expect(press("3. a\nb|", "ol")).toBe("3. a\n4. b|");
  });
  it("starts the next item on a new line, and ends on one with no words", () => {
    const enter = (s: string) => {
      const { text, start, end } = read(s);
      const e = nextItem(text, start, end, [start]);
      return e && write(text, e.edit);
    };
    expect(enter("- one|")).toBe("- one\n- |");
    expect(enter("9. on|e")).toBe("9. on\n10. |e");
    expect(enter("> - one|")).toBe("> - one\n> - |");
    expect(enter("- one\n- |")).toBe("- one\n|");
    expect(enter("plain|")).toBeNull();
    expect(enter("|- one")).toBeNull();
    expect(enter("```\n- one|")).toBeNull();
    expect(enter("one|\n\ntwo")).toBeNull();
    // Marks typed by hand that format nothing yet stay, and the ones that do go on.
    const typed = (s: string) => {
      const { text, start, end } = read(s);
      const e = nextItem(text, start, end, []);
      return e && write(text, e.edit);
    };
    expect(typed("delete *.js |*.ts")).toBeNull();
    expect(typed("- delete **/a **|/b")).toBe("- delete **/a **\n- |/b");
    expect(typed("- *|*.js")).toBe("- *\n- |*.js");
    expect(typed("**one|two**")).toBe("**one**\n**|two**");
    // A marker right beside the name would lose whom the message goes to.
    for (const was of ["**ask |@app to check**", "- **ask| @app**", "_ask @app| to check_", "**run `npm i|` @app to check**", "***ask|* @app to check**", "_**ask |@app**, to check_"]) {
      expect(enter(was), was).toBeNull();
    }
    expect(enter("- **ask @app| to check**")).toBe("- **ask @app**\n- **|to check**");
    // Or go around a quote's own.
    expect(enter("> **one|\n> two**")).toBeNull();
    expect(enter("> **one\n> |two**")).toBeNull();
  });
  it.each([
    ["- **docs|**", "- **docs**\n- |"],
    ["- **docs *|***", "- **docs**\n- |"],
    ["- **docs |**", "- **docs**\n- |"],
    ["- **docs*|*", "- **docs**\n- |"],
    ["- `npm ci|`", "- `npm ci`\n- |"],
    ["1. **the| docs**", "1. **the**\n2. **|docs**"],
    ["- *a **b|** c*", "- *a **b***\n- *|c*"],
    ["- *a **|b** c*", "- *a*\n- ***|b** c*"],
    ["- **|docs**", "- \n- **|docs**"],
    ["- a\n- **|**", "- a\n|"],
    ["~~|~~", "\n|"],
    // In code an @word names no one, before and after.
    ["`npm i |@types/node --save`", "`npm i`\n`|@types/node --save`"],
    ["- `git log |@app main`", "- `git log`\n- `|@app main`"],
    ["**one|**", "**one**\n|"],
    ["**one|two**", "**one**\n**|two**"],
    ["**one\n|two**", "**one**\n\n**|two**"],
    ["**one|\ntwo**", "**one**\n|\n**two**"],
    ["`` a`b| c ``", "`` a`b ``\n`` |c ``"],
  ])("ends formats before a new line, and goes on with them after it: %s", (was, now) => {
    const { text, start, end } = read(was);
    expect(write(text, nextItem(text, start, end, [start])!.edit)).toBe(now);
  });
});

describe("spaces beside a marker", () => {
  it("puts one typed first in an empty pair in front of it", () => {
    const space = (s: string, made = true) => {
      const { text, start, end } = read(s);
      const e = spaceAt(text, start, end, made ? [start] : []);
      return e && write(text, e.edit);
    };
    expect(space("please**|**")).toBe("please **|**");
    expect(space("***|***")).toBe(" ***|***");
    expect(space("*|*.js", false)).toBeNull();
    expect(space("**a|**")).toBeNull();
    expect(space("**|a**")).toBeNull();
    expect(space("`|`")).toBeNull();
    expect(space("2 *|")).toBeNull();
  });

  it("sends the ones a format still on ends with after its marker", () => {
    const sent = (s: string) => {
      const { text, start } = read(s);
      return tidied(text, [start]);
    };
    expect(sent("**ship it today |**")).toBe("**ship it today** ");
    expect(sent("***a |***")).toBe("***a*** ");
    expect(sent("**Urgent: |**@app check")).toBe("**Urgent:** @app check");
    expect(sent("**Urgent: |**check this")).toBe("**Urgent:** check this");
    expect(sent("hello **|**")).toBe("hello ");
    expect(sent("**ship it *|***")).toBe("**ship it** ");
    expect(sent("**ship it ~~|~~**")).toBe("**ship it** ");
    expect(sent("`a |`")).toBe("`a `");
  });

  it("takes the rest of a format's marks with one that was deleted", () => {
    /** `was` with its deleted part in brackets and `^` where followed formats end. */
    const cut = (s: string, put = "") => {
      const at = [...s.replace(/[[\]]/g, "")].flatMap((c, i, all) => (c === "^" ? [i - all.slice(0, i).filter((x) => x === "^").length] : []));
      const plain = s.replaceAll("^", "");
      const { text: was, start, end } = read(plain);
      const now = was.slice(0, start) + put + was.slice(end);
      const rest = unpaired(at, was, now, start + put.length);
      if (!rest) return null;
      const left = write(now, rest.edit).replace("|", "");
      return rest.ends.reduceRight((t, n) => `${t.slice(0, n)}^${t.slice(n)}`, left);
    };
    expect(cut("hey *[*]^**")).toBe("hey ");
    expect(cut("[**ship it]^**")).toBe("");
    expect(cut("[`npm]^`")).toBe("");
    expect(cut("- *[*]^**")).toBe("- ");
    expect(cut("[**Ow]ner:^** Sam **now^**")).toBe("ner: Sam **now^**");
    expect(cut("**Owner:^*[*] Sam")).toBe("Owner: Sam");
    expect(cut("**Own[er:^** S]am")).toBe("Ownam");
    expect(cut("*~~shi[p^~]~ it^*")).toBe("*shi it^*");
    expect(cut("[**ship it]^**", "x")).toBe("x");
    // Words, or marks no button made, take nothing with them.
    expect(cut("**shi[p it]^**")).toBeNull();
    expect(cut("[**ship it^**]")).toBeNull();
    expect(cut("*[*]ship it**")).toBeNull();
    expect(cut("**ship^** *[.]js")).toBeNull();
  });

  it("follows where a format ends through typing, dictation and moves of the caret", () => {
    /** A draft as the box keeps it: `keys` are typed at the caret, a format's name presses it, and
     *  `{ at }`, `{ say }` move the caret and add spoken words at the end. */
    const box = (draft: string, ...did: (string | { press: Format } | { at: number; to?: number } | { say: string })[]) => {
      let { text, start: at } = read(draft);
      let to = at;
      let ends: Ends = [];
      const now = (next: string, caret: number) => {
        ends = followEnds(ends, text, next);
        [text, at, to] = [next, caret, caret];
      };
      for (const d of did) {
        if (typeof d === "string") now(text.slice(0, at) + d + text.slice(at), at + d.length);
        else if ("at" in d) [at, to] = [d.at, d.to ?? d.at];
        else if ("say" in d) now(`${text} ${d.say}`, text.length + d.say.length + 1);
        else {
          const pressed = pressIn(text, at, to, d.press, ends)!;
          const e = pressed.edit;
          text = text.slice(0, e.start) + e.insert + text.slice(e.end);
          ends = pressed.ends;
          [at, to] = [e.from, e.to];
        }
      }
      return tidied(text, ends);
    };
    const bold = { press: "strong" } as const;
    expect(box("|", bold, "Owner: ", { at: 11 }, "Sam")).toBe("**Owner:** Sam");
    expect(box("teh |", bold, "ask @app ", { at: 1 }, "h")).toBe("theh **ask @app** ");
    expect(box("|", bold, { at: 4 }, "a ", bold, "b")).toBe("a **b**");
    expect(box("|", bold, { say: "Well" })).toBe(" Well");
    expect(box("|", bold, "Owner: ", { say: "Well" })).toBe("**Owner:**  Well");
    expect(box("|@app check", bold, "Hey ", { at: 18 }, " it")).toBe("**Hey** @app check it");
    expect(box("|", bold, "a ", { at: 6 }, "and ", bold, "b ", { at: 16 }, "c")).toBe("**a** and **b** c");
    expect(box("|", bold, "ship ", { press: "em" }, { say: "it" })).toBe("**ship**  it");
    expect(box("**ship|**", bold, bold, " ")).toBe("**ship** ");
    expect(box("|\nsecond line", bold, "Owner: ", { at: 11 }, "Sam", { at: 0, to: 26 }, { press: "ul" })).toBe("- **Owner:** Sam\n- second line");
    expect(box("|", bold, "Owner: ", { at: 11 }, "Sam", { press: "fence" })).toBe("```\n**Owner:** Sam\n```");
    expect(box("|", bold, "a ", { at: 6 }, "and ", bold, "b ", { at: 0, to: 16 }, { press: "ol" })).toBe("1. **a** and **b** ");
    expect(box("|", bold, "a ", { press: "ul" }, "b ")).toBe("- **a b** ");
    expect(box("|\nsecond line", bold, "Owner: ", { at: 9, to: 23 }, { press: "ul" })).toBe("- **Owner:** \n- second line");
    expect(box("|", bold, "a", { at: 5 }, " x ", bold, "b ", { at: 3 }, " ", { press: "ul" })).toBe("- **a**  x **b** ");
    expect(box("|", bold, "one\n", { at: 8 }, "Sam", { press: "ul" })).toBe("**one**\n- Sam");
    expect(box("ok |", { press: "del" }, "docs ", bold, { at: 14 }, "Sam, ")).toBe("ok ~~docs Sam,~~ ");
    expect(box("ok |", { press: "em" }, bold, { press: "em" })).toBe("ok ");
    expect(box("ok |", { press: "em" }, bold, { press: "em" }, "so ")).toBe("ok **so** ");
    expect(box("|", { press: "em" }, bold, "so ")).toBe("***so*** ");
    expect(box("site |", { press: "em" }, { at: 7 }, bold, "docs ")).toBe("site **docs** ");
    expect(box("|", bold, "Owner: ", { press: "fence" })).toBe("```\n**Owner:** \n```");
    // Marks a person typed go as written, even with the caret by them.
    for (const as of ["rm *.ts *", "*.ts *.js", "f(**a, **b)", "delete **/a **/b", "**a **"]) {
      expect(box(`|${as}`, { press: "ul" })).toBe(`- ${as}`);
      for (let at = 0; at <= as.length; at++) expect(box(`${as.slice(0, at)}|${as.slice(at)}`, "x ")).toBe(`${as.slice(0, at)}x ${as.slice(at)}`);
    }
  });
});

describe("a message as a person writes it", () => {
  it("loses no words, shows no marks and lights the right buttons, through words, presses and new lines", () => {
    let seed = 77;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const words = ["Owner:", "Sam", "ok.", "@app", "2", "(now)", "npm"];
    let presses = 0;
    const shown: string[] = [];
    for (let i = 0; i < 3000; i++) {
      let text = next(2) ? "- " : "";
      let at = text.length;
      let said = "";
      const did: string[] = [];
      let ends: Ends = [];
      const take = (e: DraftEdit, pressed = false) => {
        const now = text.slice(0, e.start) + e.insert + text.slice(e.end);
        ends = pressed ? endsAfter(ends, e, now, true) : followEnds(ends, text, now, e.from);
        text = now;
        at = e.from;
      };
      for (let k = 0; k < 9; k++) {
        const r = next(10);
        if (r < 4) {
          const word = (next(3) ? "" : " ") + words[next(words.length)] + (next(2) ? " " : "");
          // Key by key, as the box takes them.
          for (const c of word) {
            const space = c === " " ? spaceAt(text, at, at, ends) : null;
            take(space?.edit ?? { start: at, end: at, insert: c, from: at + 1, to: at + 1 });
            if (space) ends = space.ends;
          }
          said += word;
          did.push(word);
        } else if (r < 8) {
          const f = (["strong", "em", "del", "code"] as const)[next(4)];
          const was = formatsAt(text, at, at);
          const e = toggleFormat(text, at, at, f);
          did.push(f);
          // Nothing starts inside code.
          if (!e) expect(!was.has(f) && was.has("code"), did.join("|")).toBe(true);
          else {
            presses++;
            take(e, true);
            expect(formatsAt(text, at, at).has(f), did.join("|")).toBe(!was.has(f));
          }
        } else {
          const item = nextItem(text, at, at, ends);
          take(item?.edit ?? { start: at, end: at, insert: "\n", from: at + 1, to: at + 1 });
          if (item) ends = item.ends;
          did.push("line");
        }
      }
      expect(text.replace(/[*_~`\s]|^- /gm, ""), did.join("|")).toBe(said.replace(/\s/g, ""));
      // Sent as it stands after one more word and a space.
      take({ start: at, end: at, insert: "x ", from: at + 2, to: at + 2 });
      const sent = tidied(text, ends);
      if (marks(sent).some((m, n) => !m && "*_~`".includes(sent[n]))) shown.push(`${did.join("|")}: ${sent}`);
    }
    expect(presses).toBeGreaterThan(8000);
    expect(shown).toEqual([]);
  });
});

describe("a code block", () => {
  it("takes the lines in, and gives them back", () => {
    expect(press("|", "fence")).toBe("```\n|\n```");
    expect(press("a\nb [c]\nd", "fence")).toBe("a\n```\nb [c]\n```\nd");
    expect(press("a\n```\nb [c]\n```\nd", "fence")).toBe("a\nb [c]\nd");
    expect(press("```ts\nb|", "fence")).toBe("b|");
    // Code joined onto the opening line is code, and only a language's name goes with the fence.
    expect(press("```|npm ci\n```", "fence")).toBe("|npm ci");
    expect(press("```|deploy.sh\n```", "fence")).toBe("|deploy.sh");
    expect(press("```npm ci\nnpm te|st\n```", "fence")).toBe("npm ci\nnpm te|st");
    expect(press("[```npm ci\nnpm test\n```]", "fence")).toBe("[npm ci\nnpm test]");
    expect(press("a\n```npm c|i\nnpm test", "fence")).toBe("a\nnpm c|i\nnpm test");
    expect(press("> ```npm ci\n> npm test|\n> ```", "fence")).toBe("> npm ci\n> npm test|");
    expect(press("~~~ JSON\n{}|\n~~~", "fence")).toBe("{}|");
    // A line that starts with backticks, joined on, keeps them: the closing fence says which are the fence's.
    expect(press("```|`a` b\nx\n```", "fence")).toBe("|`a` b\nx");
    expect(press("```|``a`` b\nx\n```\nc", "fence")).toBe("|``a`` b\nx\nc");
    expect(press("````|`a` b\n```\n````", "fence")).toBe("|`a` b\n```");
    expect(press("```[`a` b\nx]\n```", "fence")).toBe("[`a` b\nx]");
    expect(press("```|`a` b\nx\n```\n```\ny\n```", "fence")).toBe("|`a` b\nx\n```\ny\n```");
    expect(press("> ```|`a` b\n> x\n> ```", "fence")).toBe("> |`a` b\n> x");
    expect(press("~~~|~~a~~ b\nx\n~~~", "fence")).toBe("|~~a~~ b\nx");
    expect(press("```|`hello\nworld`\n```", "fence")).toBe("|`hello\nworld`");
    expect(press("> ```\n> a\n\n```|`hello\nworld`\n```", "fence")).toBe("> ```\n> a\n\n|`hello\nworld`");
    expect(press("~~~|~/bin/x\n~~~", "fence")).toBe("|~/bin/x");
    // A longer fence not closed yet holds the shorter ones in it.
    expect(press("````md\n|```\ny\n```", "fence")).toBe("|```\ny\n```");
    expect(press("````python\nx|\n```", "fence")).toBe("x|\n```");
    expect(press("````mermaid\n|```\ny\n```", "fence")).toBe("mermaid\n|```\ny\n```");
    expect(press("```|`a` b\nx\n```\n```\ny", "fence")).toBe("|`a` b\nx\n```\ny");
    expect(press("```[`a` b\nx\n```\nby]e", "fence")).toBe("[`a` b\nx\nby]e");
    expect(press("````a` b\nx\n```\nby|e", "fence")).toBe("`a` b\nx\nby|e");
    // Words typed right after the closing fence stay.
    expect(press("```\nb\n```docs|", "fence")).toBe("b\ndocs|");
    expect(press("> ```\n> b|\n> ``` docs", "fence")).toBe("> b|\n> docs");
    expect(press("```\nb\n``` |docs", "fence")).toBe("b\n|docs");
    expect(press("```\nb\n`|``docs", "fence")).toBe("b\n|docs");
    expect(press("```\nb\n```d[oc]s", "fence")).toBe("b\nd[oc]s");
    expect(press("```\nb|\n```~~old~~", "fence")).toBe("b|\n~~old~~");
    expect(press("```\nb|\n```a\u2028c", "fence")).toBe("b|\na\u2028c");
    expect(press("[```\na\n```]", "fence")).toBe("[a]");
    expect(press("> a|", "fence")).toBe("> ```\n> a|\n> ```");
  });
  it("moves words put in, over a selection too", () => {
    expect(typedOnFence("```\na\n```", "```R t\na\n```", 6, [])?.edit).toEqual({ start: 0, end: 6, insert: "R t\n```", from: 3, to: 3 });
    expect(typedOnFence("```js\na\n```", "```R t\na\n```", 6, [])?.edit).toEqual({ start: 0, end: 6, insert: "R t\n```", from: 3, to: 3 });
    // Nothing to change is no edit, which would cost a step of Undo.
    expect(typedOnFence("```js\nnpm ci\n```", "```js\n\n```", 6, [])).toBeNull();
    expect(typedOnFence("```\nnpm ci\n```", "```\n\n```", 5, [])).toBeNull();
    expect(typedOnFence("```\n\n```", "```\n\n```", 4, [])).toBeNull();
    // The last line of code, picked with its line break, stays code: its first letter typed again too.
    for (const c of ["x", "n", " "]) {
      expect(typedOnFence("```\nnpm ci\n```", `\`\`\`\n${c}\`\`\``, 5, [])?.edit).toEqual({ start: 4, end: 5, insert: `${c}\n`, from: 5, to: 5 });
    }
  });

  it("takes the place of an empty list item, not of a number typed as words", () => {
    expect(press("1. Install it:\n2. |", "fence")).toBe("1. Install it:\n```\n|\n```");
    expect(press("> - a\n> - |", "fence")).toBe("> - a\n> ```\n> |\n> ```");
    expect(press("Which year?\n2024. |", "fence")).toBe("Which year?\n```\n2024. |\n```");
    expect(press("- a\n- b|", "fence")).toBe("- a\n```\n- b|\n```");
  });

  it("uses a longer fence than any the lines hold", () => {
    expect(press("x ``` [y]", "fence")).toBe("````\nx ``` [y]\n````");
  });
});

describe("what is on", () => {
  it("is what every selected word has, or what holds the caret", () => {
    expect(on("**a [b] c**")).toEqual(["strong"]);
    expect(on("**[a** b]")).toEqual([]);
    expect(on("- **a|**")).toEqual(["strong", "ul"]);
    expect(on("**a**|")).toEqual([]);
    expect(on("```\n**a|**\n```")).toEqual(["fence"]);
    expect(on("1. [a\n2. b]")).toEqual(["ol"]);
    expect(on("# a|")).toEqual([]);
    expect(on("|")).toEqual([]);
    expect(on("***|***")).toEqual(["em", "strong"]);
    expect(on("~~|~~")).toEqual(["del"]);
  });
});

it("a second press puts the draft back as it was, wherever the words are", () => {
  let seed = 11;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const bits = ["one", "two three", " ", "\n", "- ", "2. ", "# ", "é", ", "];
  let tried = 0;
  for (let i = 0; i < 600; i++) {
    const text = Array.from({ length: 1 + next(9) }, () => bits[next(bits.length)]).join("");
    const a = next(text.length + 1);
    const b = a + next(text.length + 1 - a);
    for (const f of ["strong", "em", "del", "code", "fence"] as const) {
      const e = toggleFormat(text, a, b, f);
      if (!e) continue;
      // A code block takes the place of a new list item's marker, which only Undo brings back.
      if (f === "fence" && a === b && /^\s*(?:- |2\. )\s*$/.test(text.slice(text.lastIndexOf("\n", a - 1) + 1).split("\n")[0])) continue;
      tried++;
      const now = text.slice(0, e.start) + e.insert + text.slice(e.end);
      const back = toggleFormat(now, e.from, e.to, f)!;
      const why = JSON.stringify([text, a, b, f, now, e.from, e.to]);
      expect(back, why).not.toBeNull();
      expect(now.slice(0, back.start) + back.insert + now.slice(back.end), why).toBe(text);
    }
  }
  expect(tried).toBeGreaterThan(700);
});

/** Which characters of `text` are an inline format's markers. */
const marks = (text: string) => {
  const spans = formatSpans(text).filter((s) => ["strong", "em", "del", "code"].includes(s.kind));
  return Array.from(text, (_, i) => spans.some((s) => (i >= s.start && i < s.start + s.open) || (i >= s.end - s.close && i < s.end)));
};

it("formats every line it says it does, whatever stray marks they hold", () => {
  let seed = 23;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const bits = ["one", "*", "_", "**", "__", "~~", "`", " ", "\n", "\n\n", "a*b", "my_var", "- "];
  let done = 0;
  for (let i = 0; i < 6000; i++) {
    const text = Array.from({ length: 1 + next(10) }, () => bits[next(bits.length)]).join("");
    const a = next(text.length + 1);
    const b = a + next(text.length + 1 - a);
    if (a === b) continue;
    for (const f of ["strong", "em", "del", "code"] as const) {
      const was = formatsAt(text, a, b).has(f);
      const e = toggleFormat(text, a, b, f);
      if (was) continue;
      if (!e) {
        // It does nothing only where no markers around the words would format them.
        const words = text.slice(a, b);
        if (!/[a-z]/.test(words) || words.includes("\n") || f === "code") continue;
        // One that cuts through a format takes in the whole of it.
        if (formatSpans(text).some((s) => s.start < b && a < s.end && !(s.start + s.open <= a && b <= s.end - s.close) && !(a <= s.start && s.end <= b))) continue;
        for (const m of { strong: ["**", "__"], em: ["*", "_"], del: ["~~"] }[f]) {
          const now = text.slice(0, a) + m + words + m + text.slice(b);
          const works = formatSpans(now).some((s) => s.kind === f && s.start === a && s.end === b + 2 * m.length && s.open === m.length)
            // …and leave every mark that was there reading as it did.
            && marks(now).filter((_, i) => i < a || (i >= a + m.length && i < b + m.length) || i >= b + 2 * m.length).join() === marks(text).join();
          expect(works, JSON.stringify([text, a, b, f, now])).toBe(false);
        }
        continue;
      }
      done++;
      const now = text.slice(0, e.start) + e.insert + text.slice(e.end);
      expect(formatsAt(now, e.from, e.to).has(f), JSON.stringify([text, a, b, f, now, e.from, e.to])).toBe(true);
      if (f !== "code") {
        // Nothing put in shows, and what was there reads as it did, unless the press took it out.
        const count = (t: string) => marks(t).filter((on, i) => !on && "*_~`".includes(t[i])).length;
        expect(count(now), JSON.stringify([text, f, now])).toBe(count(text));
      }
      expect(now.replace(/[*_~` ]/g, ""), JSON.stringify([text, now])).toBe(text.replace(/[*_~` ]/g, ""));
    }
  }
  expect(done).toBeGreaterThan(3000);
});
