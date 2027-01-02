# Product design principles

These principles apply to every Yoke user. They are product choices, not one person's saved preferences. Read them before designing or changing the app, site, UI copy or agent interactions. They define required design; they do not claim that every current screen already complies.

## Protect human attention

Human attention is the scarce resource. Keep the interface calm and still at rest, and make the next useful action clear.

Ask the human last. Look up the answer, use available tools and consult other agents before interrupting a person. Within the person's authorization, make reversible decisions and keep working. When only the person can unblock progress, give the context, a recommendation and a one-key answer.

Give each person an autonomy dial: an explicit choice of how much agents may do before asking. Honor the chosen level, keep it picked, and apply it consistently. The dial sets permission; it never makes an unauthorized action acceptable. Follow the product's approval, logging, undo and global-stop promises in [AGENTS.md](AGENTS.md#product-invariants-the-five-promises-are-code-not-copy).

## Colour means what needs attention

- **Red:** a human must act to unblock progress. Make the needed action visible. A dependency, busy runner or ordinary delay alone is not a red condition.
- **Amber:** waiting, delayed or queued work. Do not turn a wait red merely because it takes time.
- **Green:** measured, active progress. A blocked agent never shows green.
- **Blue:** another person @-mentioned you, such as a blue mark on the chat's scroll rail, until you open the message. The message itself keeps a light blue tint, with your name in it a deeper one, as Slack highlights a mention. The mark on the rail has a dot; the rail's ticks for other messages, shown while the pointer is on it, have none and are in the colour of who wrote each. A message that also waits on your answer stays red.
- **Gray:** idle or inactive. When status is unknown, say so instead of suggesting progress or completion.

Colour carries status, not decoration; use words or icons too. There are six exceptions. Two are the Memory map, whose groups may use distinct accessible colours to tell categories apart, and the ARCI letters in chat (A purple, R blue, C green, I yellow), which always show their letter and name their role on hover. The third, which the host asked for (msg-01MADQTHXVTZV6469905F58PJ6) and chose the colour of (msg-01MADZS17JACS242XWNH85HRWD), is an epic's card on the Board: a mist blue, so it reads apart from the white task cards beside it. There the blue means an epic, not an @-mention; the card's EPIC line says the same in words, and its status is in its own badge. The fourth, which the host asked for (msg-01MAG2D9FAAR7C48XMH7F40F6Z), is the open tab of Discuss | Build | Ship | Use in the header, filled amber: there amber means where you are, not a wait, and a count of waiting tasks on that tab is ink. The fifth, which the host asked for (msg-01MAMRY7QHME9Q8NTPMW1WD7Q8), is the red dot in the icon that records the screen: there red means record, not that a person must act, and the button is named Video. The sixth, which a maintainer asked for on 30 December 2026, is the row of sites in the image viewer's Share: X, LinkedIn and Facebook sit on their own brand colours, and Blog, which has none, on a plain brown, so each is found at a glance, with its name under it. Navigation motion settles and respects reduced motion. Keep counts consistent. Queued and done are different states. Never hide something a person must act on behind a “+N more” count.

Yoke has a light and a dark theme with the same meanings. A rule names a colour token, never a colour (`src/theme.css`, checked by `src/theme.test.ts`); a new token gets a dark value. Look at a changed screen in both (`dev/theme.check.mjs`).

An ask that names a new shape for a mark that already exists (a red dot where a red bar is) adds the new shape and keeps the old one, unless the ask says to drop it. Say in the PR which reading you took.

One more colour exception, which the host asked for (msg-01MAFGHCGND6YHV7MC299B4ZW3), says who is speaking: a person's colour is the ring around their face and their ticks on the chat's scroll rail, never green, and an agent's ticks there are green, as its mark beside its words is. A name always goes with it: beside the face, or on the tick's card.

## References are controls

Write IDs by kind: `task-xxxx`, `epic-xxxx`, `msg-<id>` and `mem-<key>`. Use the same clickable pill wherever a known reference appears, including message prose, bold text, lists, Filed as, agent rows, Board cards and task details. A known task or epic reference alone in backticks is a mention of it and gets the pill too; code with anything more in it stays code. Resolve display aliases to the real record; do not invent links for unknown references. Raw storage prefixes such as `yoke-` belong in code and commands, not the displayed label.

