// Copied from try-sparkle/sparkle @ 787cec14f52b7cc1556b948ac0055a43765f1f20
// Original path: apps/desktop/src/voice/confidence.test.ts
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-sparkle
// at the repository root. "Sparkle" is a trademark of its owners; Yoke does not use it.
// Modified for Yoke: comments rewritten and the long splice example replaced; cases unchanged.

import { describe, it, expect } from "vitest";
import {
  confidence,
  thresholdMs,
  CONFIDENCE_THRESHOLD_MS,
  LONG_UTTERANCE_WORDS,
  type Confidence,
  endsMidThought,
  endsMidClause,
  hasInteriorSplice,
  NEVER_ENDS_A_SENTENCE,
} from "./confidence";

/**
 * Table-driven, because the whole value of this module is that the four tiers stay legible as a
 * TABLE — a reader should be able to see what earns each tier without tracing branches. Each row
 * names the SIGNAL it exercises, so a failure says which rule broke rather than just which string.
 */
const CASES: Array<{ signal: string; transcript: string; tier: Confidence }> = [
  // ── high — clean sentence, terminal punctuation, fully-formed question ─────────────────────
  { signal: "terminal period", transcript: "Add a login button.", tier: "high" },
  { signal: "terminal exclamation", transcript: "Ship it!", tier: "high" },
  { signal: "fully-formed question", transcript: "What is the status of the build?", tier: "high" },
  { signal: "question opener + mark, terse", transcript: "Why?", tier: "high" },
  { signal: "period after a long sentence", transcript: "Run the whole suite and then push the branch to origin.", tier: "high" },
  { signal: "CJK full stop", transcript: "ログインボタンを追加して。", tier: "high" },

  // ── normal — the default: short, unpunctuated, nothing wrong with the tail ─────────────────
  { signal: "terse imperative", transcript: "ship it", tier: "normal" },
  { signal: "short unpunctuated instruction", transcript: "run the tests", tier: "normal" },
  { signal: "exactly at the long-utterance bound (6 words)", transcript: "run the tests and push it", tier: "normal" },

  // ── low — trailing filler, or a long utterance with no terminal punctuation ────────────────
  { signal: "trailing filler after a complete instruction", transcript: "add a login button, um", tier: "low" },
  { signal: "trailing filler, bare", transcript: "let's redo the header uh", tier: "low" },
  { signal: "trailing 'like'", transcript: "make the spacing a bit tighter like", tier: "low" },
  { signal: "long utterance, no terminal punctuation", transcript: "go through the migration files and check that every one of them applies", tier: "low" },

  // ── verylow — trailing conjunction, unclosed question, mid-clause ──────────────────────────
  { signal: "trailing coordinating conjunction", transcript: "fix the header and", tier: "verylow" },
  { signal: "trailing subordinating conjunction", transcript: "hold the deploy because", tier: "verylow" },
  { signal: "trailing preposition", transcript: "send the diff to", tier: "verylow" },
  { signal: "trailing determiner", transcript: "open the", tier: "verylow" },
  { signal: "trailing auxiliary", transcript: "the build is", tier: "verylow" },
  { signal: "unclosed question (opener, no mark)", transcript: "how do I roll this back", tier: "verylow" },
  { signal: "unclosed question, short", transcript: "what happened", tier: "verylow" },
  // Interior splice: two utterances joined. The tail ends on a full stop, so without the splice
  // check these would score `high`.
  { signal: "closing mark beats an interior splice — long two-utterance join", transcript: "As a part of that work, feel free to also compress it so it has less information, not more But looking at the release notes, period, just wanna confirm that this build is not ready yet.", tier: "high" },
  { signal: "closing mark beats an interior splice — capitalised 'But', no stop before it", transcript: "compress the file to less information not more But looking at the logs.", tier: "high" },
  { signal: "closing mark beats an interior splice — capitalised 'So' seam", transcript: "the build is finally green So can you confirm the release is ready.", tier: "high" },
  { signal: "nothing said yet", transcript: "", tier: "verylow" },
  { signal: "whitespace only", transcript: "   \n  ", tier: "verylow" },
];

