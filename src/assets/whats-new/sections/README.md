# Release section drawings

Four bundled graphite illustrations for Memory, Chat and task details, Your swarm, and Settings and updates. Each depicts its section's feature and remains available offline. The soft portrait-graphite treatment is the production set; the crisper crosshatched Memory alternative is previewed only in `dev/graphite-options.html`.

Created with the built-in image generation tool, using the earlier two-teammate graphite study as a style reference. Exact prompts are in `prompts.json`. These are conceptual feature illustrations, not screenshots of the interface. Section art and interactive demo thumbnails have separate roles. The Memory illustration is also used by its illustrative thumbnail.

The section tests render the published notes and the current version's release document, require an image for every section, and compare image bytes so a copied file cannot silently pass as a different drawing. A new release heading needs its own image mapping.

Delivery files are WebP at quality 92 with the original resolution/composition retained; generation outputs stay unchanged. Only the first Memory image loads eagerly; remaining section images load as the reader scrolls.

## Anatomy self-check (required)

Image generators draw extra or missing arms, hands and fingers. The v0.1.16 Chat drawing shipped with
a third hand reaching in from the bottom edge; it was redrawn on 2026-12-15, then recomposed the same day because the
redraw's long pointing arm, reaching down across the lower frame, still read as a hand rising from the bottom edge (see `prompts.json`). No drawing ships until it passes this check, which
`anatomy-checks.json` records against the image's SHA-256. `src/components/sectionArtwork.test.ts` fails for any bundled drawing
that has no clean check for its exact bytes, so a replaced drawing needs a fresh check.

1. **Prompt for it.** End every figure prompt with: "Exactly N people. Each person has exactly two
   arms and two hands, and every visible hand connects through a continuous forearm and sleeve to its
   own shoulder. No hand enters from the frame edge, no floating or disembodied hands, no third arm,
   five natural fingers per hand, no duplicated faces." Say where each hand is (on the chin, pointing
   at the card, flat on the table), so no hand is left for the generator to invent. Keep hands close to
   their owner's body and away from the bottom edge: an arm reaching across the lower frame reads as a
   stray hand even when it's attached.
2. **Look at the full-size output.** For each person, trace every visible hand back along its arm to
   a shoulder; tracing, not counting, is the check (two hands per person can still include a stray one). Count arms, hands and fingers. Check faces, eyes and ears, and that no limb is fused
   with furniture or another person.
3. **Reject and redraw** anything that fails: a hand whose arm you can't follow, more than two arms,
   an extra or missing finger, a doubled face. Don't crop or paint over a flaw; generate again, up to
   six tries, then change the composition (fewer people, hands in simpler places).
4. **Record it** in `anatomy-checks.json`: file, `sha256`, the date, who checked, what you counted
   (`figures`, e.g. "2 people; each 2 arms, 2 hands; all hands traced to shoulders") and
   `verdict: "clean"`.