Task and epic pills show priority and known size together, such as `P1 · S`, with room above and below the badge. Do not invent a size. Their status marks are rounded squares; epics retain their layered icon. Do not wrap pills in parentheses.

Existing project-agent names use their backend icon and name as a pill; clicking opens that agent's live screen. Pull-request references open the actual PR and show its state. Use the same meaning and action on every surface.

## Say less

Use familiar words and short, direct copy. Remove text that does not help the person decide or act. Never state the obvious: omit explanations such as “It installs when Yoke restarts.”

Use **swarm** for a team of agents in the app, site, docs and replies, with software-factory language. “Kitchen” remains an internal CLI and implementation term.

Each project has one **Owner**, the person who runs it, and any number of **Admins**. Never call a person “host” where people read it. In code and stored data the Owner is still `host` and an Admin is still `owner`; `src/roleNames.ts` gives the words.

Everything on screen must be true. Do not claim a capability the code does not have. Say whose activity a number counts: on a Mac where agents run under the person's login, their sessions, commits and GitHub activity are the agents' too, so a count that includes them says "you and your agents" or "on this Mac", not "your". Keep branch names and raw errors out of user-facing copy; explain the useful next step. Preserve a person's selected settings.

## Small corners, clear type

Use 4–6px corner radii for standard buttons, inputs, chips, badges and switches. No capsule-shaped buttons or fully rounded pills. Tiny task-status squares use 2px corners; true circles such as avatars and a switch knob may remain circular. `src/radius.test.ts` rejects capsule shapes and any control corner outside 4–6px.

A regular button is ink with white text, never a white background. Amber with ink text is for the one button a view calls out, such as Approve, and solid red for the press that actually deletes or stops something. Tabs, menu items, icon buttons, filter chips and links are not regular buttons. Nor are Copy image and macOS in the image viewer's Share, which sit on grey so the site tiles under them stand out. `dev/buttonColours.check.mjs` checks a sample.

Use ink `#15140F`, light surfaces and amber `#FFB200` as the primary accent. Amber is for marks and fills, never text. Text meets WCAG 4.5:1; see `src/contrast.test.ts`. Do not use emoji as interface decoration. Keep labels, focus and controls readable at compact widths.

Voice in, text out: voice runs on-device (Silero VAD + Parakeet via sherpa-onnx) behind the `voice` feature. Do not add spoken replies or a wake word. When a feature is cut, delete it, including dead flags and default-off code.

## No left-edge accent bars

Never add a decorative colored bar or shading along the left edge of a navigation item, card, callout, quote, editor, or selected row. This includes left or inline-start accent borders, directional inset shadows, gradients, and pseudo-elements used as stripes. Neutral decorative stripes are also excluded.

Show active or selected states with a plain background highlight, text weight, or a complete outline. Keep status in its dot, icon, or badge.

Quotes are the one exception, at the host's request: words a message quotes (its `>` lines, and the words of a message it replies to) show with a 3px amber bar down their left side, in the chat and in the composer, so they read apart from the person's own words. Nothing else takes a bar.

Neutral one-pixel structural boundaries between panes, segmented controls, and tree branches remain valid. A timeline spine and a functional progress meter convey structure or measured progress rather than selection decoration.

`src/noLeftAccents.test.ts` checks app styles and inline sources for left accent borders and directional inset shadows. Its structural-divider allowlist permits only the existing neutral one-pixel boundaries.

## The site matches the app

Yoke.is uses the app's icons, shapes, status meanings, wording and interactions. Keep its docs, Features demos and images aligned as features land. Generate shared app CSS from the app source, then inspect the rendered demos; matching CSS alone does not prove matching markup or behavior.

These principles guide implementation. Verify the actual behavior before claiming a rule has shipped. Use the dev mock in a headless browser for visual checks; never launch the Yoke app on a person's desktop.