describe("confidence — the tier table", () => {
  for (const { signal, transcript, tier } of CASES) {
    it(`${tier} — ${signal}: ${JSON.stringify(transcript)}`, () => {
      expect(confidence(transcript)).toBe(tier);
    });
  }
});

describe("confidence — precedence between signals", () => {
  it("a dangling conjunction beats a terminal mark", () => {
    // "…, and." is punctuation landing on an unfinished clause — a transcription artefact, not a
    // finished thought. Sending here truncates the user mid-sentence, which is the failure the
    // whole rail exists to avoid, so the strongest keep-waiting signal has to win outright.
    expect(confidence("let's deploy it, and.")).toBe("verylow");
  });

  it("a trailing filler before the mark still waits; a splice before it does not", () => {
    expect(confidence("ship it, um.")).toBe("low");
    expect(confidence("ship it, um?")).toBe("low");
    expect(confidence("the build is green So ship it.")).toBe("high");
    expect(confidence("let's deploy it, and...")).toBe("verylow");
  });

  it("a word that can't end a sentence holds every closing mark at the 10 s rung", () => {
    for (const word of NEVER_ENDS_A_SENTENCE) {
      for (const mark of [".", "?", "!"]) {
        const tier = confidence(`let's ship it, ${word}${mark}`);
        expect(tier, `${word}${mark}`).not.toBe("high");
        expect(thresholdMs(tier), `${word}${mark}`).toBe(10_000);
      }
    }
  });

  it("a finished sentence ending on a word that only sometimes dangles is finished", () => {
    for (const text of ["Can you do that?", "Turn it on.", "Log in.", "What's it for?", "I think so.", "It works well.", "Is this right?", "Okay.", "Not ready yet.", "It works, though.", "What if?", "Plan A.", "Hmm.", "He's in the ER."]) {
      expect(confidence(text), text).toBe("high");
    }
  });

  it("a dangling conjunction beats a closed question", () => {
    expect(confidence("what should I do about the migration and")).toBe("verylow");
  });

  it("a closed question outranks the long-utterance rule", () => {
    // Long AND a question — but it is punctuated, so the punctuator found the end and the
    // no-terminal-punctuation rule never applies.
    const t = "why did the release job fail on the notarization step this morning?";
    expect(t.trim().split(/\s+/).length).toBeGreaterThan(LONG_UTTERANCE_WORDS);
    expect(confidence(t)).toBe("high");
  });

  it("trailing filler outranks a clean short sentence but not a dangling conjunction", () => {
    expect(confidence("ship it um")).toBe("low");
    expect(confidence("ship it um and")).toBe("verylow");
  });

  it("a question opener mid-sentence does not make an unclosed question", () => {
    // The unclosed-question rule keys off the FIRST word. "tell me what happened" is an
    // instruction, not a question, and must not be dragged to verylow by the "what" inside it.
    expect(confidence("tell me what happened")).toBe("normal");
    expect(confidence("tell me more")).toBe("normal");
    // …but the SAME words as an actual opener are the unclosed question the rule is for.
    expect(confidence("what happened")).toBe("verylow");
  });
});

describe("confidence — the long-utterance bound", () => {
  it("is exclusive: exactly LONG_UTTERANCE_WORDS words stays normal, one more drops to low", () => {
    const at = Array.from({ length: LONG_UTTERANCE_WORDS }, (_, i) => `word${i}`).join(" ");
    const over = `${at} extra`;
    expect(at.split(/\s+/)).toHaveLength(LONG_UTTERANCE_WORDS);
    expect(confidence(at)).toBe("normal");
    expect(confidence(over)).toBe("low");
  });
});

describe("confidence — purity", () => {
  it("is deterministic and does not mutate its input", () => {
    // The rail calls this on EVERY transcript chunk while the user is speaking, so a call must
    // cost nothing and mean the same thing every time.
    const t = "add a login button and";
    const before = t;
    expect(confidence(t)).toBe(confidence(t));
    expect(t).toBe(before);
  });

  it("ignores surrounding whitespace", () => {
    expect(confidence("  ship it.  ")).toBe("high");
    expect(confidence("\n fix the header and \t")).toBe("verylow");
  });
});

describe("thresholds", () => {
  it("sends a finished sentence after 3 s and waits 10 s mid-sentence", () => {
    expect(CONFIDENCE_THRESHOLD_MS).toEqual({ high: 3_000, normal: 10_000, low: 10_000, verylow: 10_000 });
    expect(thresholdMs(confidence("What should we ship next?"))).toBe(3_000);
    expect(thresholdMs(confidence("Ship the memo."))).toBe(3_000);
    expect(thresholdMs(confidence("ship the memo and"))).toBe(10_000);
    expect(thresholdMs(confidence("ship the memo, um"))).toBe(10_000);
  });

  it("keeps every tier at or above the one-second countdown floor", () => {
    // SWEEP_FLOOR_MS (./autoSendTimer) clamps anyway; pinned here so a retune below it fails loudly.
    for (const tier of ["high", "normal", "low", "verylow"] as const) {
      expect(thresholdMs(tier)).toBeGreaterThanOrEqual(1_000);
    }
  });

  it("never waits longer for a more confident tier", () => {
    const order = ["high", "normal", "low", "verylow"] as const;
    for (let i = 1; i < order.length; i += 1) {
      expect(thresholdMs(order[i] as Confidence)).toBeGreaterThanOrEqual(thresholdMs(order[i - 1] as Confidence));
    }
  });
});

/** `endsMidThought` asserted on its own, not only through `confidence()`. */
describe("endsMidThought", () => {
  it("is true for a long utterance with no terminal punctuation", () => {
    expect(
      endsMidThought("hold the deploy until the migration has finished running"),
    ).toBe(true);
  });

  it("is false once terminal punctuation lands, however long", () => {
    expect(
      endsMidThought("hold the deploy until the migration has finished running."),
    ).toBe(false);
    expect(endsMidThought("go through every migration file and check them all?")).toBe(false);
  });

  it("is false for a SHORT unpunctuated utterance — a terse instruction is a whole thought", () => {
    expect(endsMidThought("ship it")).toBe(false);
    expect(endsMidThought("run the tests and push it")).toBe(false); // exactly LONG_UTTERANCE_WORDS
  });

  it("turns over at exactly LONG_UTTERANCE_WORDS words", () => {
    const words = (n: number) => Array.from({ length: n }, () => "word").join(" ");
    expect(endsMidThought(words(LONG_UTTERANCE_WORDS))).toBe(false);
    expect(endsMidThought(words(LONG_UTTERANCE_WORDS + 1))).toBe(true);
  });

  it("is false for empty input — there is no thought to be mid of", () => {
    expect(endsMidThought("")).toBe(false);
    expect(endsMidThought("   ")).toBe(false);
  });

  it("agrees with the tier `confidence()` derives from the same condition", () => {
    // Whenever the predicate holds and nothing worse applies, the tier is `low`.
    const cut = "go through the migration files and check that every one of them applies";
    expect(endsMidThought(cut)).toBe(true);
    expect(confidence(cut)).toBe("low");
  });
});

describe("endsMidClause — the shared 'is this cut off' predicate", () => {
  // Real dictations that were sent too early, cut off mid-thought.
  const CUT_OFF = [
    "The",
    "we can see that there is",
    "we can see that there is the",
    "Is this the",
    "Let's just take this one here. And so",
    "there are the actual tasks here. Each one of these tasks,", // the trailing COMMA
    "here's the problem:",
    "two things —",
    "and I was thinking...",
    // Interior splices: a clean full stop at the end, but a capitalised conjunction mid-text with
    // no sentence boundary before it.
    "As a part of that work, feel free to also compress it so it has less information, not more But looking at the release notes, period, just wanna confirm that this build is not ready yet.",
    "compress the file to less information not more But looking at the logs.",
    "the build is finally green So can you confirm the release is ready.",
  ];
  const SPLICED_THEN_FINISHED = new Set([
    "As a part of that work, feel free to also compress it so it has less information, not more But looking at the release notes, period, just wanna confirm that this build is not ready yet.",
    "compress the file to less information not more But looking at the logs.",
    "the build is finally green So can you confirm the release is ready.",
  ]);
  for (const text of CUT_OFF) {
    it(`reads as cut off: ${JSON.stringify(text)}`, () => {
      expect(endsMidClause(text)).toBe(true);
      // …and the countdown prices it as such, unless a splice is all that's wrong before a closing mark.
      expect(confidence(text)).toBe(SPLICED_THEN_FINISHED.has(text) ? "high" : "verylow");
    });
  }

  // The other direction: a predicate that said `true` to everything would pass the rows above and
  // stop the countdown firing. An unclosed question is `verylow` for the countdown but not cut off.
  const WHOLE = [
    "why is the DMG build red", // unclosed question — verylow, but NOT a fragment
    "why is the DMG build red?",
    "Add a login button.",
    "ship it",
    "Look into the flaky test in worktree.rs",
    // A real full stop before the capital makes "But" an ordinary new sentence, not a seam.
    "Compress the file to less information not more. But keep the examples.",
    "The build is finally green. So can you confirm the release is ready?",
    // Opening with a conjunction is informal, not a splice: the first word is exempt.
    "But we still need to fix the header.",
  ];
  for (const text of WHOLE) {
    it(`does NOT read as cut off: ${JSON.stringify(text)}`, () => {
      expect(endsMidClause(text)).toBe(false);
    });
  }

  it("is empty-safe and whitespace-insensitive", () => {
    expect(endsMidClause("")).toBe(false);
    expect(endsMidClause("   ")).toBe(false);
    expect(endsMidClause("  fix the header and \t")).toBe(true);
  });
});

describe("hasInteriorSplice — two utterances concatenated into one", () => {
  // The seam: a capitalised coordinating conjunction with no terminal punctuation before it.
  const SPLICES = [
    "compress it so it has less information, not more But looking at the logs.",
    "the build is finally green So can you confirm the release is ready.",
    "run the tests And also check the migration files apply.",
    "As a part of that work, feel free to also compress it so it has less information, not more But looking at the release notes, period, just wanna confirm that this build is not ready yet.",
  ];
  for (const text of SPLICES) {
    it(`detects the splice: ${JSON.stringify(text)}`, () => {
      expect(hasInteriorSplice(text)).toBe(true);
    });
  }

  // The load-bearing NON-splices: a real sentence boundary before the capital, a leading
  // conjunction, and a lowercase conjunction mid-sentence (ordinary connective, not a seam).
  const NOT_SPLICES = [
    "compress it to less information not more. But keep the examples.", // full stop → new sentence
    "ship it! But first run the tests.", // exclamation is terminal too
    "is it done? Or should I wait?", // question mark is terminal too
    "But we still need to fix the header.", // opens with a conjunction — index-0 exempt
    "run the tests and also push the branch to origin.", // lowercase 'and' — not a seam
    "add a login button.", // no interior conjunction at all
    "So we should ship it.", // opens with 'So' — index-0 exempt
    // All-caps coordinating words are emphasis or operators, not seams.
    "show me the PRs that are green AND unmerged.",
    "filter the board by open OR ready.",
    "make it faster AND cheaper.",
  ];
  for (const text of NOT_SPLICES) {
    it(`is NOT a splice: ${JSON.stringify(text)}`, () => {
      expect(hasInteriorSplice(text)).toBe(false);
    });
  }

  it("is empty-safe", () => {
    expect(hasInteriorSplice("")).toBe(false);
    expect(hasInteriorSplice("   ")).toBe(false);
  });
});
